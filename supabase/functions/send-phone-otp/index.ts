import { createClient } from "jsr:@supabase/supabase-js@2";
import { corsHeaders } from "../_shared/cors.ts";
import { generateOtpCode, hashPhoneOtp, otpSmsBody, requireOtpPepper } from "../_shared/otp.ts";
import { loadSmsRuntime, sendAppSms } from "../_shared/smsDispatch.ts";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const authHeader = req.headers.get("Authorization") ?? "";
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (!token) return json({ error: "Unauthorized" }, 401);

    const { data: authData } = await supabase.auth.getUser(token);
    if (!authData?.user) return json({ error: "Unauthorized" }, 401);

    const { data: settings } = await supabase
      .from("app_settings")
      .select("require_phone_verification")
      .eq("id", 1)
      .maybeSingle();
    if (settings?.require_phone_verification === false) {
      return json({ error: "SMS OTP is turned off in Admin Settings." }, 400);
    }

    const { data: profile } = await supabase
      .from("profiles")
      .select("phone_e164, phone_verified_at, full_name")
      .eq("id", authData.user.id)
      .maybeSingle();

    if (!profile?.phone_e164) {
      return json({ error: "No phone number on this account. Add a number first." }, 400);
    }
    if (profile.phone_verified_at) {
      return json({ error: "This phone number is already verified." }, 400);
    }

    const smsRt = await loadSmsRuntime(supabase);
    if (!smsRt.configured) {
      return json({ error: "SMS OTP is not configured. Add an SMS provider in Admin → Settings → Messaging." }, 503);
    }

    const pepper = requireOtpPepper();
    if (!pepper) {
      console.error("send-phone-otp: PHONE_OTP_PEPPER is not configured");
      return json({ error: "Phone verification is not configured. Set PHONE_OTP_PEPPER in Edge Function secrets." }, 500);
    }

    const code = generateOtpCode();
    const codeHash = await hashPhoneOtp(code, profile.phone_e164, pepper);

    const { error: genError } = await supabase.rpc("insert_phone_verification_code", {
      target_phone: profile.phone_e164,
      target_user: authData.user.id,
      target_hash: codeHash,
      target_purpose: "signup",
    });

    if (genError) {
      const isRateLimit = genError.message.toLowerCase().includes("too many");
      return json({ error: genError.message }, isRateLimit ? 429 : 500);
    }

    const sent = await sendAppSms(profile.phone_e164, otpSmsBody(code), supabase, "signup_otp");
    if (!sent.ok) return json({ error: sent.error || "Could not send SMS code." }, 502);

    return json({ success: true, phone: profile.phone_e164 });
  } catch (err) {
    console.error("send-phone-otp error:", err);
    return json({ error: "Could not send verification code" }, 500);
  }
});
