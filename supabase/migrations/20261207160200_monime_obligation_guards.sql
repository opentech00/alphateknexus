-- A quote must not change after a payment session can take money. This uses
-- the booking row held by reservation. Non-price edits remain available.
CREATE FUNCTION public.guard_monime_quote_amount()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
BEGIN
  IF (public.booking_total_sle(NEW.details) IS DISTINCT FROM public.booking_total_sle(OLD.details)
      OR public.safe_numeric(NEW.details->>'deposit_sle') IS DISTINCT FROM public.safe_numeric(OLD.details->>'deposit_sle'))
    AND public.monime_wallet_obligation_busy('booking', OLD.id, NULL, OLD.user_id) THEN
    RAISE EXCEPTION 'This booking has a Monime payment awaiting verification. Check its status before changing the price or deposit.';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER monime_quote_amount_guard BEFORE UPDATE OF details ON public.bookings
  FOR EACH ROW EXECUTE FUNCTION public.guard_monime_quote_amount();

-- For legacy sessions that already had a stale amount, verifying their outcome
-- is safe, but do not offer the hosted payment URL again.
CREATE FUNCTION public.monime_checkout_matches_obligation(p_payment_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  m public.monime_payments;
  v_target jsonb;
  v_due numeric;
  v_paid numeric;
  v_source text;
BEGIN
  SELECT * INTO m FROM public.monime_payments WHERE id = p_payment_id;
  IF NOT FOUND OR m.status <> 'pending' OR m.provider_completed_at IS NOT NULL THEN RETURN false; END IF;
  IF m.purpose = 'wallet_topup' THEN RETURN true; END IF;
  v_source := COALESCE(m.invoice_source,
    CASE WHEN m.purpose = 'invoice' THEN public.monime_settlement_invoice_source(m.related_id) END);
  v_target := public.lock_monime_obligation(m.purpose, m.related_id, v_source);
  IF v_target IS NULL OR (v_target->>'owner')::uuid IS DISTINCT FROM m.user_id
    OR (v_target->>'payable')::boolean IS NOT TRUE THEN RETURN false; END IF;
  v_paid := (v_target->>'paid')::numeric;
  v_due := round((v_target->>'total')::numeric - v_paid, 2);
  IF m.purpose = 'booking' AND m.kind = 'deposit' THEN
    RETURN COALESCE(v_paid = 0 AND m.amount_sle < v_due
      AND round(public.safe_numeric(v_target->>'deposit'), 2) = m.amount_sle, false);
  END IF;
  RETURN COALESCE(v_due > 0 AND v_due = m.amount_sle, false);
END;
$$;

CREATE FUNCTION public.monime_payment_retry_available(p_payment_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  m public.monime_payments;
  v_source text;
  v_target jsonb;
  v_paid numeric;
BEGIN
  SELECT * INTO m FROM public.monime_payments WHERE id = p_payment_id;
  IF NOT FOUND OR m.status NOT IN ('failed', 'cancelled') OR m.provider_completed_at IS NOT NULL
    OR m.kind = 'field' OR m.attempt_no >= 3 THEN RETURN false; END IF;
  IF m.purpose = 'wallet_topup' THEN RETURN public.wallet_feature_enabled(); END IF;
  v_source := COALESCE(m.invoice_source,
    CASE WHEN m.purpose = 'invoice' THEN public.monime_settlement_invoice_source(m.related_id) END);
  v_target := public.lock_monime_obligation(m.purpose, m.related_id, v_source);
  IF v_target IS NULL OR (v_target->>'owner')::uuid IS DISTINCT FROM m.user_id
    OR (v_target->>'payable')::boolean IS NOT TRUE
    OR public.monime_wallet_obligation_busy(m.purpose, m.related_id, v_source, m.user_id) THEN RETURN false; END IF;
  v_paid := (v_target->>'paid')::numeric;
  RETURN COALESCE(round((v_target->>'total')::numeric - v_paid, 2) > 0
    AND (m.purpose <> 'booking' OR (v_paid > 0) = (m.kind = 'balance')), false);
END;
$$;

-- Bank approval can otherwise mark the same booking verified while the client
-- or field team has a payable Monime session. Keep the existing review path for
-- unrelated bookings and for valid bank payments against a remaining balance.
ALTER FUNCTION public.finance_review_bank_slip(uuid, boolean, text) RENAME TO finance_review_bank_slip_before_monime;
REVOKE ALL ON FUNCTION public.finance_review_bank_slip_before_monime(uuid, boolean, text)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.finance_review_bank_slip(p_id uuid, p_approve boolean, p_reason text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  slip public.payment_verifications;
  v_target jsonb;
  v_due numeric;
BEGIN
  IF p_approve AND public.finance_can_manage_ledgers() THEN
    SELECT * INTO slip FROM public.payment_verifications WHERE id = p_id FOR UPDATE;
    IF FOUND AND slip.status = 'pending' THEN
      v_target := public.lock_monime_obligation('booking', slip.booking_id, NULL);
      IF public.monime_wallet_obligation_busy('booking', slip.booking_id, NULL, slip.user_id) THEN
        RETURN jsonb_build_object('success', false, 'error', 'A Monime payment is still being verified for this booking.');
      END IF;
      IF EXISTS (SELECT 1 FROM public.monime_payments m WHERE m.purpose = 'booking'
        AND m.related_id = slip.booking_id AND m.user_id = slip.user_id AND m.ledger_verified_at IS NOT NULL) THEN
        v_due := (v_target->>'total')::numeric - (v_target->>'paid')::numeric;
        IF (v_target->>'payable')::boolean IS NOT TRUE OR v_due <= 0
          OR slip.amount_sle IS NULL OR slip.amount_sle > v_due THEN
          RETURN jsonb_build_object('success', false, 'error', 'Monime already covered this payment or part of it. Review this bank slip in Finance before crediting it.');
        END IF;
      END IF;
    END IF;
  END IF;
  RETURN public.finance_review_bank_slip_before_monime(p_id, p_approve, p_reason);
END;
$$;

REVOKE ALL ON FUNCTION public.guard_monime_quote_amount(), public.monime_checkout_matches_obligation(uuid), public.monime_payment_retry_available(uuid),
  public.finance_review_bank_slip(uuid, boolean, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.monime_checkout_matches_obligation(uuid), public.monime_payment_retry_available(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.finance_review_bank_slip(uuid, boolean, text) TO authenticated;
