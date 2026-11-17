-- Phone verification uses in-app OTP (emailed), not WhatsApp.

ALTER TABLE public.app_settings
  ALTER COLUMN require_phone_verification SET DEFAULT true;

UPDATE public.app_settings
SET require_phone_verification = true
WHERE id = 1
  AND require_phone_verification IS DISTINCT FROM true;

ALTER TABLE public.profiles
  ALTER COLUMN phone_verification_required SET DEFAULT true;

CREATE OR REPLACE FUNCTION public.guard_profile_role()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL OR public.is_admin() THEN
    RETURN NEW;
  END IF;

  IF OLD.role IS DISTINCT FROM NEW.role THEN
    RAISE EXCEPTION 'Permission denied: only admins can change user roles'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF OLD.is_suspended IS DISTINCT FROM NEW.is_suspended THEN
    RAISE EXCEPTION 'Permission denied: only admins can change suspension state'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF OLD.is_verified IS DISTINCT FROM NEW.is_verified THEN
    RAISE EXCEPTION 'Permission denied: only admins can change verification state'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF OLD.phone_verified_at IS DISTINCT FROM NEW.phone_verified_at THEN
    RAISE EXCEPTION 'Permission denied: phone verification cannot be changed directly'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF OLD.phone_verification_required IS DISTINCT FROM NEW.phone_verification_required THEN
    RAISE EXCEPTION 'Permission denied: phone verification requirement cannot be changed directly'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF OLD.phone IS DISTINCT FROM NEW.phone
     OR OLD.phone_e164 IS DISTINCT FROM NEW.phone_e164 THEN
    RAISE EXCEPTION 'Permission denied: change your phone number with in-app OTP verification'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$;
