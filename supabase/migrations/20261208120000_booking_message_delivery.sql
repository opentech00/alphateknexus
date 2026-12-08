-- One client-visible booking thread, with read receipts and alerts to the other party.

CREATE TABLE IF NOT EXISTS public.message_reads (
  message_id uuid NOT NULL REFERENCES public.messages(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  read_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, user_id)
);

ALTER TABLE public.message_reads ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS assigned_select_booking_messages ON public.messages;
CREATE POLICY assigned_select_booking_messages ON public.messages
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.field_assignments fa
      JOIN public.employees e ON e.id = fa.employee_id
      WHERE fa.booking_id = messages.booking_id AND e.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS assigned_insert_client_visible_messages ON public.messages;
CREATE POLICY assigned_insert_client_visible_messages ON public.messages
  FOR INSERT TO authenticated
  WITH CHECK (
    auth.uid() = sender_id
    AND EXISTS (
      SELECT 1 FROM public.field_assignments fa
      JOIN public.employees e ON e.id = fa.employee_id
      WHERE fa.booking_id = messages.booking_id AND e.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS message_reads_select ON public.message_reads;
CREATE POLICY message_reads_select ON public.message_reads
  FOR SELECT TO authenticated
  USING (
    user_id = auth.uid()
    OR public.is_admin()
    OR EXISTS (
      SELECT 1 FROM public.messages m
      JOIN public.bookings b ON b.id = m.booking_id
      WHERE m.id = message_reads.message_id AND b.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS message_reads_insert ON public.message_reads;
CREATE POLICY message_reads_insert ON public.message_reads
  FOR INSERT TO authenticated
  WITH CHECK (user_id = auth.uid());

CREATE OR REPLACE FUNCTION public.on_message_created_enqueue_notif()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner uuid;
  v_worker uuid;
  v_preview text;
BEGIN
  SELECT user_id INTO v_owner FROM public.bookings WHERE id = NEW.booking_id;
  v_preview := left(COALESCE(NULLIF(btrim(NEW.content), ''), 'Sent a photo'), 160);

  IF NEW.sender_id IS NOT DISTINCT FROM v_owner THEN
    PERFORM public.enqueue_admin_notification(
      'new_message', 'New client message',
      COALESCE(NEW.sender_name, 'A client') || ': ' || v_preview,
      'messages',
      jsonb_build_object('booking_id', NEW.booking_id, 'cta_label', 'Open messages', 'link', '/admin')
    );
    FOR v_worker IN
      SELECT DISTINCT e.user_id
      FROM public.field_assignments fa
      JOIN public.employees e ON e.id = fa.employee_id
      WHERE fa.booking_id = NEW.booking_id
        AND e.user_id IS NOT NULL
        AND e.user_id IS DISTINCT FROM NEW.sender_id
    LOOP
      PERFORM public.enqueue_notification(
        v_worker, 'employee', 'client_message', 'Client message',
        COALESCE(NEW.sender_name, 'The client') || ': ' || v_preview,
        'messages',
        jsonb_build_object('booking_id', NEW.booking_id, 'cta_label', 'Open job', 'link', '/employee')
      );
    END LOOP;
  ELSIF v_owner IS NOT NULL AND v_owner IS DISTINCT FROM NEW.sender_id THEN
    PERFORM public.enqueue_notification(
      v_owner, 'client', 'staff_reply', 'New message from AlphaTek',
      COALESCE(NEW.sender_name, 'AlphaTek') || ': ' || v_preview,
      'messages',
      jsonb_build_object('booking_id', NEW.booking_id, 'cta_label', 'Open inbox', 'link', '/?page=inbox')
    );
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.mark_booking_messages_read(p_booking_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count integer;
BEGIN
  IF auth.uid() IS NULL OR NOT public.can_read_booking_messages(p_booking_id) THEN
    RETURN 0;
  END IF;
  INSERT INTO public.message_reads (message_id, user_id)
  SELECT m.id, auth.uid()
  FROM public.messages m
  WHERE m.booking_id = p_booking_id AND m.sender_id IS DISTINCT FROM auth.uid()
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

CREATE OR REPLACE FUNCTION public.can_read_booking_messages(p_booking_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.bookings b
    WHERE b.id = p_booking_id AND (
      b.user_id = auth.uid()
      OR public.is_admin()
      OR public.has_capability('div.view', b.service_id)
      OR public.has_capability('div.message_clients', b.service_id)
      OR EXISTS (
        SELECT 1 FROM public.field_assignments fa
        JOIN public.employees e ON e.id = fa.employee_id
        WHERE fa.booking_id = b.id AND e.user_id = auth.uid()
      )
    )
  );
$$;

CREATE OR REPLACE FUNCTION public.my_unread_message_count()
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT count(*)::integer
  FROM public.messages m
  JOIN public.bookings b ON b.id = m.booking_id
  WHERE m.sender_id IS DISTINCT FROM auth.uid()
    AND public.can_read_booking_messages(b.id)
    AND NOT EXISTS (
      SELECT 1 FROM public.message_reads r
      WHERE r.message_id = m.id AND r.user_id = auth.uid()
    );
$$;

CREATE OR REPLACE FUNCTION public.open_support_ticket_from_booking(p_booking_id uuid, p_subject text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner uuid;
  v_service uuid;
  v_ticket uuid;
  v_subject text;
  v_name text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Sign in to open a ticket';
  END IF;
  SELECT user_id, service_id INTO v_owner, v_service FROM public.bookings WHERE id = p_booking_id;
  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'Booking not found';
  END IF;
  IF NOT (
    public.is_admin()
    OR public.has_capability('div.message_clients', v_service)
    OR EXISTS (
      SELECT 1 FROM public.field_assignments fa
      JOIN public.employees e ON e.id = fa.employee_id
      WHERE fa.booking_id = p_booking_id AND e.user_id = auth.uid()
    )
  ) THEN
    RAISE EXCEPTION 'You cannot open a ticket for this booking';
  END IF;
  v_subject := left(btrim(COALESCE(NULLIF(p_subject, ''), 'Booking conversation')), 140);
  IF char_length(v_subject) < 3 THEN
    v_subject := 'Booking conversation';
  END IF;
  SELECT COALESCE(full_name, 'AlphaTek') INTO v_name FROM public.profiles WHERE id = auth.uid();
  INSERT INTO public.support_tickets (user_id, booking_id, category, subject, status)
  VALUES (v_owner, p_booking_id, 'booking', v_subject, 'open')
  RETURNING id INTO v_ticket;
  INSERT INTO public.support_messages (ticket_id, sender_id, sender_name, is_staff, body)
  VALUES (
    v_ticket, auth.uid(), COALESCE(v_name, 'AlphaTek'), true,
    'Opened from the booking conversation. The client can reply here.'
  );
  PERFORM public.enqueue_notification(
    v_owner, 'client', 'support_reply', 'Support ticket opened',
    v_subject, 'support',
    jsonb_build_object('ticket_id', v_ticket, 'booking_id', p_booking_id, 'cta_label', 'Read ticket', 'link', '/?page=support')
  );
  RETURN v_ticket;
END;
$$;

REVOKE ALL ON FUNCTION public.can_read_booking_messages(uuid), public.mark_booking_messages_read(uuid),
  public.my_unread_message_count(), public.open_support_ticket_from_booking(uuid, text)
FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mark_booking_messages_read(uuid), public.my_unread_message_count(),
  public.open_support_ticket_from_booking(uuid, text)
TO authenticated;
