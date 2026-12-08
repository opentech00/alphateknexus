import {
  type CaphPaymentEvidence,
  classifyPaymentFailure,
  extractCaphPaymentEvidence,
  MONIME_API_BASE,
  monimeHeaders,
} from "./monime.ts";
import { recoverMonimeCheckout } from "./monimeSessionCreate.ts";

export type MonimeStatus = "pending" | "processing" | "completed" | "failed" | "cancelled";

export type MonimeOutcome = {
  status: MonimeStatus;
  error?: string;
  receipt_id?: string | null;
  failure_code?: string | null;
  failure_reason?: string | null;
  resumable?: boolean;
  retryable?: boolean;
};

export type CompleteMonimeOpts = {
  recordedBy: string;
  evidence?: CaphPaymentEvidence;
};

export async function completeMonimePayment(
  supabase: any,
  monimePayment: any,
  opts: CompleteMonimeOpts,
): Promise<MonimeOutcome & { already?: boolean }> {
  const { evidence } = opts;
  const { data, error } = await supabase.rpc("settle_monime_payment", {
    p_id: monimePayment.id,
    p_session_id: monimePayment.checkout_session_id ?? null,
    p_order_number: evidence?.orderNumber ?? null,
    p_provider_payment_id: evidence?.id ?? null,
    p_amount_minor: evidence?.amountMinor ?? null,
    p_currency: evidence?.currency ?? null,
    p_provider_id: evidence?.providerId ?? null,
    p_channel: evidence?.channel ?? null,
    p_evidence: evidence?.raw ?? null,
    p_recorded_by: opts.recordedBy,
  });
  if (error) throw new Error(`Settlement: ${error.message}`);
  return data;
}

export async function recordMonimeFailure(
  supabase: any,
  monimePayment: any,
  status: "failed" | "cancelled",
  payload?: unknown,
  _extras: Record<string, unknown> = {},
) {
  const { code, reason } = classifyPaymentFailure(status, payload ?? monimePayment.raw_payload);
  const { data, error } = await supabase.rpc("record_monime_terminal_session", {
    p_id: monimePayment.id,
    p_session_id: monimePayment.checkout_session_id,
    p_status: status,
    p_code: code,
    p_reason: reason,
    p_payload: payload ?? monimePayment.raw_payload ?? null,
  });
  if (error) throw new Error(`Terminal session: ${error.message}`);
  return { code, reason, outcome: data as MonimeOutcome };
}

/**
 * Reads the checkout session from Monime and applies the result locally.
 * A paid session is a signal to look up its Payment, never proof of its amount.
 */
export async function refreshMonimeSession(
  supabase: any,
  monimePayment: any,
  recordedBy: string,
  fetcher: typeof fetch = fetch,
): Promise<MonimeOutcome> {
  try {
    return await refresh();
  } catch (error) {
    console.error("Monime refresh failed", monimePayment.id, error instanceof Error ? error.message : error);
    return {
      status: monimePayment.status === "pending" && !monimePayment.provider_completed_at ? "pending" : "processing",
      error: "Payment verification is temporarily unavailable.",
    };
  }

  async function refresh(): Promise<MonimeOutcome> {
    if (monimePayment.status === "completed" || monimePayment.provider_payment_id_verified) {
      const local = await completeMonimePayment(supabase, monimePayment, { recordedBy });
      if (local.status === "completed" || monimePayment.provider_payment_id_verified) return local;
    }

    if (!monimePayment.checkout_session_id && monimePayment.status === "pending") {
      monimePayment = await recoverMonimeCheckout(supabase, monimePayment, fetcher);
    }
    const sessionId = monimePayment.checkout_session_id;
    if (!sessionId) {
      return { status: "processing" };
    }

    const monimeKey = Deno.env.get("MONIME_ACCESS_KEY");
    const spaceId = Deno.env.get("MONIME_SPACE_ID");
    if (!monimeKey || !spaceId) throw new Error("Monime is not configured");
    const headers = monimeHeaders(monimeKey, spaceId);
    async function get(path: string) {
      const res = await fetcher(`${MONIME_API_BASE}${path}`, { headers, signal: AbortSignal.timeout(6000) });
      if (!res.ok) throw new Error(`Provider lookup returned ${res.status}`);
      const body = await res.json();
      if (body?.success !== true) throw new Error("Invalid Monime API envelope");
      return body;
    }

    const session = await get(`/checkout-sessions/${encodeURIComponent(sessionId)}`);
    const result = session.result;
    if (result?.id !== sessionId || (result.reference != null && result.reference !== monimePayment.reference)) {
      throw new Error("Monime session identity mismatch");
    }
    if (result.status === "completed") {
      const { error } = await supabase.rpc("note_monime_checkout_completed", { p_id: monimePayment.id, p_session_id: sessionId });
      if (error) throw new Error(error.message);
      // Mark locally too so an exception during the next GET cannot return a resumable state.
      monimePayment.provider_completed_at ||= new Date().toISOString();
      if (typeof result.orderNumber !== "string" || !result.orderNumber.trim()) return { status: "processing" };
      const query = new URLSearchParams({ orderNumber: result.orderNumber, limit: "50" });
      const payments = await get(`/payments?${query}`);
      const evidence = payments.pagination?.next ? null : extractCaphPaymentEvidence(payments.result, result.orderNumber);
      if (!evidence) return { status: "processing" };
      return await completeMonimePayment(supabase, monimePayment, { recordedBy, evidence });
    }

    if (result.status === "expired" || result.status === "cancelled") {
      return (await recordMonimeFailure(
        supabase, monimePayment, result.status === "expired" ? "failed" : "cancelled", session,
      )).outcome;
    }
    if (result.status !== "pending" || monimePayment.status !== "pending" || monimePayment.provider_completed_at) {
      return { status: "processing" };
    }
    const stillPayable = result.expireTime == null || Date.parse(result.expireTime) > Date.now();
    if (!stillPayable) return { status: "processing" };
    const { data: matches, error: matchError } = await supabase.rpc("monime_checkout_matches_obligation", {
      p_payment_id: monimePayment.id,
    });
    // Compatibility when checkout endpoints are staged ahead of the migrations.
    // This can only expose a previously persisted, provider-confirmed live URL.
    const resumable = matches === true || matchError?.code === "PGRST202"
      && !monimePayment.intent_id && Deno.env.get("MONIME_REQUIRE_CHECKOUT_RESERVATION") !== "true";
    return { status: resumable ? "pending" : "processing", resumable };
  }
}

export async function findMonimeAttempt(supabase: any, sessionId?: string | null, reference?: string | null) {
  if (!sessionId && !reference) return null;
  const query = supabase.from("monime_payments").select("*");
  if (sessionId) query.eq("checkout_session_id", sessionId);
  if (reference) query.eq("reference", reference);
  const { data, error } = await query.limit(2);
  if (error) throw new Error(error.message);
  return data?.length === 1 ? data[0] : null;
}

export async function processMonimeInboxEntry(supabase: any, entry: any) {
  const payment = await findMonimeAttempt(supabase, entry.session_id, entry.reference);
  const result = payment ? await refreshMonimeSession(supabase, payment, "monime_webhook") : null;
  const resolved = result?.status === "completed" ||
    (entry.outcome !== "completed" && (result?.status === "failed" || result?.status === "cancelled"));
  const { error } = await supabase.rpc("finish_monime_inbox", {
    p_id: entry.id,
    p_attempt: entry.recovery_attempts,
    p_payment_id: payment?.id ?? null,
    p_resolved: resolved,
    p_note: !payment ? "No unique checkout session/reference match"
      : resolved ? "Verified against Monime and local ledger"
      : "Awaiting provider or ledger verification",
  });
  if (error) throw new Error(error.message);
}
