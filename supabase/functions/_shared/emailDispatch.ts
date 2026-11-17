import { createClient, type SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { decryptSecret } from "./secretBox.ts";
import { logMessagingDelivery, maskEmail, sanitizeProviderError } from "./messagingLog.ts";

const CACHE_TTL_MS = 45_000;
let emailCache: { at: number; rt: EmailRuntime } | null = null;

export function invalidateEmailRuntime(): void {
  emailCache = null;
}

export type EmailProvider = "resend" | "ses" | "sendgrid";

export interface EmailPayload {
  to: string;
  subject: string;
  html: string;
  text?: string;
  marketing?: boolean;
  purpose?: string;
  actorId?: string;
}

interface EmailRuntime {
  provider: EmailProvider;
  apiKey: string;
  fromAddress: string;
  fromName: string;
  extra: Record<string, string>;
  configured: boolean;
  source: "dashboard" | "env" | "none";
}

function serviceClient(): SupabaseClient {
  return createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
}

function fromHeader(name: string, address: string): string {
  const safeName = name.replace(/[<>]/g, "").trim() || "AlphaTek Nexus";
  return `${safeName} <${address}>`;
}

export async function loadEmailRuntime(supabase?: SupabaseClient, opts?: { bypassCache?: boolean }): Promise<EmailRuntime> {
  if (!opts?.bypassCache && emailCache && Date.now() - emailCache.at < CACHE_TTL_MS) {
    return emailCache.rt;
  }
  const db = supabase || serviceClient();
  const [{ data: settings }, { data: secrets }] = await Promise.all([
    db.from("app_settings").select("email_provider, email_from_address, email_from_name, email_configured").eq("id", 1).maybeSingle(),
    db.from("messaging_secrets").select("email_api_key_cipher, email_extra_cipher, email_secret_provider").eq("id", 1).maybeSingle(),
  ]);

  const provider = (settings?.email_provider as EmailProvider) || "resend";
  const fromAddress = (settings?.email_from_address || "noreply@alphateknexus.com").trim();
  const fromName = (settings?.email_from_name || "AlphaTek Nexus").trim();
  const secretProvider = (secrets?.email_secret_provider as EmailProvider | null) || null;
  let extra: Record<string, string> = {};
  const keyUsable = !secretProvider || secretProvider === provider;
  if (keyUsable && secrets?.email_extra_cipher) {
    try {
      extra = JSON.parse((await decryptSecret(secrets.email_extra_cipher)) || "{}");
    } catch {
      extra = {};
    }
  }

  let dashboardKey: string | null = null;
  if (keyUsable) {
    try {
      dashboardKey = secrets?.email_api_key_cipher ? await decryptSecret(secrets.email_api_key_cipher) : null;
    } catch {
      dashboardKey = null;
    }
  }
  let rt: EmailRuntime;
  if (dashboardKey) {
    rt = { provider, apiKey: dashboardKey, fromAddress, fromName, extra, configured: true, source: "dashboard" };
  } else {
    const envKey = Deno.env.get("RESEND_API_KEY")?.trim();
    if (envKey && provider === "resend") {
      rt = {
        provider: "resend",
        apiKey: envKey,
        fromAddress,
        fromName,
        extra: {},
        configured: true,
        source: "env",
      };
    } else {
      rt = { provider, apiKey: "", fromAddress, fromName, extra, configured: false, source: "none" };
    }
  }
  emailCache = { at: Date.now(), rt };
  return rt;
}

async function sendResend(rt: EmailRuntime, payload: EmailPayload): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${rt.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: fromHeader(rt.fromName, rt.fromAddress),
      to: [payload.to],
      subject: payload.subject,
      html: payload.html,
      text: payload.text || payload.subject,
      ...(payload.marketing ? {
        headers: {
          "List-Unsubscribe": `<${(Deno.env.get("APP_URL") || "https://alphateknexus.vercel.app").replace(/\/$/, "")}/?page=account>`,
        },
      } : {}),
    }),
  });
  if (!res.ok) return { ok: false, error: await res.text() };
  return { ok: true };
}

async function sendSendgrid(rt: EmailRuntime, payload: EmailPayload): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch("https://api.sendgrid.com/v3/mail/send", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${rt.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: payload.to }] }],
      from: { email: rt.fromAddress, name: rt.fromName },
      subject: payload.subject,
      content: [
        { type: "text/plain", value: payload.text || payload.subject },
        { type: "text/html", value: payload.html },
      ],
    }),
  });
  if (!res.ok) return { ok: false, error: await res.text() };
  return { ok: true };
}

async function hmacSha256(key: ArrayBuffer | Uint8Array, data: string): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(data));
}

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(data: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data));
  return toHex(hash);
}

async function sendSes(rt: EmailRuntime, payload: EmailPayload): Promise<{ ok: boolean; error?: string }> {
  const accessKeyId = rt.extra.accessKeyId || rt.extra.access_key_id || "";
  const region = rt.extra.region || "us-east-1";
  const secret = rt.apiKey;
  if (!accessKeyId || !secret) return { ok: false, error: "Amazon SES needs an access key ID and secret." };

  const host = `email.${region}.amazonaws.com`;
  const url = `https://${host}/v2/email/outbound-emails`;
  const body = JSON.stringify({
    FromEmailAddress: fromHeader(rt.fromName, rt.fromAddress),
    Destination: { ToAddresses: [payload.to] },
    Content: {
      Simple: {
        Subject: { Data: payload.subject, Charset: "UTF-8" },
        Body: {
          Text: { Data: payload.text || payload.subject, Charset: "UTF-8" },
          Html: { Data: payload.html, Charset: "UTF-8" },
        },
      },
    },
  });

  const now = new Date();
  const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = await sha256Hex(body);
  const canonicalHeaders = `content-type:application/json\nhost:${host}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = "content-type;host;x-amz-date";
  const canonicalRequest = `POST\n/v2/email/outbound-emails\n\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
  const credentialScope = `${dateStamp}/${region}/ses/aws4_request`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${credentialScope}\n${await sha256Hex(canonicalRequest)}`;

  const kDate = await hmacSha256(new TextEncoder().encode(`AWS4${secret}`), dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, "ses");
  const kSigning = await hmacSha256(kService, "aws4_request");
  const signature = toHex(await hmacSha256(kSigning, stringToSign));

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Amz-Date": amzDate,
      Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
    body,
  });
  if (!res.ok) return { ok: false, error: await res.text() };
  return { ok: true };
}

export async function sendAppEmail(payload: EmailPayload, supabase?: SupabaseClient): Promise<{ ok: boolean; error?: string }> {
  const rt = await loadEmailRuntime(supabase);
  if (!rt.configured) {
    return { ok: false, error: "Email is not configured. Add a provider API key in Admin → Settings → Messaging." };
  }
  let result: { ok: boolean; error?: string };
  try {
    if (rt.provider === "sendgrid") result = await sendSendgrid(rt, payload);
    else if (rt.provider === "ses") result = await sendSes(rt, payload);
    else result = await sendResend(rt, payload);
  } catch (err) {
    result = { ok: false, error: (err as Error).message };
  }
  if (!result.ok) result = { ok: false, error: sanitizeProviderError(result.error, rt.provider) };
  await logMessagingDelivery({
    channel: "email",
    purpose: payload.purpose || (payload.marketing ? "campaign" : "send"),
    provider: rt.provider,
    toHint: maskEmail(payload.to),
    ok: result.ok,
    error: result.error,
    createdBy: payload.actorId || null,
  }, supabase);
  return result;
}
