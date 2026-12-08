-- Route finance and support messages through the notification outbox so Resend
-- sends them with the existing in-app and push delivery.

ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS day_before_email_sent_at timestamptz;
ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS overdue_email_stage integer NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION public.notify_invoice_status_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_amount text := trim(to_char(COALESCE(NEW.total, 0), '999,999,990.00'));
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  END IF;
  IF NEW.status = 'sent' THEN
    PERFORM public.enqueue_notification(
      NEW.user_id, 'client', 'invoice_sent',
      'Invoice ' || NEW.invoice_number,
      'You have a new invoice for ' || COALESCE(NEW.currency, 'SLE') || ' ' || v_amount
        || '. Due ' || to_char(NEW.due_date, 'DD Mon YYYY') || '.',
      'payments',
      jsonb_build_object('invoice_id', NEW.id, 'cta_label', 'View invoice', 'link', '/?page=payments')
    );
  ELSIF NEW.status = 'paid' THEN
    PERFORM public.enqueue_notification(
      NEW.user_id, 'client', 'invoice_paid',
      'Invoice paid',
      'Invoice ' || NEW.invoice_number || ' is paid. Thank you.',
      'payments',
      jsonb_build_object('invoice_id', NEW.id, 'cta_label', 'View receipt', 'link', '/?page=payments')
    );
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_invoice_sent_email ON public.invoices;
CREATE TRIGGER trg_invoice_sent_email
  AFTER INSERT ON public.invoices
  FOR EACH ROW
  WHEN (NEW.status = 'sent')
  EXECUTE FUNCTION public.notify_invoice_status_change();

CREATE OR REPLACE FUNCTION public.notify_withdrawal_status_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_amount text := trim(to_char(COALESCE(NEW.amount_sle, 0), '999,999,990.00'));
BEGIN
  IF TG_OP = 'INSERT' AND NEW.status = 'pending' THEN
    PERFORM public.enqueue_notification(
      NEW.user_id, 'client', 'withdrawal_requested',
      'Withdrawal requested',
      'Your withdrawal request for SLE ' || v_amount || ' is waiting for finance review.',
      'payments',
      jsonb_build_object('withdrawal_id', NEW.id, 'cta_label', 'Open wallet', 'link', '/?page=payments')
    );
  ELSIF TG_OP = 'UPDATE' AND NEW.status IS DISTINCT FROM OLD.status THEN
    IF NEW.status = 'approved' THEN
      PERFORM public.enqueue_notification(NEW.user_id, 'client', 'withdrawal_approved', 'Withdrawal approved',
        'Your withdrawal of SLE ' || v_amount || ' was approved and is being processed.', 'payments',
        jsonb_build_object('withdrawal_id', NEW.id, 'link', '/?page=payments'));
    ELSIF NEW.status = 'rejected' THEN
      PERFORM public.enqueue_notification(NEW.user_id, 'client', 'withdrawal_rejected', 'Withdrawal not approved',
        'Your withdrawal of SLE ' || v_amount || ' was not approved. ' || COALESCE(NEW.admin_note, 'Contact support if you need help.'),
        'payments', jsonb_build_object('withdrawal_id', NEW.id, 'link', '/?page=support'));
    ELSIF NEW.status = 'completed' THEN
      PERFORM public.enqueue_notification(NEW.user_id, 'client', 'withdrawal_completed', 'Withdrawal sent',
        'Your withdrawal of SLE ' || v_amount || ' has been sent.', 'payments',
        jsonb_build_object('withdrawal_id', NEW.id, 'link', '/?page=payments'));
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_withdrawal_requested_email ON public.withdrawal_requests;
CREATE TRIGGER trg_withdrawal_requested_email
  AFTER INSERT ON public.withdrawal_requests
  FOR EACH ROW EXECUTE FUNCTION public.notify_withdrawal_status_change();

CREATE OR REPLACE FUNCTION public.notify_support_ticket()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM public.enqueue_admin_notification(
    'support_ticket_opened',
    'New support ticket',
    NEW.subject,
    'support',
    jsonb_build_object('ticket_id', NEW.id, 'booking_id', NEW.booking_id, 'cta_label', 'Open support', 'link', '/admin')
  );
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.notify_support_message()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ticket public.support_tickets%ROWTYPE;
BEGIN
  SELECT * INTO v_ticket FROM public.support_tickets WHERE id = NEW.ticket_id;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  IF NEW.is_staff THEN
    PERFORM public.enqueue_notification(
      v_ticket.user_id, 'client', 'support_reply',
      'Support replied',
      left(NEW.body, 180),
      'support',
      jsonb_build_object('ticket_id', v_ticket.id, 'booking_id', v_ticket.booking_id, 'cta_label', 'Read reply', 'link', '/?page=support')
    );
    UPDATE public.support_tickets
    SET status = CASE WHEN status = 'closed' THEN status ELSE 'waiting' END, updated_at = now()
    WHERE id = v_ticket.id;
  ELSE
    PERFORM public.enqueue_admin_notification(
      'support_client_reply',
      'Support ticket updated',
      v_ticket.subject,
      'support',
      jsonb_build_object('ticket_id', v_ticket.id, 'booking_id', v_ticket.booking_id)
    );
    UPDATE public.support_tickets
    SET status = CASE WHEN status IN ('resolved', 'closed') THEN status ELSE 'open' END, updated_at = now()
    WHERE id = v_ticket.id;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.notify_monime_attempts_exhausted()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.attempt_no = 3
     AND NEW.status IN ('failed', 'cancelled')
     AND NEW.ledger_verified_at IS NULL
     AND NEW.kind IS DISTINCT FROM 'field'
     AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM NEW.status) THEN
    PERFORM public.enqueue_notification(
      NEW.user_id, 'client', 'payment_attempts_exhausted',
      'Payment not completed',
      'All 3 attempts for reference ' || NEW.reference || ' were used. No further automatic checkout will start.',
      'payments',
      jsonb_build_object('reference', NEW.reference, 'cta_label', 'Contact support', 'link', '/?page=support')
    );
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_monime_attempts_exhausted_email ON public.monime_payments;
CREATE TRIGGER trg_monime_attempts_exhausted_email
  AFTER INSERT OR UPDATE OF status ON public.monime_payments
  FOR EACH ROW EXECUTE FUNCTION public.notify_monime_attempts_exhausted();

CREATE OR REPLACE FUNCTION public.notify_operational_email_reminders()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count integer := 0;
  v_row record;
  v_stage integer;
  v_due numeric;
BEGIN
  FOR v_row IN
    SELECT id, user_id, service_slug, scheduled_date
    FROM public.bookings
    WHERE deleted_at IS NULL
      AND status IN ('confirmed', 'in_progress')
      AND scheduled_date = CURRENT_DATE + 1
      AND day_before_email_sent_at IS NULL
      AND user_id IS NOT NULL
  LOOP
    PERFORM public.enqueue_notification(
      v_row.user_id, 'client', 'booking_day_before',
      'Service tomorrow',
      'Your ' || replace(COALESCE(v_row.service_slug, 'service'), '_', ' ')
        || ' booking is scheduled for ' || to_char(v_row.scheduled_date, 'DD Mon YYYY') || '.',
      'bookings',
      jsonb_build_object('booking_id', v_row.id, 'service_slug', v_row.service_slug, 'cta_label', 'View booking', 'link', '/?page=bookings')
    );
    UPDATE public.bookings SET day_before_email_sent_at = now() WHERE id = v_row.id;
    v_count := v_count + 1;
  END LOOP;

  FOR v_row IN
    SELECT id, user_id, invoice_number, due_date, total, amount_paid, overdue_email_stage
    FROM public.invoices
    WHERE status IN ('sent', 'overdue')
      AND due_date < CURRENT_DATE
      AND COALESCE(amount_paid, 0) < COALESCE(total, 0)
  LOOP
    v_due := CURRENT_DATE - v_row.due_date;
    v_stage := CASE WHEN v_due >= 14 THEN 14 WHEN v_due >= 7 THEN 7 WHEN v_due >= 1 THEN 1 ELSE 0 END;
    IF v_stage > COALESCE(v_row.overdue_email_stage, 0) THEN
      PERFORM public.enqueue_notification(
        v_row.user_id, 'client', 'invoice_overdue',
        'Invoice overdue',
        v_row.invoice_number || ' was due on ' || to_char(v_row.due_date, 'DD Mon YYYY')
          || '. SLE ' || trim(to_char(v_row.total - COALESCE(v_row.amount_paid, 0), '999,999,990.00')) || ' is still unpaid.',
        'payments',
        jsonb_build_object('invoice_id', v_row.id, 'cta_label', 'Pay invoice', 'link', '/?page=payments')
      );
      UPDATE public.invoices SET overdue_email_stage = v_stage WHERE id = v_row.id;
      v_count := v_count + 1;
    END IF;
  END LOOP;
  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.notify_invoice_status_change(), public.notify_withdrawal_status_change(),
  public.notify_support_ticket(), public.notify_support_message(), public.notify_monime_attempts_exhausted(),
  public.notify_operational_email_reminders()
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.notify_operational_email_reminders() TO service_role;
