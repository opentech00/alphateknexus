import { createClient, type SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { decryptSecret } from "./secretBox.ts";
import { logMessagingDelivery, maskPhone, sanitizeProviderError } from "./messagingLog.ts";

const CACHE_TTL_MS = 45_000;
let smsCache: { at: number; rt: SmsRuntime } | null = null;

export function invalidateSmsRuntime(): void {
  smsCache = null;
}

export type SmsProvider = "twilio" | "africas_talking" | "termii";

interface SmsRuntime {
  provider: SmsProvider;
  apiKey: string;
  senderId: string;
  extra: Record<string, string>;
  configured: boolean;
  source: "dashboard" | "env" | "none";
}

function serviceClient(): SupabaseClient {
  return createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
}

export async function loadSmsRuntime(supabase?: SupabaseClient, opts?: { bypassCache?: boolean }): Promise<SmsRuntime> {
  if (!opts?.bypassCache && smsCache && Date.now() - smsCache.at < CACHE_TTL_MS) {
    return smsCache.rt;
  }
  const db = supabase || serviceClient();
  const [{ data: settings }, { data: secrets }] = await Promise.all([
    db.from("app_settings").select("sms_provider, sms_sender_id, sms_configured").eq("id", 1).maybeSingle(),
    db.from("messaging_secrets").select("sms_api_key_cipher, sms_extra_cipher, sms_secret_provider").eq("id", 1).maybeSingle(),
  ]);

  const provider = (settings?.sms_provider as SmsProvider) || "twilio";
  const senderId = (settings?.sms_sender_id || "").trim();
  const secretProvider = (secrets?.sms_secret_provider as SmsProvider | null) || null;
  let extra: Record<string, string> = {};
  const keyUsable = !secretProvider || secretProvider === provider;
  if (keyUsable && secrets?.sms_extra_cipher) {
    try {
      extra = JSON.parse((await decryptSecret(secrets.sms_extra_cipher)) || "{}");
    } catch {
      extra = {};
    }
  }

  let dashboardKey: string | null = null;
  if (keyUsable) {
    try {
      dashboardKey = secrets?.sms_api_key_cipher ? await decryptSecret(secrets.sms_api_key_cipher) : null;
    } catch {
      dashboardKey = null;
    }
  }
  let rt: SmsRuntime;
  if (dashboardKey) {
    rt = { provider, apiKey: dashboardKey, senderId, extra, configured: true, source: "dashboard" };
  } else {
    const twilioSid = Deno.env.get("TWILIO_ACCOUNT_SID")?.trim();
    const twilioToken = Deno.env.get("TWILIO_AUTH_TOKEN")?.trim();
    const twilioFrom = Deno.env.get("TWILIO_FROM_NUMBER")?.trim();
    if (twilioSid && twilioToken && provider === "twilio") {
      rt = {
        provider: "twilio",
        apiKey: twilioToken,
        senderId: twilioFrom || senderId,
        extra: { accountSid: twilioSid },
        configured: true,
        source: "env",
      };
    } else {
      rt = { provider, apiKey: "", senderId, extra, configured: false, source: "none" };
    }
  }
  smsCache = { at: Date.now(), rt };
  return rt;
}

async function sendTwilio(rt: SmsRuntime, to: string, body: string): Promise<{ ok: boolean; error?: string }> {
  const sid = rt.extra.accountSid || rt.extra.account_sid || "";
  const from = rt.senderId || rt.extra.fromNumber || rt.extra.from || "";
  if (!sid || !from) return { ok: false, error: "Twilio needs an Account SID and a From number." };
  const auth = btoa(`${sid}:${rt.apiKey}`);
  const params = new URLSearchParams({ To: to, From: from, Body: body });
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: params.toString(),
  });
  if (!res.ok) return { ok: false, error: await res.text() };
  return { ok: true };
}

async function sendAfricasTalking(rt: SmsRuntime, to: string, body: string): Promise<{ ok: boolean; error?: string }> {
  const username = rt.extra.username || "";
  if (!username) return { ok: false, error: "Africa's Talking needs a username." };
  const form = new URLSearchParams({
    username,
    to,
    message: body,
  });
  if (rt.senderId) form.set("from", rt.senderId);
  const res = await fetch("https://api.africastalking.com/version1/messaging", {
    method: "POST",
    headers: {
      apiKey: rt.apiKey,
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: form.toString(),
  });
  if (!res.ok) return { ok: false, error: await res.text() };
  return { ok: true };
}

async function sendTermii(rt: SmsRuntime, to: string, body: string): Promise<{ ok: boolean; error?: string }> {
  const from = rt.senderId || rt.extra.senderId || "ALPHATEK";
  const res = await fetch("https://api.ng.termii.com/api/sms/send", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      api_key: rt.apiKey,
      to: to.replace(/\D/g, ""),
      from,
      sms: body,
      type: "plain",
      channel: rt.extra.channel || "generic",
    }),
  });
  if (!res.ok) return { ok: false, error: await res.text() };
  return { ok: true };
}

export async function sendAppSms(
  toE164: string,
  body: string,
  supabase?: SupabaseClient,
  purpose = "send",
  actorId?: string,
): Promise<{ ok: boolean; error?: string }> {
  const rt = await loadSmsRuntime(supabase);
  if (!rt.configured) {
    return { ok: false, error: "SMS is not configured. Add a provider in Admin → Settings → Messaging." };
  }
  let result: { ok: boolean; error?: string };
  try {
    if (rt.provider === "africas_talking") result = await sendAfricasTalking(rt, toE164, body);
    else if (rt.provider === "termii") result = await sendTermii(rt, toE164, body);
    else result = await sendTwilio(rt, toE164, body);
  } catch (err) {
    result = { ok: false, error: (err as Error).message };
  }
  if (!result.ok) result = { ok: false, error: sanitizeProviderError(result.error, rt.provider) };
  await logMessagingDelivery({
    channel: "sms",
    purpose,
    provider: rt.provider,
    toHint: maskPhone(toE164),
    ok: result.ok,
    error: result.error,
    createdBy: actorId || null,
  }, supabase);
  return result;
}
