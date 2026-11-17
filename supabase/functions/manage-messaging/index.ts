import { createClient } from "jsr:@supabase/supabase-js@2";
import { corsHeaders, jsonResponse, optionsResponse } from "../_shared/cors.ts";
import { canEncryptSecrets, encryptSecret, hintForSecret } from "../_shared/secretBox.ts";
import { invalidateEmailRuntime, loadEmailRuntime, sendAppEmail } from "../_shared/emailDispatch.ts";
import { invalidateSmsRuntime, loadSmsRuntime, sendAppSms } from "../_shared/smsDispatch.ts";
import { generateOtpCode, otpSmsBody } from "../_shared/otp.ts";

const EMAIL_PROVIDERS = new Set(["resend", "ses", "sendgrid"]);
const SMS_PROVIDERS = new Set(["twilio", "africas_talking", "termii"]);

function json(body: unknown, status = 200) {
  return jsonResponse(body, status);
}

function cleanExtra(extra: unknown): Record<string, string> {
  if (!extra || typeof extra !== "object" || Array.isArray(extra)) return {};
  const extraClean: Record<string, string> = {};
  for (const [k, v] of Object.entries(extra as Record<string, unknown>)) {
    if (typeof v === "string" && v.trim()) extraClean[k] = v.trim();
  }
  return extraClean;
}

async function rateLimitTests(admin: ReturnType<typeof createClient>, userId: string, channel: "email" | "sms") {
  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const { count } = await admin
    .from("messaging_delivery_log")
    .select("id", { count: "exact", head: true })
    .eq("created_by", userId)
    .eq("channel", channel)
    .eq("purpose", "test_otp")
    .gte("created_at", since);
  return (count || 0) >= 5;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return optionsResponse();

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const authHeader = req.headers.get("Authorization") || "";
    if (!authHeader.startsWith("Bearer ")) return json({ error: "Unauthorized" }, 401);

    const userClient = createClient(supabaseUrl, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: { user } } = await userClient.auth.getUser();
    if (!user) return json({ error: "Unauthorized" }, 401);

    const { data: caller } = await userClient.from("profiles").select("role").eq("id", user.id).maybeSingle();
    if (caller?.role !== "admin") return json({ error: "Only admins can manage messaging." }, 403);

    const admin = createClient(supabaseUrl, serviceRoleKey);
    let payload: Record<string, unknown> = {};
    try {
      payload = await req.json();
    } catch {
      payload = {};
    }
    const action = typeof payload.action === "string" ? payload.action : "get";

    if (action === "get") return json(await buildStatus(admin));

    if (action === "save" || action === "save_flags" || action === "save_email_secret" || action === "save_sms_secret") {
      const saved = await saveMessaging(admin, user.id, payload, action);
      if ("error" in saved) return json({ error: saved.error }, saved.status);
      return json(saved);
    }

    if (action === "clear_email" || action === "clear_sms") {
      const cleared = await clearSecret(admin, action === "clear_email" ? "email" : "sms");
      if ("error" in cleared) return json({ error: cleared.error }, cleared.status);
      return json(cleared);
    }

    if (action === "test_email") {
      if (await rateLimitTests(admin, user.id, "email")) {
        return json({ error: "You already sent 5 test emails in the last hour." }, 429);
      }
      const to = (typeof payload.to === "string" && payload.to.trim()) || user.email;
      if (!to) return json({ error: "No email on this admin account." }, 400);
      const code = generateOtpCode();
      const sent = await sendAppEmail({
        to,
        subject: "Your verification code - AlphaTek Nexus",
        html: testEmailHtml(code),
        text: `AlphaTek Nexus - Email Verification\n\nYour verification code is: ${code}\n\nThis is a delivery test from Admin → Settings → Messaging. This code cannot sign anyone in. It expires in 10 minutes.`,
        purpose: "test_otp",
        actorId: user.id,
      }, admin);
      if (!sent.ok) return json({ error: sent.error || "Test email failed." }, 502);
      return json({ success: true, sent_to: to, ...(await buildStatus(admin)) });
    }

    if (action === "test_sms") {
      if (await rateLimitTests(admin, user.id, "sms")) {
        return json({ error: "You already sent 5 test SMS messages in the last hour." }, 429);
      }
      const to = typeof payload.to === "string" ? payload.to.trim() : "";
      if (!/^\+[1-9][0-9]{7,14}$/.test(to)) {
        return json({ error: "Enter a test number in E.164 format, for example +23276123456." }, 400);
      }
      const code = generateOtpCode();
      const sent = await sendAppSms(to, otpSmsBody(code), admin, "test_otp", user.id);
      if (!sent.ok) return json({ error: sent.error || "Test SMS failed." }, 502);
      return json({ success: true, sent_to: to, ...(await buildStatus(admin)) });
    }

    return json({ error: "Unknown action" }, 400);
  } catch (err) {
    console.error("manage-messaging error:", err);
    return json({ error: "Could not update messaging settings" }, 500);
  }
});

async function saveMessaging(
  admin: ReturnType<typeof createClient>,
  userId: string,
  payload: Record<string, unknown>,
  action: string,
): Promise<Record<string, unknown> | { error: string; status: number }> {
  const patch: Record<string, unknown> = {};
  const wantEmailFlag = typeof payload.require_email_verification === "boolean" ? payload.require_email_verification : null;
  const wantSmsFlag = typeof payload.require_phone_verification === "boolean" ? payload.require_phone_verification : null;
  if (typeof payload.email_provider === "string" && EMAIL_PROVIDERS.has(payload.email_provider)) patch.email_provider = payload.email_provider;
  if (typeof payload.sms_provider === "string" && SMS_PROVIDERS.has(payload.sms_provider)) patch.sms_provider = payload.sms_provider;
  if (typeof payload.email_from_address === "string") {
    const addr = payload.email_from_address.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr)) return { error: "Enter a valid from-email address.", status: 400 };
    patch.email_from_address = addr.slice(0, 120);
  }
  if (typeof payload.email_from_name === "string") {
    const name = payload.email_from_name.replace(/[<>]/g, "").trim().slice(0, 80);
    if (!name) return { error: "From name is required.", status: 400 };
    patch.email_from_name = name;
  }
  if (typeof payload.sms_sender_id === "string") patch.sms_sender_id = payload.sms_sender_id.trim().slice(0, 20);

  const emailKey = typeof payload.email_api_key === "string" ? payload.email_api_key.trim()
    : (action === "save_email_secret" && typeof payload.api_key === "string" ? payload.api_key.trim() : "");
  const smsKey = typeof payload.sms_api_key === "string" ? payload.sms_api_key.trim()
    : (action === "save_sms_secret" && typeof payload.api_key === "string" ? payload.api_key.trim() : "");

  if (emailKey || smsKey) {
    if (!canEncryptSecrets()) {
      return { error: "Set MESSAGING_SECRETS_KEY or PHONE_OTP_PEPPER in Edge Function secrets before saving API keys.", status: 500 };
    }
  }

  if (emailKey) {
    const provider = (typeof payload.email_provider === "string" && EMAIL_PROVIDERS.has(payload.email_provider)
      ? payload.email_provider
      : (typeof payload.provider === "string" ? payload.provider : "")) as string;
    if (!EMAIL_PROVIDERS.has(provider)) return { error: "Choose Resend, Amazon SES, or SendGrid.", status: 400 };
    const extra = cleanExtra(payload.email_extra || payload.extra);
    if (provider === "ses" && !extra.accessKeyId) {
      return { error: "Amazon SES needs an Access Key ID and region.", status: 400 };
    }
    const { error } = await admin.from("messaging_secrets").upsert({
      id: 1,
      email_api_key_cipher: await encryptSecret(emailKey),
      email_api_key_hint: hintForSecret(emailKey),
      email_extra_cipher: Object.keys(extra).length ? await encryptSecret(JSON.stringify(extra)) : null,
      email_secret_provider: provider,
      updated_at: new Date().toISOString(),
      updated_by: userId,
    });
    if (error) return { error: error.message, status: 400 };
    patch.email_provider = provider;
  }

  if (smsKey) {
    const provider = (typeof payload.sms_provider === "string" && SMS_PROVIDERS.has(payload.sms_provider)
      ? payload.sms_provider
      : (typeof payload.provider === "string" ? payload.provider : "")) as string;
    if (!SMS_PROVIDERS.has(provider)) return { error: "Choose Twilio, Africa's Talking, or Termii.", status: 400 };
    const extra = cleanExtra(payload.sms_extra || payload.extra);
    if (provider === "twilio" && !extra.accountSid) {
      return { error: "Twilio needs an Account SID.", status: 400 };
    }
    if (provider === "africas_talking" && !extra.username) {
      return { error: "Africa's Talking needs a username.", status: 400 };
    }
    const { error } = await admin.from("messaging_secrets").upsert({
      id: 1,
      sms_api_key_cipher: await encryptSecret(smsKey),
      sms_api_key_hint: hintForSecret(smsKey),
      sms_extra_cipher: Object.keys(extra).length ? await encryptSecret(JSON.stringify(extra)) : null,
      sms_secret_provider: provider,
      updated_at: new Date().toISOString(),
      updated_by: userId,
    });
    if (error) return { error: error.message, status: 400 };
    patch.sms_provider = provider;
    if (typeof payload.sms_sender_id === "string") patch.sms_sender_id = payload.sms_sender_id.trim().slice(0, 20);
  }

  invalidateEmailRuntime();
  invalidateSmsRuntime();

  if (Object.keys(patch).length > 0) {
    patch.updated_at = new Date().toISOString();
    const { error } = await admin.from("app_settings").update(patch).eq("id", 1);
    if (error) return { error: error.message, status: 400 };
    invalidateEmailRuntime();
    invalidateSmsRuntime();
  }

  const [emailRt, smsRt] = await Promise.all([
    loadEmailRuntime(admin, { bypassCache: true }),
    loadSmsRuntime(admin, { bypassCache: true }),
  ]);
  await admin.from("app_settings").update({
    email_configured: emailRt.configured,
    sms_configured: smsRt.configured,
    updated_at: new Date().toISOString(),
  }).eq("id", 1);

  const { data: flags } = await admin
    .from("app_settings")
    .select("require_email_verification, require_phone_verification")
    .eq("id", 1)
    .maybeSingle();

  const requireEmail = wantEmailFlag === null ? flags?.require_email_verification !== false : wantEmailFlag;
  const requireSms = wantSmsFlag === null ? flags?.require_phone_verification !== false : wantSmsFlag;

  if (requireEmail && !emailRt.configured) {
    return { error: "Turn on email verification only after an email provider is configured.", status: 400 };
  }
  if (requireSms && !smsRt.configured) {
    return { error: "Turn on SMS OTP only after an SMS provider is configured.", status: 400 };
  }

  if (wantEmailFlag !== null || wantSmsFlag !== null) {
    const flagPatch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (wantEmailFlag !== null) flagPatch.require_email_verification = wantEmailFlag;
    if (wantSmsFlag !== null) flagPatch.require_phone_verification = wantSmsFlag;
    const { error } = await admin.from("app_settings").update(flagPatch).eq("id", 1);
    if (error) return { error: error.message, status: 400 };
  }

  return await buildStatus(admin);
}

async function clearSecret(
  admin: ReturnType<typeof createClient>,
  channel: "email" | "sms",
): Promise<Record<string, unknown> | { error: string; status: number }> {
  const { data: flags } = await admin
    .from("app_settings")
    .select("require_email_verification, require_phone_verification")
    .eq("id", 1)
    .maybeSingle();

  if (channel === "email") {
    const current = await loadEmailRuntime(admin, { bypassCache: true });
    const envCovers = current.provider === "resend" && Boolean(Deno.env.get("RESEND_API_KEY")?.trim());
    if (flags?.require_email_verification !== false && current.source === "dashboard" && !envCovers) {
      return { error: "Turn off email verification before clearing the email key.", status: 400 };
    }
    const { error } = await admin.from("messaging_secrets").update({
      email_api_key_cipher: null,
      email_api_key_hint: null,
      email_extra_cipher: null,
      email_secret_provider: null,
      updated_at: new Date().toISOString(),
    }).eq("id", 1);
    if (error) return { error: error.message, status: 400 };
    invalidateEmailRuntime();
    const emailRt = await loadEmailRuntime(admin, { bypassCache: true });
    await admin.from("app_settings").update({ email_configured: emailRt.configured, updated_at: new Date().toISOString() }).eq("id", 1);
  } else {
    const current = await loadSmsRuntime(admin, { bypassCache: true });
    const envCovers = current.provider === "twilio" &&
      Boolean(Deno.env.get("TWILIO_ACCOUNT_SID")?.trim()) &&
      Boolean(Deno.env.get("TWILIO_AUTH_TOKEN")?.trim());
    if (flags?.require_phone_verification !== false && current.source === "dashboard" && !envCovers) {
      return { error: "Turn off SMS OTP before clearing SMS credentials.", status: 400 };
    }
    const { error } = await admin.from("messaging_secrets").update({
      sms_api_key_cipher: null,
      sms_api_key_hint: null,
      sms_extra_cipher: null,
      sms_secret_provider: null,
      updated_at: new Date().toISOString(),
    }).eq("id", 1);
    if (error) return { error: error.message, status: 400 };
    invalidateSmsRuntime();
    const smsRt = await loadSmsRuntime(admin, { bypassCache: true });
    await admin.from("app_settings").update({ sms_configured: smsRt.configured, updated_at: new Date().toISOString() }).eq("id", 1);
  }
  invalidateEmailRuntime();
  invalidateSmsRuntime();
  return await buildStatus(admin);
}

function testEmailHtml(code: string): string {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:0;background-color:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background-color:#f1f5f9;padding:24px 0;">
<tr><td align="center">
<table width="480" cellpadding="0" cellspacing="0" style="background-color:#fff;border-radius:16px;overflow:hidden;">
<tr><td style="background:#0f172a;padding:32px 40px;text-align:center;">
<h1 style="margin:0;color:#fff;font-size:22px;">AlphaTek Nexus</h1>
<p style="margin:6px 0 0;color:#94a3b8;font-size:13px;">Email verification test</p>
</td></tr>
<tr><td style="padding:32px 40px;text-align:center;">
<p style="margin:0 0 16px;color:#64748b;font-size:14px;">This is a delivery test from Admin → Settings → Messaging. The code below is not for login.</p>
<div style="display:inline-block;padding:20px 40px;background-color:#f8fafc;border-radius:12px;border:1px solid #e2e8f0;">
<span style="font-size:36px;font-weight:700;letter-spacing:12px;color:#0f172a;">${code}</span>
</div>
<p style="margin:16px 0 0;color:#94a3b8;font-size:12px;">This code expires in 10 minutes and cannot sign anyone in.</p>
</td></tr>
</table>
</td></tr>
</table>
</body></html>`;
}

async function buildStatus(admin: ReturnType<typeof createClient>) {
  const [{ data: settings }, { data: secrets }, emailRt, smsRt, { data: lastEmail }, { data: lastSms }] = await Promise.all([
    admin.from("app_settings").select(
      "require_email_verification, require_phone_verification, email_provider, sms_provider, email_from_address, email_from_name, sms_sender_id, email_configured, sms_configured",
    ).eq("id", 1).maybeSingle(),
    admin.from("messaging_secrets").select("email_api_key_hint, sms_api_key_hint, email_secret_provider, sms_secret_provider").eq("id", 1).maybeSingle(),
    loadEmailRuntime(admin),
    loadSmsRuntime(admin),
    admin.from("messaging_delivery_log").select("ok, error, created_at, to_hint").eq("channel", "email").order("created_at", { ascending: false }).limit(1).maybeSingle(),
    admin.from("messaging_delivery_log").select("ok, error, created_at, to_hint").eq("channel", "sms").order("created_at", { ascending: false }).limit(1).maybeSingle(),
  ]);

  return {
    require_email_verification: settings?.require_email_verification !== false,
    require_phone_verification: settings?.require_phone_verification !== false,
    email_provider: settings?.email_provider || "resend",
    sms_provider: settings?.sms_provider || "twilio",
    email_from_address: settings?.email_from_address || "noreply@alphateknexus.com",
    email_from_name: settings?.email_from_name || "AlphaTek Nexus",
    sms_sender_id: settings?.sms_sender_id || "",
    email_configured: emailRt.configured,
    sms_configured: smsRt.configured,
    email_source: emailRt.source,
    sms_source: smsRt.source,
    email_key_hint: secrets?.email_api_key_hint || (emailRt.source === "env" ? "env" : null),
    sms_key_hint: secrets?.sms_api_key_hint || (smsRt.source === "env" ? "env" : null),
    email_secret_provider: secrets?.email_secret_provider || null,
    sms_secret_provider: secrets?.sms_secret_provider || null,
    last_email: lastEmail || null,
    last_sms: lastSms || null,
  };
}
