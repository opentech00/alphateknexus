import { createClient, type SupabaseClient } from "jsr:@supabase/supabase-js@2";

function serviceClient(): SupabaseClient {
  return createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
}

export function maskEmail(email: string): string {
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.indexOf("@");
  if (at < 1) return "***";
  return `${trimmed[0]}***${trimmed.slice(at)}`;
}

export function maskPhone(e164: string): string {
  const digits = e164.trim();
  if (digits.length < 8) return "***";
  return `${digits.slice(0, 4)}****${digits.slice(-3)}`;
}

function providerLabel(provider: string): string {
  if (provider === "africas_talking") return "Africa's Talking";
  if (provider === "ses") return "Amazon SES";
  if (!provider) return "The provider";
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

export function sanitizeProviderError(raw: string | undefined, provider: string): string {
  const label = providerLabel(provider);
  if (!raw) return `${label} delivery failed.`;
  const lower = raw.toLowerCase();
  if (/(unauthorized|forbidden|invalid.?key|invalid.?api|authentication|forbidden)/.test(lower)) {
    return `${label} rejected the API key.`;
  }
  if (/(sender|from address|from_email|not verified|domain|from number)/.test(lower)) {
    return `${label} rejected the sender ID or from-address.`;
  }
  if (/(rate|throttl|too many|429)/.test(lower)) {
    return `${label} rate-limited the send. Try again shortly.`;
  }
  return `${label} delivery failed.`;
}

export async function logMessagingDelivery(
  opts: {
    channel: "email" | "sms";
    purpose?: string;
    provider?: string;
    toHint?: string;
    ok: boolean;
    error?: string;
    createdBy?: string | null;
  },
  supabase?: SupabaseClient,
): Promise<void> {
  try {
    const db = supabase || serviceClient();
    await db.from("messaging_delivery_log").insert({
      channel: opts.channel,
      purpose: opts.purpose || "send",
      provider: opts.provider || null,
      to_hint: opts.toHint || null,
      ok: opts.ok,
      error: opts.ok ? null : (opts.error || "Delivery failed."),
      created_by: opts.createdBy || null,
    });
  } catch (err) {
    console.error("messaging_delivery_log insert failed:", err);
  }
}
