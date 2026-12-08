-- Email a client or employee when they receive a message, remind staff to clock in,
-- and email job assignments instead of leaving them in the app only.

CREATE TABLE IF NOT EXISTS public.email_reminder_log (
  kind text NOT NULL,
  subject_id uuid NOT NULL,
  work_date date NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, subject_id, work_date)
);

CREATE OR REPLACE FUNCTION public.on_message_created_enqueue_notif()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner uuid;
  v_service uuid;
  v_worker uuid;
  v_preview text;
  v_meta jsonb;
BEGIN
  SELECT user_id, service_id INTO v_owner, v_service FROM public.bookings WHERE id = NEW.booking_id;
  v_preview := left(COALESCE(NULLIF(btrim(NEW.content), ''), 'Sent a photo'), 160);
  v_meta := jsonb_build_object(
    'booking_id', NEW.booking_id,
    'channels_email', true,
    'cta_label', 'Open the message',
    'link', CASE WHEN NEW.sender_id IS NOT DISTINCT FROM v_owner THEN '/employee' ELSE '/?page=inbox' END
  );

  IF NEW.sender_id IS NOT DISTINCT FROM v_owner THEN
    PERFORM public.enqueue_admin_notification(
      'new_message', 'New client message',
      COALESCE(NEW.sender_name, 'A client') || ': ' || v_preview,
      'messages', v_meta || jsonb_build_object('link', '/admin')
    );
    FOR v_worker IN
      SELECT DISTINCT people.user_id FROM (
        SELECT e.user_id
        FROM public.field_assignments fa
        JOIN public.employees e ON e.id = fa.employee_id
        WHERE fa.booking_id = NEW.booking_id
        UNION
        SELECT e.user_id
        FROM public.employees e
        JOIN public.employee_capabilities c ON c.employee_id = e.id
        WHERE e.service_id = v_service
          AND e.status = 'active'
          AND c.capability_key = 'div.message_clients'
      ) AS people
      WHERE people.user_id IS NOT NULL AND people.user_id IS DISTINCT FROM NEW.sender_id
    LOOP
      PERFORM public.enqueue_notification(
        v_worker, 'employee', 'client_message', 'New client message',
        COALESCE(NEW.sender_name, 'The client') || ': ' || v_preview,
        'messages', v_meta
      );
    END LOOP;
  ELSIF v_owner IS NOT NULL AND v_owner IS DISTINCT FROM NEW.sender_id THEN
    PERFORM public.enqueue_notification(
      v_owner, 'client', 'staff_reply', 'New message from AlphaTek',
      COALESCE(NEW.sender_name, 'AlphaTek') || ': ' || v_preview,
      'messages', v_meta
    );
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.trg_booking_assigned_notify()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.assigned_to IS NOT NULL AND NEW.assigned_to IS DISTINCT FROM OLD.assigned_to THEN
    PERFORM public.enqueue_notification(
      NEW.assigned_to, 'employee', 'job_assignment', 'Job assigned to you',
      'A booking was assigned to you. Open My Schedule to see the details.',
      'field_dispatch',
      jsonb_build_object('booking_id', NEW.id, 'channels_email', true, 'cta_label', 'Open schedule', 'link', '/employee')
    );
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.on_field_assignment_created_enqueue_notif()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id uuid;
BEGIN
  SELECT user_id INTO v_user_id FROM public.employees WHERE id = NEW.employee_id;
  IF v_user_id IS NOT NULL THEN
    PERFORM public.enqueue_notification(
      v_user_id, 'field', 'job_assignment', 'New job assigned',
      'You have a new job' || COALESCE(' for ' || NEW.customer_name, '') || '. Open the field app for the address and time.',
      'field_dispatch',
      jsonb_build_object('assignment_id', NEW.id, 'booking_id', NEW.booking_id, 'channels_email', true, 'cta_label', 'Open field app', 'link', '/field')
    );
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.notify_clock_in_reminders()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count integer := 0;
  v_row record;
  v_names text := '';
  v_missing integer := 0;
BEGIN
  IF EXTRACT(HOUR FROM now() AT TIME ZONE 'Africa/Freetown') < 8 THEN
    RETURN 0;
  END IF;

  FOR v_row IN
    SELECT e.id, e.user_id, e.full_name
    FROM public.employees e
    WHERE e.status = 'active'
      AND e.user_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM public.leave_requests lr
        WHERE lr.employee_id = e.id AND lr.status = 'approved'
          AND CURRENT_DATE BETWEEN lr.start_date AND lr.end_date
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.office_attendance oa
        WHERE oa.employee_id = e.id AND oa.work_date = CURRENT_DATE AND oa.clock_in_at IS NOT NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.field_attendance fa
        WHERE fa.employee_id = e.id AND fa.work_date = CURRENT_DATE AND fa.clock_in IS NOT NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.email_reminder_log log
        WHERE log.kind = 'clock_in' AND log.subject_id = e.id AND log.work_date = CURRENT_DATE
      )
  LOOP
    PERFORM public.enqueue_notification(
      v_row.user_id, 'employee', 'clock_in_reminder', 'Please clock in',
      'You have not clocked in for today. Open the employee portal or field app and clock in when you start work.',
      'hr',
      jsonb_build_object('channels_email', true, 'cta_label', 'Clock in', 'link', '/employee')
    );
    INSERT INTO public.email_reminder_log (kind, subject_id, work_date) VALUES ('clock_in', v_row.id, CURRENT_DATE);
    v_names := v_names || CASE WHEN v_names = '' THEN '' ELSE ', ' END || COALESCE(v_row.full_name, 'An employee');
    v_missing := v_missing + 1;
    v_count := v_count + 1;
  END LOOP;

  IF v_missing > 0 AND NOT EXISTS (
    SELECT 1 FROM public.email_reminder_log
    WHERE kind = 'clock_in_admin' AND subject_id = '00000000-0000-0000-0000-000000000000' AND work_date = CURRENT_DATE
  ) THEN
    PERFORM public.enqueue_admin_notification(
      'clock_in_missing', 'Employees have not clocked in',
      v_missing::text || ' active employee(s) have no clock-in today: ' || left(v_names, 500),
      'hr',
      jsonb_build_object('channels_email', true, 'cta_label', 'Review attendance', 'link', '/admin')
    );
    INSERT INTO public.email_reminder_log (kind, subject_id, work_date)
    VALUES ('clock_in_admin', '00000000-0000-0000-0000-000000000000', CURRENT_DATE);
  END IF;
  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.notify_clock_in_reminders() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.notify_clock_in_reminders() TO service_role;
