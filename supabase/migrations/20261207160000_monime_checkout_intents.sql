-- Reserve the local attempt before talking to Monime. The provider request is private
-- and is replayed with the same Space, idempotency key and serialized body.
CREATE TABLE public.monime_checkout_intents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  purpose text NOT NULL CHECK (purpose IN ('booking', 'invoice', 'wallet_topup')),
  related_id uuid,
  scope_key text NOT NULL,
  enforced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, scope_key)
);

ALTER TABLE public.monime_payments
  ADD COLUMN intent_id uuid REFERENCES public.monime_checkout_intents(id) ON DELETE SET NULL,
  ADD COLUMN attempt_no integer CHECK (attempt_no BETWEEN 1 AND 3),
  ADD COLUMN invoice_source text CHECK (invoice_source IN ('finance', 'smart_sort'));

CREATE UNIQUE INDEX monime_attempt_budget_uidx
  ON public.monime_payments (intent_id, attempt_no) WHERE attempt_no IS NOT NULL;
CREATE INDEX monime_attempt_latest_idx
  ON public.monime_payments (intent_id, created_at DESC, id);

CREATE TABLE public.monime_checkout_requests (
  payment_id uuid PRIMARY KEY REFERENCES public.monime_payments(id) ON DELETE CASCADE,
  space_id text NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  request_body text NOT NULL,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  claim_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX monime_checkout_requests_due_idx ON public.monime_checkout_requests (next_attempt_at);

ALTER TABLE public.monime_checkout_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.monime_checkout_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.monime_checkout_intents, public.monime_checkout_requests FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.monime_checkout_intents, public.monime_checkout_requests TO service_role;

DROP POLICY IF EXISTS "insert_own_monime_payments" ON public.monime_payments;
DROP POLICY IF EXISTS "update_own_monime_payments" ON public.monime_payments;
DROP POLICY IF EXISTS "delete_own_monime_payments" ON public.monime_payments;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.monime_payments FROM PUBLIC, anon, authenticated;

-- Use the same row lock as the existing wallet RPCs. The returned state is a
-- fresh snapshot for amount/owner validation in the same reservation transaction.
CREATE FUNCTION public.lock_monime_obligation(p_purpose text, p_related_id uuid, p_invoice_source text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  b public.bookings;
  f public.invoices;
  s public.smart_sort_invoices;
BEGIN
  IF p_purpose = 'booking' THEN
    SELECT * INTO b FROM public.bookings WHERE id = p_related_id FOR UPDATE;
    IF FOUND THEN
      RETURN jsonb_build_object(
        'owner', b.user_id, 'total', public.booking_total_sle(b.details),
        'paid', coalesce(b.amount_paid_sle, 0), 'deposit', b.details->'deposit_sle',
        'payable', b.deleted_at IS NULL AND b.status IS DISTINCT FROM 'cancelled'
          AND coalesce(b.payment_status, '') NOT IN ('paid', 'verified')
      );
    END IF;
  ELSIF p_purpose = 'invoice' AND p_invoice_source = 'finance' THEN
    SELECT * INTO f FROM public.invoices WHERE id = p_related_id FOR UPDATE;
    IF FOUND THEN
      RETURN jsonb_build_object('owner', f.user_id, 'total', f.total, 'paid', coalesce(f.amount_paid, 0),
        'payable', coalesce(f.status, '') NOT IN ('paid', 'draft', 'cancelled', 'void'));
    END IF;
  ELSIF p_purpose = 'invoice' AND p_invoice_source = 'smart_sort' THEN
    SELECT * INTO s FROM public.smart_sort_invoices WHERE id = p_related_id FOR UPDATE;
    IF FOUND THEN
      RETURN jsonb_build_object('owner', s.user_id, 'total', s.amount_sle, 'paid', coalesce(s.amount_paid_sle, 0),
        'payable', coalesce(s.status, '') NOT IN ('paid', 'draft', 'cancelled', 'void'));
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION public.reserve_monime_checkout(
  p_owner uuid, p_purpose text, p_related_id uuid, p_invoice_source text,
  p_topup_order_id uuid, p_previous_reference text, p_enforce boolean,
  p_reference text, p_idempotency_key text, p_space_id text, p_request_body text,
  p_amount numeric, p_kind text, p_initiated_by uuid
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_intent public.monime_checkout_intents;
  v_previous public.monime_payments;
  v_latest public.monime_payments;
  v_active public.monime_payments;
  v_settled public.monime_payments;
  v_payment public.monime_payments;
  v_scope text;
  v_target jsonb;
  v_paid numeric;
  v_total numeric;
  v_due numeric;
  v_deposit numeric;
  v_no integer;
  v_active_count integer;
  v_channel_field boolean := p_kind = 'field';
  v_enforced boolean;
BEGIN
  IF p_owner IS NULL OR p_purpose IS NULL OR p_purpose NOT IN ('booking', 'invoice', 'wallet_topup')
     OR p_amount IS NULL OR p_amount <= 0 OR p_kind IS NULL THEN
    RETURN jsonb_build_object('action', 'invalid');
  END IF;

  IF p_previous_reference IS NOT NULL THEN
    SELECT * INTO v_previous FROM public.monime_payments
    WHERE reference = p_previous_reference AND user_id = p_owner AND kind <> 'field';
    IF NOT FOUND OR v_previous.purpose <> p_purpose
       OR (p_purpose <> 'wallet_topup' AND v_previous.related_id IS DISTINCT FROM p_related_id) THEN
      RETURN jsonb_build_object('action', 'not_found');
    END IF;
  END IF;

  IF p_purpose = 'wallet_topup' THEN
    -- Different intentional orders may have equal amounts. Legacy clients have
    -- no order id, so use the old owner+amount scope only for those requests.
    PERFORM pg_advisory_xact_lock(hashtextextended('monime-topup:' || p_owner::text, 0));
    IF v_previous.id IS NOT NULL AND v_previous.intent_id IS NULL THEN
      v_scope := 'topup-legacy:' || round(v_previous.amount_sle, 2)::text;
    ELSIF p_topup_order_id IS NOT NULL THEN
      v_scope := 'topup:' || p_topup_order_id::text;
    ELSIF v_previous.intent_id IS NULL THEN
      v_scope := 'topup-legacy:' || round(p_amount, 2)::text;
    END IF;
  ELSE
    v_target := public.lock_monime_obligation(p_purpose, p_related_id, p_invoice_source);
    IF v_target IS NULL OR (v_target->>'owner')::uuid IS DISTINCT FROM p_owner THEN
      RETURN jsonb_build_object('action', 'not_found');
    END IF;
    v_paid := (v_target->>'paid')::numeric;
    v_total := (v_target->>'total')::numeric;
    v_due := round(v_total - v_paid, 2);
    IF p_purpose = 'booking' THEN
      v_scope := 'booking:' || p_related_id::text ||
        CASE WHEN v_channel_field THEN ':field' WHEN v_paid > 0 THEN ':balance' ELSE ':initial' END;
      IF p_kind = 'deposit' THEN
        BEGIN
          v_deposit := (v_target->>'deposit')::numeric;
        EXCEPTION WHEN invalid_text_representation THEN
          v_deposit := NULL;
        END;
      END IF;
    ELSE
      v_scope := 'invoice:' || p_invoice_source || ':' || p_related_id::text;
    END IF;
  END IF;

  IF v_previous.id IS NOT NULL THEN
    -- The obligation/top-up lock may have waited for a prior reservation or
    -- settlement; use the reference's post-lock intent and final state.
    SELECT * INTO v_previous FROM public.monime_payments WHERE id = v_previous.id;
  END IF;

  IF v_previous.intent_id IS NOT NULL THEN
    SELECT * INTO v_intent FROM public.monime_checkout_intents WHERE id = v_previous.intent_id FOR UPDATE;
  ELSIF v_scope IS NOT NULL THEN
    INSERT INTO public.monime_checkout_intents (user_id, purpose, related_id, scope_key)
      VALUES (p_owner, p_purpose, p_related_id, v_scope) ON CONFLICT (user_id, scope_key) DO NOTHING;
    SELECT * INTO v_intent FROM public.monime_checkout_intents
      WHERE user_id = p_owner AND scope_key = v_scope FOR UPDATE;
  END IF;

  v_enforced := NOT v_channel_field AND (coalesce(p_enforce, false) OR v_intent.enforced_at IS NOT NULL);
  IF v_enforced AND v_intent.enforced_at IS NULL THEN
    UPDATE public.monime_checkout_intents SET enforced_at = now() WHERE id = v_intent.id;
  END IF;

  -- The obligation lock coordinates old and new sessions across client and field
  -- channels. Never open another hosted checkout while one can still take funds.
  IF p_purpose = 'wallet_topup' THEN
    SELECT count(*) INTO v_active_count FROM public.monime_payments
    WHERE user_id = p_owner AND purpose = p_purpose AND status = 'pending'
      AND (intent_id = v_intent.id OR (intent_id IS NULL AND amount_sle = p_amount));
    SELECT * INTO v_active FROM public.monime_payments
    WHERE user_id = p_owner AND purpose = p_purpose AND status = 'pending'
      AND (intent_id = v_intent.id OR (intent_id IS NULL AND amount_sle = p_amount))
    ORDER BY created_at DESC, id DESC LIMIT 1;
  ELSE
    SELECT count(*) INTO v_active_count FROM public.monime_payments
    WHERE user_id = p_owner AND purpose = p_purpose AND related_id = p_related_id AND status = 'pending'
      AND (p_purpose <> 'invoice' OR invoice_source IS NULL OR invoice_source = p_invoice_source);
    SELECT * INTO v_active FROM public.monime_payments
    WHERE user_id = p_owner AND purpose = p_purpose AND related_id = p_related_id AND status = 'pending'
      AND (p_purpose <> 'invoice' OR invoice_source IS NULL OR invoice_source = p_invoice_source)
    ORDER BY created_at DESC, id DESC LIMIT 1;
  END IF;

  SELECT * INTO v_latest FROM public.monime_payments WHERE intent_id = v_intent.id
  ORDER BY created_at DESC, id DESC LIMIT 1;

  -- A previous attempt can settle late. Do not send the client back into a
  -- newer session for an intent with confirmed or already-applied funds.
  IF NOT v_channel_field THEN
    SELECT m.* INTO v_settled FROM public.monime_payments m
      WHERE m.intent_id = v_intent.id AND
        (m.status = 'completed' OR to_jsonb(m)->>'provider_completed_at' IS NOT NULL)
      ORDER BY (to_jsonb(m)->>'ledger_verified_at' IS NOT NULL) DESC, m.created_at DESC, m.id DESC
      LIMIT 1;
    IF v_settled.id IS NOT NULL AND (
        v_enforced OR v_latest.id = v_settled.id AND p_previous_reference IS NOT NULL
        OR p_topup_order_id IS NOT NULL
      ) THEN
      RETURN jsonb_build_object('action', 'outcome', 'payment', to_jsonb(v_settled));
    END IF;
  END IF;

  IF v_active_count > 1 OR (
    v_active.id IS NOT NULL AND (
      (v_active.kind = 'field') <> v_channel_field
      OR (v_channel_field AND v_active.initiated_by IS DISTINCT FROM p_initiated_by)
    )
  ) THEN
    RETURN jsonb_build_object('action', 'obligation_busy');
  END IF;

  IF v_active.id IS NOT NULL THEN
    -- Adopt a single legacy payable session as attempt one when enabling a scope.
    -- Do not renumber or move attempts that already belong to another intent.
    IF (v_active.intent_id IS NULL OR v_active.intent_id = v_intent.id)
       AND (v_latest.id IS NULL OR v_latest.id = v_active.id) THEN
      UPDATE public.monime_payments
      SET intent_id = v_intent.id,
          attempt_no = CASE WHEN v_enforced THEN coalesce(attempt_no, 1) ELSE attempt_no END,
          invoice_source = coalesce(invoice_source, p_invoice_source)
      WHERE id = v_active.id RETURNING * INTO v_active;
    END IF;
    RETURN jsonb_build_object('action', 'resume', 'payment', to_jsonb(v_active));
  END IF;

  IF v_latest.id IS NULL AND v_previous.id IS NOT NULL THEN
    -- A terminal pre-migration attempt can be retried by its owner and counts
    -- as the original attempt of the newly managed intent.
    UPDATE public.monime_payments
    SET intent_id = v_intent.id, attempt_no = CASE WHEN v_enforced THEN 1 ELSE NULL END,
        invoice_source = coalesce(invoice_source, p_invoice_source)
    WHERE id = v_previous.id RETURNING * INTO v_latest;
  ELSIF v_enforced AND v_latest.id IS NOT NULL AND v_latest.attempt_no IS NULL THEN
    UPDATE public.monime_payments SET attempt_no = 1
      WHERE id = v_latest.id RETURNING * INTO v_latest;
  END IF;

  IF v_latest.id IS NOT NULL AND (
    (p_previous_reference IS NOT NULL AND v_latest.reference <> p_previous_reference)
    OR (v_latest.status = 'completed' AND (v_enforced OR p_topup_order_id IS NOT NULL OR p_previous_reference IS NOT NULL))
    OR (v_enforced AND (p_previous_reference IS NULL OR v_latest.attempt_no >= 3))
    OR (p_topup_order_id IS NOT NULL AND p_previous_reference IS NULL)
  ) THEN
    RETURN jsonb_build_object('action', 'outcome', 'payment', to_jsonb(v_latest));
  END IF;

  IF p_previous_reference IS NOT NULL AND (v_latest.id IS NULL OR v_latest.status NOT IN ('failed', 'cancelled')) THEN
    RETURN jsonb_build_object('action', 'outcome', 'payment', to_jsonb(v_latest));
  END IF;

  IF p_purpose <> 'wallet_topup' THEN
    IF coalesce((v_target->>'payable')::boolean, false) IS NOT TRUE OR v_due IS NULL OR v_due <= 0 THEN
      RETURN jsonb_build_object('action', 'not_payable');
    END IF;
    IF (p_kind = 'deposit' AND (v_paid <> 0 OR v_deposit IS NULL OR v_deposit <= 0 OR v_deposit >= v_due
        OR round(v_deposit, 2) <> p_amount))
      OR (p_kind <> 'deposit' AND (v_due <> p_amount
        OR (p_purpose = 'booking' AND NOT v_channel_field AND (p_kind = 'balance') <> (v_paid > 0)))) THEN
      RETURN jsonb_build_object('action', 'amount_changed');
    END IF;
    -- A retry from the deposit stage is not a new request to pay the balance.
    IF p_purpose = 'booking' AND p_previous_reference IS NOT NULL AND v_intent.scope_key <> v_scope THEN
      RETURN jsonb_build_object('action', 'outcome', 'payment', to_jsonb(v_latest));
    END IF;
  ELSIF NOT public.wallet_feature_enabled() THEN
    RETURN jsonb_build_object('action', 'wallet_disabled');
  ELSIF p_previous_reference IS NOT NULL AND v_latest.amount_sle IS DISTINCT FROM p_amount THEN
    RETURN jsonb_build_object('action', 'amount_changed');
  END IF;

  IF v_enforced THEN
    SELECT coalesce(max(attempt_no), 0) + 1 INTO v_no FROM public.monime_payments WHERE intent_id = v_intent.id;
    IF v_no > 3 THEN
      RETURN jsonb_build_object('action', 'outcome', 'payment', to_jsonb(v_latest));
    END IF;
  END IF;

  INSERT INTO public.monime_payments (
    user_id, reference, amount_sle, currency, status, purpose, related_id, kind,
    initiated_by, intent_id, attempt_no, invoice_source, created_at
  ) VALUES (
    p_owner, p_reference, p_amount, 'SLE', 'pending', p_purpose, p_related_id, p_kind,
    p_initiated_by, v_intent.id, v_no, p_invoice_source, clock_timestamp()
  ) RETURNING * INTO v_payment;

  INSERT INTO public.monime_checkout_requests (payment_id, space_id, idempotency_key, request_body)
  VALUES (v_payment.id, p_space_id, p_idempotency_key, p_request_body);

  RETURN jsonb_build_object('action', 'create', 'payment', to_jsonb(v_payment));
END;
$$;

-- A short lease throttles simultaneous verification/worker retries. It does not
-- change the logical attempt or its Monime key if the Edge Function crashes.
CREATE FUNCTION public.claim_monime_checkout_request(p_payment_id uuid, p_space_id text)
RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
  UPDATE public.monime_checkout_requests AS r
  SET claim_count = r.claim_count + 1,
      next_attempt_at = now() + make_interval(secs => least(300, 15 * (r.claim_count + 1)))
  WHERE r.payment_id = p_payment_id AND r.space_id = p_space_id AND r.next_attempt_at <= now()
    AND EXISTS (SELECT 1 FROM public.monime_payments m
      WHERE m.id = r.payment_id AND m.status = 'pending' AND m.checkout_session_id IS NULL)
  RETURNING to_jsonb(r);
$$;

CREATE FUNCTION public.due_monime_checkout_creations(p_space_id text, p_limit integer DEFAULT 4)
RETURNS SETOF public.monime_payments
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
  SELECT m.* FROM public.monime_checkout_requests r
  JOIN public.monime_payments m ON m.id = r.payment_id
  WHERE r.space_id = p_space_id AND r.next_attempt_at <= now()
    AND m.status = 'pending' AND m.checkout_session_id IS NULL
  ORDER BY r.next_attempt_at, r.payment_id
  LIMIT greatest(1, least(coalesce(p_limit, 4), 25));
$$;

REVOKE ALL ON FUNCTION public.lock_monime_obligation(text, uuid, text),
  public.reserve_monime_checkout(uuid, text, uuid, text, uuid, text, boolean, text, text, text, text, numeric, text, uuid),
  public.claim_monime_checkout_request(uuid, text), public.due_monime_checkout_creations(text, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.lock_monime_obligation(text, uuid, text),
  public.reserve_monime_checkout(uuid, text, uuid, text, uuid, text, boolean, text, text, text, text, numeric, text, uuid),
  public.claim_monime_checkout_request(uuid, text), public.due_monime_checkout_creations(text, integer)
  TO service_role;
