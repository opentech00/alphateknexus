-- Deploy with the verified Monime Edge Functions. Do not blanket backfill historical
-- completion markers: a matching ledger and its actual obligation must be checked.
ALTER TABLE public.monime_payments
  ADD COLUMN provider_completed_at timestamptz,
  ADD COLUMN provider_payment_id_verified text,
  ADD COLUMN provider_order_number text,
  ADD COLUMN provider_amount_minor bigint,
  ADD COLUMN provider_currency text,
  ADD COLUMN provider_evidence jsonb,
  ADD COLUMN ledger_verified_at timestamptz,
  ADD COLUMN settled_receipt_id uuid REFERENCES public.payment_receipts(id) ON DELETE SET NULL,
  ADD COLUMN settlement_error text,
  ADD COLUMN reconcile_after timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN reconcile_attempts integer NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX monime_provider_payment_verified_uidx
  ON public.monime_payments(provider_payment_id_verified)
  WHERE provider_payment_id_verified IS NOT NULL;
CREATE INDEX monime_settlement_reconcile_idx
  ON public.monime_payments(reconcile_after, id)
  WHERE ledger_verified_at IS NULL AND (status = 'completed' OR checkout_session_id IS NOT NULL AND status = 'pending');

ALTER TABLE public.monime_webhook_unmatched
  ADD COLUMN recovery_after timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN recovery_attempts integer NOT NULL DEFAULT 0;
CREATE INDEX monime_inbox_recovery_idx
  ON public.monime_webhook_unmatched(recovery_after, id) WHERE status = 'open';

-- Smart Sort and receipts used whole Leones historically; settlement must retain cents.
ALTER TABLE public.smart_sort_invoices ALTER COLUMN amount_paid_sle TYPE numeric(14,2);
ALTER TABLE public.smart_sort_payments ALTER COLUMN amount_sle TYPE numeric(14,2);
DO $$
DECLARE v_definition text := pg_get_viewdef('public.revenue_daily'::regclass);
BEGIN
  DROP VIEW public.revenue_daily;
  ALTER TABLE public.payment_receipts ALTER COLUMN amount_sle TYPE numeric(14,2);
  EXECUTE 'CREATE VIEW public.revenue_daily WITH (security_invoker = true) AS ' || v_definition;
  REVOKE ALL ON public.revenue_daily FROM PUBLIC, anon;
  GRANT SELECT ON public.revenue_daily TO authenticated, service_role;
END;
$$;

-- Existing receipts are retained. The generic payments trigger must not issue a
-- second receipt for a verified Monime ledger insert.
DROP TRIGGER payments_cash_receipt_on_confirm ON public.payments;
CREATE TRIGGER payments_cash_receipt_on_confirm
  AFTER INSERT OR UPDATE ON public.payments FOR EACH ROW
  WHEN (NEW.monime_payment_id IS NULL)
  EXECUTE FUNCTION public.generate_cash_receipt_on_confirm();

CREATE OR REPLACE FUNCTION public.generate_receipt_on_invoice_paid()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM 'paid' OR OLD.status IS NOT DISTINCT FROM NEW.status THEN RETURN NEW; END IF;
  IF NEW.payment_method = 'monime' AND EXISTS (
    SELECT 1 FROM public.payments p JOIN public.monime_payments m ON p.monime_payment_id = m.id
    WHERE p.payable_type = 'invoice' AND p.payable_id = NEW.id
      AND m.provider_payment_id_verified IS NOT NULL AND m.ledger_verified_at IS NULL
  ) THEN RETURN NEW; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.payment_receipts pr WHERE pr.user_id = NEW.user_id
      AND (pr.reference = NEW.invoice_number OR pr.reference IN (
        SELECT p.reference FROM public.payments p WHERE p.payable_type = 'invoice' AND p.payable_id = NEW.id
      ))
  ) THEN
    INSERT INTO public.payment_receipts (
      user_id, receipt_number, reference, amount_sle, currency, purpose, description, payment_method, paid_at
    ) VALUES (
      NEW.user_id, public.generate_receipt_number(), NEW.invoice_number, ROUND(COALESCE(NEW.amount_paid, NEW.total, 0)),
      COALESCE(NEW.currency, 'SLE'), 'invoice', 'Payment for invoice ' || NEW.invoice_number,
      COALESCE(NEW.payment_method, 'bank_transfer'), COALESCE(NEW.paid_at, now())
    );
  END IF;
  RETURN NEW;
END;
$$;

-- Legacy invoice rows omitted the source. Never guess where the same UUID
-- exists in both sources, or redirect modern rows to the other source.
CREATE FUNCTION public.monime_settlement_invoice_source(p_id uuid)
RETURNS text LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT CASE WHEN f AND NOT s THEN 'finance' WHEN s AND NOT f THEN 'smart_sort' END
  FROM (SELECT EXISTS (SELECT 1 FROM public.invoices WHERE id = p_id) AS f,
               EXISTS (SELECT 1 FROM public.smart_sort_invoices WHERE id = p_id) AS s) AS sources;
$$;

CREATE FUNCTION public.note_monime_checkout_completed(p_id uuid, p_session_id text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  UPDATE public.monime_payments
  SET provider_completed_at = COALESCE(provider_completed_at, now()),
      status = CASE WHEN status = 'completed' THEN status ELSE 'pending' END,
      failure_code = NULL, failure_reason = NULL
  WHERE id = p_id AND checkout_session_id = p_session_id AND ledger_verified_at IS NULL;
$$;

CREATE FUNCTION public.record_monime_terminal_session(
  p_id uuid, p_session_id text, p_status text, p_code text, p_reason text, p_payload jsonb
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE m public.monime_payments;
BEGIN
  IF p_status NOT IN ('failed', 'cancelled') THEN RAISE EXCEPTION 'Invalid terminal status'; END IF;
  SELECT * INTO m FROM public.monime_payments WHERE id = p_id AND checkout_session_id = p_session_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'processing'); END IF;
  IF m.ledger_verified_at IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'completed', 'receipt_id', m.settled_receipt_id);
  END IF;
  IF m.status = 'completed' OR m.provider_completed_at IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'processing');
  END IF;
  UPDATE public.monime_payments SET status = p_status, failure_code = p_code, failure_reason = p_reason,
    raw_payload = p_payload, updated_at = now() WHERE id = m.id;
  RETURN jsonb_build_object('status', p_status, 'failure_code', p_code, 'failure_reason', p_reason, 'retryable', true);
END;
$$;

CREATE FUNCTION public.settle_monime_payment(
  p_id uuid, p_session_id text, p_order_number text, p_provider_payment_id text, p_amount_minor bigint,
  p_currency text, p_provider_id text, p_channel text, p_evidence jsonb, p_recorded_by text
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  m public.monime_payments;
  v_source text;
  v_target jsonb;
  v_paid numeric;
  v_total numeric;
  v_due numeric;
  v_deposit numeric;
  v_linked boolean := false;
  v_existing_link boolean := false;
  v_tx uuid;
  v_receipt uuid;
  v_receipt_was_linked boolean;
  v_paid_at timestamptz;
  v_description text;
  v_issue text;
BEGIN
  -- Lock in the same order as reservation: obligation first, then attempt.
  SELECT * INTO m FROM public.monime_payments WHERE id = p_id;
  IF NOT FOUND OR m.checkout_session_id IS DISTINCT FROM p_session_id THEN
    RETURN jsonb_build_object('status', 'processing');
  END IF;
  IF m.purpose = 'wallet_topup' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('monime-topup:' || m.user_id::text, 0));
    PERFORM pg_advisory_xact_lock(hashtext('wallet:' || m.user_id::text));
  ELSE
    v_source := COALESCE(m.invoice_source,
      CASE WHEN m.purpose = 'invoice' THEN public.monime_settlement_invoice_source(m.related_id) END);
    v_target := public.lock_monime_obligation(m.purpose, m.related_id, v_source);
  END IF;
  SELECT * INTO m FROM public.monime_payments WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR m.checkout_session_id IS DISTINCT FROM p_session_id
    OR (m.purpose = 'invoice' AND m.invoice_source IS NOT NULL AND m.invoice_source IS DISTINCT FROM v_source) THEN
    RETURN jsonb_build_object('status', 'processing');
  END IF;
  IF m.ledger_verified_at IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'completed', 'already', true, 'receipt_id', m.settled_receipt_id);
  END IF;

  IF p_provider_payment_id IS NOT NULL THEN
    IF p_session_id IS NULL OR NULLIF(p_order_number, '') IS NULL OR NULLIF(p_provider_payment_id, '') IS NULL
      OR p_amount_minor IS NULL OR p_amount_minor <= 0 OR p_amount_minor::numeric <> m.amount_sle * 100
      OR p_currency IS DISTINCT FROM m.currency OR p_currency IS DISTINCT FROM 'SLE'
      OR (m.provider_payment_id_verified IS NOT NULL AND m.provider_payment_id_verified <> p_provider_payment_id) THEN
      UPDATE public.monime_payments SET settlement_error = 'provider_evidence_mismatch',
        provider_completed_at = COALESCE(provider_completed_at, now()) WHERE id = m.id;
      RETURN jsonb_build_object('status', 'processing');
    END IF;
    BEGIN
      UPDATE public.monime_payments SET provider_completed_at = COALESCE(provider_completed_at, now()),
        provider_payment_id_verified = p_provider_payment_id, provider_order_number = p_order_number,
        provider_amount_minor = p_amount_minor, provider_currency = p_currency, provider_evidence = p_evidence,
        provider_id = COALESCE(p_provider_id, provider_id), channel = COALESCE(p_channel, channel)
      WHERE id = m.id RETURNING * INTO m;
    EXCEPTION WHEN unique_violation THEN
      UPDATE public.monime_payments SET settlement_error = 'provider_payment_already_claimed',
        provider_completed_at = COALESCE(provider_completed_at, now()) WHERE id = m.id;
      RETURN jsonb_build_object('status', 'processing');
    END;
  END IF;

  -- A legacy status, receipt or ledger_applied_at alone does not establish a credit.
  -- The confirmed, attempt-linked row must match owner, reference, amount and live target.
  v_paid := (v_target->>'paid')::numeric;
  v_total := (v_target->>'total')::numeric;
  v_due := v_total - v_paid;
  IF m.purpose = 'wallet_topup' THEN
    SELECT id, (user_id = m.user_id AND amount_sle = m.amount_sle AND reference = m.reference
      AND type = 'topup' AND method = 'monime' AND status = 'completed')
    INTO v_tx, v_linked FROM public.wallet_transactions WHERE monime_payment_id = m.id;
    v_existing_link := FOUND;
  ELSIF m.purpose = 'booking' OR (m.purpose = 'invoice' AND v_source = 'finance') THEN
    SELECT COALESCE((v_target->>'owner')::uuid = m.user_id AND v_paid >= m.amount_sle AND
      user_id = m.user_id AND payable_type = m.purpose AND payable_id = m.related_id
      AND amount_sle = m.amount_sle AND reference = m.reference AND method = 'monime' AND status = 'confirmed', false)
    INTO v_linked FROM public.payments WHERE monime_payment_id = m.id;
    v_existing_link := FOUND;
  ELSIF m.purpose = 'invoice' AND v_source = 'smart_sort' THEN
    SELECT COALESCE((v_target->>'owner')::uuid = m.user_id AND v_paid >= m.amount_sle AND
      user_id = m.user_id AND invoice_id = m.related_id AND amount_sle = m.amount_sle
      AND reference = m.reference AND method = 'monime' AND status = 'confirmed', false)
    INTO v_linked FROM public.smart_sort_payments WHERE monime_payment_id = m.id;
    v_existing_link := FOUND;
  END IF;

  IF NOT COALESCE(v_linked, false) OR (m.status <> 'completed' AND m.provider_payment_id_verified IS NULL) THEN
    IF v_existing_link THEN
      v_issue := 'ledger_link_mismatch';
    ELSIF m.provider_payment_id_verified IS NULL THEN
      v_issue := 'awaiting_provider_evidence';
    ELSIF m.intent_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.monime_payments other
      WHERE other.intent_id = m.intent_id AND other.id <> m.id
        AND (other.ledger_verified_at IS NOT NULL OR other.status = 'completed')
    ) THEN
      v_issue := 'intent_already_paid';
    ELSIF m.purpose IN ('booking', 'invoice') THEN
      IF m.purpose = 'booking' AND m.kind = 'deposit' THEN
        v_deposit := public.safe_numeric(v_target->>'deposit');
      END IF;
      IF v_target IS NULL OR (v_target->>'owner')::uuid IS DISTINCT FROM m.user_id THEN
        v_issue := 'obligation_missing_or_ambiguous';
      ELSIF (v_target->>'payable')::boolean IS NOT TRUE OR v_due IS NULL
        OR v_due < m.amount_sle OR (m.kind <> 'deposit' AND v_due <> m.amount_sle)
        OR (m.kind = 'deposit' AND (v_paid <> 0 OR v_deposit IS DISTINCT FROM m.amount_sle)) THEN
        v_issue := 'obligation_balance_changed';
      END IF;
    ELSIF m.purpose <> 'wallet_topup' THEN
      v_issue := 'unsupported_purpose';
    END IF;
    IF v_issue IS NOT NULL THEN
      UPDATE public.monime_payments SET settlement_error = v_issue WHERE id = m.id;
      RETURN jsonb_build_object('status', 'processing');
    END IF;

    IF m.purpose = 'wallet_topup' THEN
      INSERT INTO public.wallet_transactions (
        user_id, type, amount_sle, method, reference, description, status, recorded_by, monime_payment_id
      ) VALUES (
        m.user_id, 'topup', m.amount_sle, 'monime', m.reference, 'Wallet top-up via Monime',
        'completed', CASE WHEN p_recorded_by = 'monime_webhook' THEN 'monime_webhook' ELSE 'monime_verify' END, m.id
      ) RETURNING id INTO v_tx;
    ELSIF m.purpose = 'invoice' AND v_source = 'smart_sort' THEN
      INSERT INTO public.smart_sort_payments (invoice_id, user_id, amount_sle, method, reference, status, monime_payment_id)
      VALUES (m.related_id, m.user_id, m.amount_sle, 'monime', m.reference, 'confirmed', m.id);
      PERFORM public.increment_invoice_paid(m.related_id, m.amount_sle);
    ELSE
      INSERT INTO public.payments (
        user_id, payable_type, payable_id, amount_sle, method, status, reference, monime_payment_id, collector_id, confirmed_at
      ) VALUES (
        m.user_id, m.purpose, m.related_id, m.amount_sle, 'monime', 'confirmed', m.reference, m.id, m.initiated_by, now()
      );
      IF m.purpose = 'booking' THEN
        UPDATE public.bookings SET amount_paid_sle = v_paid + m.amount_sle, payment_method = 'monime',
          payment_status = CASE WHEN m.amount_sle = v_due THEN 'paid' ELSE 'deposit_paid' END WHERE id = m.related_id;
      ELSE
        UPDATE public.invoices SET amount_paid = v_paid + m.amount_sle, payment_method = 'monime',
          status = 'paid', paid_at = COALESCE(paid_at, now()) WHERE id = m.related_id;
      END IF;
    END IF;
  END IF;

  v_paid_at := COALESCE(m.paid_at, now());
  UPDATE public.monime_payments SET
    status = 'completed', ledger_verified_at = now(), ledger_applied_at = COALESCE(ledger_applied_at, now()),
    paid_at = v_paid_at, payment_id = COALESCE(provider_payment_id_verified, payment_id),
    invoice_source = COALESCE(invoice_source, v_source), settlement_error = NULL,
    failure_code = NULL, failure_reason = NULL, updated_at = now(),
    related_id = CASE WHEN m.purpose = 'wallet_topup' THEN COALESCE(related_id, v_tx) ELSE related_id END
  WHERE id = m.id RETURNING * INTO m;

  v_description := CASE
    WHEN m.purpose = 'wallet_topup' THEN 'Wallet top-up via Monime'
    WHEN m.purpose = 'invoice' THEN 'Invoice payment via Monime'
    WHEN m.kind = 'deposit' THEN 'Booking deposit via Monime'
    WHEN m.kind = 'balance' THEN 'Booking balance via Monime'
    WHEN m.kind = 'field' THEN 'On-site booking payment via Monime'
    ELSE 'Booking payment via Monime'
  END;
  SELECT r.id, (r.monime_payment_id IS NOT NULL OR r.email_sent IS TRUE) INTO v_receipt, v_receipt_was_linked
  FROM public.payment_receipts r WHERE r.user_id = m.user_id AND r.reference = m.reference
    AND r.payment_method = 'monime' AND r.purpose = m.purpose
    AND (r.monime_payment_id = m.id OR (r.monime_payment_id IS NULL AND (
      r.wallet_transaction_id = v_tx OR (v_linked AND r.amount_sle IN (m.amount_sle, round(m.amount_sle)))
    )))
  ORDER BY (r.monime_payment_id IS NOT NULL) DESC, r.created_at, r.id LIMIT 1 FOR UPDATE;
  IF v_receipt IS NULL THEN
    INSERT INTO public.payment_receipts (
      user_id, monime_payment_id, wallet_transaction_id, receipt_number, reference, amount_sle, currency,
      purpose, description, payment_method, payment_id, paid_at
    ) VALUES (
      m.user_id, m.id, v_tx, public.generate_receipt_number(), m.reference, m.amount_sle, m.currency,
      m.purpose, v_description, 'monime', m.payment_id, v_paid_at
    ) RETURNING id INTO v_receipt;
  ELSE
    UPDATE public.payment_receipts SET monime_payment_id = m.id, amount_sle = m.amount_sle,
      currency = m.currency, payment_id = m.payment_id, description = v_description, paid_at = v_paid_at
    WHERE id = v_receipt;
  END IF;
  UPDATE public.monime_payments SET settled_receipt_id = v_receipt WHERE id = m.id;
  IF v_receipt_was_linked IS NOT TRUE THEN
    PERFORM public.enqueue_job('send_monime_receipt', jsonb_build_object('receipt_id', v_receipt));
  END IF;
  RETURN jsonb_build_object('status', 'completed', 'receipt_id', v_receipt, 'already', COALESCE(v_linked, false));
END;
$$;

-- Old Edge Functions cannot credit from the legacy completion bit during rollout.
CREATE OR REPLACE FUNCTION public.apply_monime_ledger(p_monime_payment_id uuid)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT jsonb_build_object('applied', false, 'error', 'verified_settlement_required');
$$;

CREATE FUNCTION public.guard_monime_completion()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.status = 'completed' AND NEW.ledger_verified_at IS NULL THEN
    IF TG_OP = 'INSERT' THEN RAISE EXCEPTION 'Monime completion requires verified ledger'; END IF;
    IF OLD.status IS DISTINCT FROM 'completed' THEN RAISE EXCEPTION 'Monime completion requires verified ledger'; END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER monime_completion_guard BEFORE INSERT OR UPDATE ON public.monime_payments
  FOR EACH ROW EXECUTE FUNCTION public.guard_monime_completion();

CREATE FUNCTION public.guard_monime_artifact()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.monime_payment_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.monime_payments m WHERE m.id = NEW.monime_payment_id
      AND (m.provider_payment_id_verified IS NOT NULL OR m.ledger_verified_at IS NOT NULL)
      AND m.user_id = NEW.user_id
  ) THEN
    RAISE EXCEPTION 'Monime artifact requires verified settlement';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_monime_wallet_artifact BEFORE INSERT OR UPDATE OF monime_payment_id ON public.wallet_transactions
  FOR EACH ROW EXECUTE FUNCTION public.guard_monime_artifact();
CREATE TRIGGER guard_monime_receipt_artifact BEFORE INSERT OR UPDATE OF monime_payment_id ON public.payment_receipts
  FOR EACH ROW EXECUTE FUNCTION public.guard_monime_artifact();

-- Only server-side ledgers may link Monime attempts. Preserve the existing
-- policy behavior for other methods. Trusted SQL functions bypass these policies.
DO $$
DECLARE v_table text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['payments', 'smart_sort_payments', 'wallet_transactions'] LOOP
    EXECUTE format('CREATE POLICY no_client_monime_insert ON public.%I AS RESTRICTIVE
      FOR INSERT TO authenticated WITH CHECK (monime_payment_id IS NULL AND method IS DISTINCT FROM ''monime'')', v_table);
    EXECUTE format('CREATE POLICY no_client_monime_update ON public.%I AS RESTRICTIVE
      FOR UPDATE TO authenticated USING (monime_payment_id IS NULL AND method IS DISTINCT FROM ''monime'')
      WITH CHECK (monime_payment_id IS NULL AND method IS DISTINCT FROM ''monime'')', v_table);
    EXECUTE format('CREATE POLICY no_client_monime_delete ON public.%I AS RESTRICTIVE
      FOR DELETE TO authenticated USING (monime_payment_id IS NULL AND method IS DISTINCT FROM ''monime'')', v_table);
  END LOOP;
END;
$$;
CREATE POLICY no_client_monime_receipt_insert ON public.payment_receipts AS RESTRICTIVE
  FOR INSERT TO authenticated WITH CHECK (monime_payment_id IS NULL AND payment_method IS DISTINCT FROM 'monime');
CREATE POLICY no_client_monime_receipt_update ON public.payment_receipts AS RESTRICTIVE
  FOR UPDATE TO authenticated
  USING (monime_payment_id IS NULL AND payment_method IS DISTINCT FROM 'monime')
  WITH CHECK (monime_payment_id IS NULL AND payment_method IS DISTINCT FROM 'monime');
CREATE POLICY no_client_monime_receipt_delete ON public.payment_receipts AS RESTRICTIVE
  FOR DELETE TO authenticated USING (monime_payment_id IS NULL AND payment_method IS DISTINCT FROM 'monime');

CREATE FUNCTION public.claim_monime_inbox(p_limit int)
RETURNS SETOF public.monime_webhook_unmatched
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH claim AS (
    SELECT id FROM public.monime_webhook_unmatched
    WHERE status = 'open' AND recovery_after <= now()
    ORDER BY recovery_after, id LIMIT greatest(1, least(coalesce(p_limit, 4), 25))
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.monime_webhook_unmatched e
  SET recovery_attempts = e.recovery_attempts + 1,
      recovery_after = now() + make_interval(secs => least(21600, 90 * (2 ^ least(e.recovery_attempts, 8))::integer))
  FROM claim WHERE e.id = claim.id RETURNING e.*;
$$;

CREATE FUNCTION public.finish_monime_inbox(p_id uuid, p_attempt int, p_payment_id uuid, p_resolved boolean, p_note text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE e public.monime_webhook_unmatched;
BEGIN
  UPDATE public.monime_webhook_unmatched
  SET status = CASE WHEN p_resolved THEN 'resolved' ELSE 'open' END,
      resolved_at = CASE WHEN p_resolved THEN now() END, matched_payment_id = p_payment_id, note = p_note
  WHERE id = p_id AND status = 'open' AND recovery_attempts = p_attempt RETURNING * INTO e;
  IF FOUND AND NOT p_resolved AND e.outcome = 'completed' AND p_attempt = 3 THEN
    PERFORM public.enqueue_admin_notification(
      'monime_unmatched_payment', 'Monime payment needs review',
      'A completed Monime event has not been verified against the ledger. Review it in Finance → Mobile Money.',
      'payments', jsonb_build_object('session_id', e.session_id, 'reference', e.reference,
        'event_id', e.event_id, 'payment_id', p_payment_id)
    );
  END IF;
END;
$$;

CREATE FUNCTION public.claim_monime_reconciliation(p_limit int)
RETURNS SETOF public.monime_payments
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH claim AS (
    SELECT id FROM public.monime_payments WHERE ledger_verified_at IS NULL
      AND (status = 'completed' OR checkout_session_id IS NOT NULL AND status = 'pending')
      AND reconcile_after <= now()
    ORDER BY reconcile_after, id LIMIT greatest(1, least(coalesce(p_limit, 4), 25))
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.monime_payments AS m
  SET reconcile_attempts = m.reconcile_attempts + 1,
      reconcile_after = now() + make_interval(secs => least(21600, 90 * (2 ^ least(m.reconcile_attempts, 8))::integer))
  FROM claim WHERE m.id = claim.id RETURNING m.*;
$$;

-- Reservation always takes the owner/obligation row lock before inspecting
-- payment state. Wallet entry points take that same lock before recording any
-- debit, including the scheduled Smart Sort caller. Reserved attempts have
-- status=pending even before they receive a Monime session id.
CREATE FUNCTION public.monime_wallet_obligation_busy(p_purpose text, p_related_id uuid, p_invoice_source text, p_owner uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.monime_payments m
    WHERE m.purpose = p_purpose AND m.related_id = p_related_id AND m.user_id = p_owner
      AND (p_purpose <> 'invoice' OR m.invoice_source IS NULL OR m.invoice_source = p_invoice_source)
      AND m.ledger_verified_at IS NULL AND (
        m.provider_completed_at IS NOT NULL OR m.status = 'completed'
        OR (m.status = 'pending' AND (m.intent_id IS NOT NULL OR m.checkout_session_id IS NOT NULL))
      )
  );
$$;

ALTER FUNCTION public.pay_booking_from_wallet(uuid, numeric) RENAME TO pay_booking_from_wallet_before_monime_guard;
REVOKE ALL ON FUNCTION public.pay_booking_from_wallet_before_monime_guard(uuid, numeric) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.pay_booking_from_wallet(p_booking_id uuid, p_amount numeric)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_user uuid := auth.uid();
DECLARE v_target jsonb;
BEGIN
  IF v_user IS NOT NULL AND p_amount > 0 THEN
    -- Preserve the wallet RPC's established lock order.
    PERFORM pg_advisory_xact_lock(hashtext('wallet:' || v_user::text));
    v_target := public.lock_monime_obligation('booking', p_booking_id, NULL);
    IF (v_target->>'owner')::uuid = v_user
      AND public.monime_wallet_obligation_busy('booking', p_booking_id, NULL, v_user) THEN
      RETURN jsonb_build_object('success', false, 'code', 'monime_pending',
        'error', 'A Monime payment for this booking is still being verified.');
    END IF;
  END IF;
  RETURN public.pay_booking_from_wallet_before_monime_guard(p_booking_id, p_amount);
END;
$$;

ALTER FUNCTION public.pay_invoice_from_wallet(uuid, text) RENAME TO pay_invoice_from_wallet_before_monime_guard;
REVOKE ALL ON FUNCTION public.pay_invoice_from_wallet_before_monime_guard(uuid, text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.pay_invoice_from_wallet(p_invoice_id uuid, p_source text DEFAULT 'finance')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_user uuid := auth.uid();
DECLARE v_owner uuid;
BEGIN
  IF v_user IS NOT NULL AND p_source = 'finance' THEN
    PERFORM pg_advisory_xact_lock(hashtext('wallet:' || v_user::text));
    v_owner := (public.lock_monime_obligation('invoice', p_invoice_id, 'finance')->>'owner')::uuid;
    IF (v_owner = v_user OR public.is_admin()) AND
      public.monime_wallet_obligation_busy('invoice', p_invoice_id, 'finance', v_owner) THEN
      RETURN jsonb_build_object('success', false, 'code', 'monime_pending',
        'error', 'A Monime payment for this invoice is still being verified.');
    END IF;
  END IF;
  RETURN public.pay_invoice_from_wallet_before_monime_guard(p_invoice_id, p_source);
END;
$$;

ALTER FUNCTION public.debit_wallet_for_smart_sort_invoice(uuid) RENAME TO debit_wallet_for_smart_sort_invoice_before_monime_guard;
REVOKE ALL ON FUNCTION public.debit_wallet_for_smart_sort_invoice_before_monime_guard(uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.debit_wallet_for_smart_sort_invoice(p_invoice_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_owner uuid;
BEGIN
  v_owner := (public.lock_monime_obligation('invoice', p_invoice_id, 'smart_sort')->>'owner')::uuid;
  IF public.monime_wallet_obligation_busy('invoice', p_invoice_id, 'smart_sort', v_owner) THEN
    RETURN jsonb_build_object('success', false, 'skipped', true, 'code', 'monime_pending',
      'error', 'A Monime payment for this invoice is still being verified.');
  END IF;
  RETURN public.debit_wallet_for_smart_sort_invoice_before_monime_guard(p_invoice_id);
END;
$$;

REVOKE ALL ON FUNCTION public.pay_booking_from_wallet(uuid, numeric), public.pay_invoice_from_wallet(uuid, text),
  public.debit_wallet_for_smart_sort_invoice(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pay_booking_from_wallet(uuid, numeric), public.pay_invoice_from_wallet(uuid, text) TO authenticated;

REVOKE ALL ON FUNCTION public.monime_wallet_obligation_busy(text, uuid, text, uuid),
  public.monime_settlement_invoice_source(uuid), public.guard_monime_completion(), public.guard_monime_artifact(),
  public.note_monime_checkout_completed(uuid, text), public.record_monime_terminal_session(uuid, text, text, text, text, jsonb),
  public.settle_monime_payment(uuid, text, text, text, bigint, text, text, text, jsonb, text),
  public.claim_monime_inbox(int), public.finish_monime_inbox(uuid, int, uuid, boolean, text),
  public.claim_monime_reconciliation(int)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.note_monime_checkout_completed(uuid, text),
  public.record_monime_terminal_session(uuid, text, text, text, text, jsonb),
  public.settle_monime_payment(uuid, text, text, text, bigint, text, text, text, jsonb, text),
  public.claim_monime_inbox(int), public.finish_monime_inbox(uuid, int, uuid, boolean, text),
  public.claim_monime_reconciliation(int)
TO service_role;
