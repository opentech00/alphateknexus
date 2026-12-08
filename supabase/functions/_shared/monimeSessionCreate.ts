import { MONIME_API_BASE, monimeHeaders } from "./monime.ts";

export type ReservedMonimePayment = {
  id: string;
  reference: string;
  status: string;
  checkout_session_id: string | null;
  checkout_url: string | null;
  intent_id: string | null;
  attempt_no: number | null;
  provider_completed_at?: string | null;
  ledger_applied_at?: string | null;
  amount_sle: number | string;
  kind: "full" | "deposit" | "balance" | "field";
};

/** Replays an ambiguous creation without reserving another logical attempt. */
export async function recoverMonimeCheckout<T extends ReservedMonimePayment>(
  supabase: any,
  payment: T,
  fetcher: typeof fetch = fetch,
): Promise<T> {
  if (payment.status !== "pending" || payment.checkout_session_id || payment.provider_completed_at) return payment;
  const key = Deno.env.get("MONIME_ACCESS_KEY");
  const spaceId = Deno.env.get("MONIME_SPACE_ID");
  if (!key || !spaceId) return payment;

  const { data: request, error: claimError } = await supabase.rpc("claim_monime_checkout_request", {
    p_payment_id: payment.id,
    p_space_id: spaceId,
  });
  if (claimError) throw new Error(`Could not claim the checkout request: ${claimError.code || "database error"}`);
  if (!request) return payment;

  try {
    const res = await fetcher(`${MONIME_API_BASE}/checkout-sessions`, {
      method: "POST",
      headers: monimeHeaders(key, spaceId, { "Idempotency-Key": request.idempotency_key }),
      body: request.request_body,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      // Do not assume there is no session on a timeout, API error or unexpected
      // response. The reconciler and user verification use the same request key.
      console.warn("Monime checkout creation needs reconciliation", { reference: payment.reference, status: res.status });
      return payment;
    }

    const answer = await res.json();
    const session = answer?.result;
    const url = session?.redirectUrl;
    const sessionId = session?.id;
    if (answer?.success !== true || (session?.reference != null && session.reference !== payment.reference)
      || typeof sessionId !== "string" || !sessionId || typeof url !== "string" || new URL(url).protocol !== "https:") {
      console.warn("Monime returned an invalid checkout session", { reference: payment.reference });
      return payment;
    }

    const { data: stored, error } = await supabase.from("monime_payments")
      .update({ checkout_url: url, checkout_session_id: sessionId, updated_at: new Date().toISOString() })
      .eq("id", payment.id).is("checkout_session_id", null).select("*").maybeSingle();
    if (error) {
      console.error("Could not save reserved Monime checkout", { reference: payment.reference, code: error.code });
      return payment;
    }
    if (stored) return stored as T;
    const { data: current } = await supabase.from("monime_payments").select("*").eq("id", payment.id).maybeSingle();
    return (current as T | null) || payment;
  } catch {
    console.warn("Ambiguous Monime checkout creation", { reference: payment.reference });
    return payment;
  }
}
