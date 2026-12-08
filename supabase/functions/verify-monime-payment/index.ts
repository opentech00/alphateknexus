import { createClient } from "jsr:@supabase/supabase-js@2";
import { corsHeaders } from "../_shared/cors.ts";
import { findMonimeAttempt, type MonimeOutcome, refreshMonimeSession } from "../_shared/monimeFulfill.ts";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status, headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders });
  }
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const { reference, exact } = await req.json();
    if (typeof reference !== "string" || !reference.trim() || reference.length > 255) {
      return json({ error: "Missing or invalid reference" }, 400);
    }

    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return json({ error: "Unauthorized" }, 401);

    const token = authHeader.replace(/^Bearer\s+/i, "");
    const userClient = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: `Bearer ${token}` } } },
    );
    const { data: { user }, error: userErr } = await userClient.auth.getUser();
    if (userErr || !user) return json({ error: "Unauthorized" }, 401);

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const original = await findMonimeAttempt(supabase, null, reference);
    if (!original) return json({ error: "Payment not found" }, 404);
    if (original.user_id !== user.id && original.initiated_by !== user.id) {
      // Use the same Finance visibility rules as the payment table.
      const { data: visible } = await userClient.from("monime_payments").select("id")
        .eq("id", original.id).maybeSingle();
      if (!visible) return json({ error: "Payment not found" }, 404);
    }

    async function latest() {
      if (exact === true || !original.intent_id) return await findMonimeAttempt(supabase, null, reference);
      const { data, error } = await supabase.from("monime_payments").select("*")
        .eq("intent_id", original.intent_id)
        .eq("user_id", original.user_id)
        .order("attempt_no", { ascending: false, nullsFirst: false })
        .order("created_at", { ascending: false }).order("id", { ascending: false }).limit(1).maybeSingle();
      if (error) throw new Error(error.message);
      return data;
    }

    let row = await latest();
    let outcome: MonimeOutcome = { status: "processing" };
    // A retry can be reserved while a previous failure is being rechecked. Never merge
    // the old result with the new reference, failure reason or checkout link.
    for (let i = 0; i < 3; i++) {
      if (!row) return json({ error: "Payment not found" }, 404);
      outcome = await refreshMonimeSession(supabase, row, "monime_verify");
      const current = await latest();
      if (!current) return json({ error: "Payment not found" }, 404);
      const sameAttempt = current.id === row.id;
      row = current;
      if (sameAttempt) break;
      outcome = { status: "processing" };
    }

    // A prior attempt can settle after a retry opened. Prefer its actual receipt
    // if applied, and suppress new checkout actions if it is still processing.
    if (exact !== true && !row.ledger_verified_at && row.intent_id) {
      const { data: sibling, error } = await supabase.from("monime_payments").select("*")
        .eq("intent_id", row.intent_id).neq("id", row.id)
        .or("provider_completed_at.not.is.null,ledger_verified_at.not.is.null,status.eq.completed")
        .order("ledger_verified_at", { ascending: false, nullsFirst: false })
        .order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (error) throw new Error(error.message);
      if (sibling?.ledger_verified_at) row = sibling;
      else if (sibling) outcome = { status: "processing" };
    }
    if (row.ledger_verified_at) outcome = { status: "completed", receipt_id: row.settled_receipt_id };
    else if (row.provider_completed_at || row.status === "completed") outcome = { ...outcome, status: "processing" };
    else if (outcome.status === "pending" && row.status !== "pending") outcome = { status: "processing" };

    const owner = row.user_id === user.id;
    const attemptNo = row.attempt_no ?? null;
    const attemptsRemaining = attemptNo == null ? null : Math.max(0, 3 - attemptNo);
    const terminal = outcome.status === "failed" || outcome.status === "cancelled";
    let retryEligible = false;
    if (exact !== true && owner && terminal && outcome.retryable === true &&
      (attemptsRemaining == null || attemptsRemaining > 0)) {
      const { data: available, error } = await supabase.rpc("monime_payment_retry_available", { p_payment_id: row.id });
      if (error) console.error("Could not check Monime retry eligibility", row.id, error.code);
      retryEligible = available === true;
    }
    return json({
      reference: row.reference,
      purpose: row.purpose,
      related_id: row.related_id,
      kind: row.kind,
      amount: row.amount_sle,
      status: outcome.status,
      applied: outcome.status === "completed",
      failure_code: terminal ? row.failure_code || outcome.failure_code || null : null,
      failure_reason: terminal ? row.failure_reason || outcome.failure_reason || null : null,
      intent_id: row.intent_id ?? null,
      attempt_no: attemptNo,
      attempts_remaining: attemptsRemaining,
      retry_eligible: retryEligible,
      checkout_url: owner && outcome.status === "pending" && outcome.resumable ? row.checkout_url || null : null,
      receipt_id: outcome.status === "completed" ? outcome.receipt_id ?? null : null,
      ...(outcome.error ? { warning: outcome.error } : {}),
    });
  } catch (err) {
    console.error("Verify Monime payment", err instanceof Error ? err.message : err);
    return json({ error: "Could not verify payment" }, 500);
  }
});
