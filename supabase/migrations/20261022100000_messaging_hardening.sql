-- Bind encrypted keys to a provider, and keep a server-only delivery log.

ALTER TABLE public.messaging_secrets
  ADD COLUMN IF NOT EXISTS email_secret_provider text,
  ADD COLUMN IF NOT EXISTS sms_secret_provider text;

ALTER TABLE public.messaging_secrets
  DROP CONSTRAINT IF EXISTS messaging_secrets_email_secret_provider_chk,
  DROP CONSTRAINT IF EXISTS messaging_secrets_sms_secret_provider_chk;

ALTER TABLE public.messaging_secrets
  ADD CONSTRAINT messaging_secrets_email_secret_provider_chk
    CHECK (email_secret_provider IS NULL OR email_secret_provider IN ('resend', 'ses', 'sendgrid')),
  ADD CONSTRAINT messaging_secrets_sms_secret_provider_chk
    CHECK (sms_secret_provider IS NULL OR sms_secret_provider IN ('twilio', 'africas_talking', 'termii'));

UPDATE public.messaging_secrets s
SET email_secret_provider = a.email_provider
FROM public.app_settings a
WHERE s.id = 1 AND a.id = 1
  AND s.email_api_key_cipher IS NOT NULL
  AND s.email_secret_provider IS NULL;

UPDATE public.messaging_secrets s
SET sms_secret_provider = a.sms_provider
FROM public.app_settings a
WHERE s.id = 1 AND a.id = 1
  AND s.sms_api_key_cipher IS NOT NULL
  AND s.sms_secret_provider IS NULL;

CREATE TABLE IF NOT EXISTS public.messaging_delivery_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  channel text NOT NULL CHECK (channel IN ('email', 'sms')),
  purpose text NOT NULL DEFAULT 'send',
  provider text,
  to_hint text,
  ok boolean NOT NULL,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS messaging_delivery_log_channel_created_idx
  ON public.messaging_delivery_log (channel, created_at DESC);

ALTER TABLE public.messaging_delivery_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "no_direct_access_messaging_delivery_log" ON public.messaging_delivery_log;
CREATE POLICY "no_direct_access_messaging_delivery_log"
  ON public.messaging_delivery_log
  FOR ALL TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON public.messaging_delivery_log FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.messaging_delivery_log TO service_role;
