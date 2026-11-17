-- Admin-managed email + SMS providers. Secrets stay server-side; clients only see flags and hints.

ALTER TABLE public.app_settings
  ADD COLUMN IF NOT EXISTS email_provider text NOT NULL DEFAULT 'resend',
  ADD COLUMN IF NOT EXISTS sms_provider text NOT NULL DEFAULT 'twilio',
  ADD COLUMN IF NOT EXISTS email_from_address text NOT NULL DEFAULT 'noreply@alphateknexus.com',
  ADD COLUMN IF NOT EXISTS email_from_name text NOT NULL DEFAULT 'AlphaTek Nexus',
  ADD COLUMN IF NOT EXISTS sms_sender_id text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS email_configured boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS sms_configured boolean NOT NULL DEFAULT false;

ALTER TABLE public.app_settings
  DROP CONSTRAINT IF EXISTS app_settings_email_provider_chk,
  DROP CONSTRAINT IF EXISTS app_settings_sms_provider_chk,
  DROP CONSTRAINT IF EXISTS app_settings_email_from_address_len,
  DROP CONSTRAINT IF EXISTS app_settings_email_from_name_len,
  DROP CONSTRAINT IF EXISTS app_settings_sms_sender_id_len;

ALTER TABLE public.app_settings
  ADD CONSTRAINT app_settings_email_provider_chk
    CHECK (email_provider IN ('resend', 'ses', 'sendgrid')),
  ADD CONSTRAINT app_settings_sms_provider_chk
    CHECK (sms_provider IN ('twilio', 'africas_talking', 'termii')),
  ADD CONSTRAINT app_settings_email_from_address_len CHECK (char_length(email_from_address) BETWEEN 3 AND 120),
  ADD CONSTRAINT app_settings_email_from_name_len CHECK (char_length(email_from_name) BETWEEN 1 AND 80),
  ADD CONSTRAINT app_settings_sms_sender_id_len CHECK (char_length(sms_sender_id) <= 20);

CREATE TABLE IF NOT EXISTS public.messaging_secrets (
  id int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  email_api_key_cipher text,
  email_api_key_hint text,
  email_extra_cipher text,
  sms_api_key_cipher text,
  sms_api_key_hint text,
  sms_extra_cipher text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL
);

INSERT INTO public.messaging_secrets (id)
VALUES (1)
ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.messaging_secrets ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "no_direct_access_messaging_secrets" ON public.messaging_secrets;
CREATE POLICY "no_direct_access_messaging_secrets"
  ON public.messaging_secrets
  FOR ALL TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON public.messaging_secrets FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.messaging_secrets TO service_role;

-- 3 codes per number per rolling day (in addition to the short burst window).
CREATE OR REPLACE FUNCTION public.insert_phone_verification_code(
  target_phone text,
  target_user uuid,
  target_hash text,
  target_purpose text DEFAULT 'signup'
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF target_phone IS NULL OR target_phone !~ '^\+[1-9][0-9]{7,14}$' THEN
    RAISE EXCEPTION 'Enter a valid phone number.';
  END IF;

  IF target_hash IS NULL OR char_length(target_hash) < 32 THEN
    RAISE EXCEPTION 'Invalid verification request.';
  END IF;

  IF target_purpose NOT IN ('signup', 'change_phone') THEN
    RAISE EXCEPTION 'Invalid verification purpose.';
  END IF;

  IF (
    SELECT count(*) FROM public.phone_verification_codes
    WHERE phone_e164 = target_phone
      AND created_at > now() - interval '24 hours'
  ) >= 3 THEN
    RAISE EXCEPTION 'This number already received 3 verification codes in the last 24 hours. Try again tomorrow.';
  END IF;

  IF (
    SELECT count(*) FROM public.phone_verification_codes
    WHERE phone_e164 = target_phone
      AND created_at > now() - interval '10 minutes'
  ) >= 3 THEN
    RAISE EXCEPTION 'Too many verification codes requested. Please wait a few minutes and try again.';
  END IF;

  IF (
    SELECT count(*) FROM public.phone_verification_codes
    WHERE user_id = target_user
      AND created_at > now() - interval '10 minutes'
  ) >= 3 THEN
    RAISE EXCEPTION 'Too many verification codes requested. Please wait a few minutes and try again.';
  END IF;

  INSERT INTO public.phone_verification_codes (phone_e164, user_id, code_hash, purpose)
  VALUES (target_phone, target_user, target_hash, target_purpose);
END;
$$;

REVOKE ALL ON FUNCTION public.insert_phone_verification_code(text, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.insert_phone_verification_code(text, uuid, text, text) TO service_role;
