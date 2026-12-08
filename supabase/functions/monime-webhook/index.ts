import { createClient } from "jsr:@supabase/supabase-js@2";
import { corsHeaders } from "../_shared/cors.ts";
import { classifyCheckoutEvent, extractAmountMinor, extractCaphEvent, sha256Hex, verifyMonimeSignature } from "../_shared/monime.ts";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders });
  }
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  try {
    const body = new Uint8Array(await req.arrayBuffer());
    const signature = req.headers.get("Monime-Signature") ?? "";
    const webhookSecret = Deno.env.get("MONIME_WEBHOOK_SECRET");
    if (!webhookSecret) return json({ error: "Webhook secret not configured" }, 500);
    if (!(await verifyMonimeSignature(body, signature, webhookSecret))) return json({ error: "Invalid signature" }, 401);
    const payload = new TextDecoder().decode(body);
    let event;
    try { event = JSON.parse(payload); } catch { return json({ error: "Invalid event" }, 400); }
    const parsed = extractCaphEvent(event);
    const relevant = /^(checkout_session_(completed|expired|cancelled|canceled)|payment_(processing_completed|completed|succeeded|failed|cancelled|canceled))$/.test(parsed.eventName);
    if (!relevant) return json({ received: true, ignored: true });
    const kind = parsed.eventName === "payment_processing_completed"
      ? "completed"
      : classifyCheckoutEvent(parsed.eventName, parsed.status);

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    // ACK only after persistence. Worker claims also recover early events that race checkout materialization.
    const { error } = await supabase.from("monime_webhook_unmatched").upsert({
      event_id: parsed.eventId || `body:${await sha256Hex(payload)}`,
      event_name: parsed.eventName,
      outcome: kind,
      session_id: parsed.sessionId || null,
      reference: parsed.reference || null,
      amount_minor: extractAmountMinor(parsed.data),
      payload: event,
    }, { onConflict: "event_id", ignoreDuplicates: true });
    if (error) throw new Error(error.message);
    return json({ received: true });
  } catch (err) {
    console.error("Webhook inbox error:", err instanceof Error ? err.message : err);
    return json({ error: "Could not persist webhook" }, 500);
  }
});
