import { createClient } from "jsr:@supabase/supabase-js@2";
import { resolveReturnOrigin } from "../_shared/appOrigin.ts";
import { corsHeaders } from "../_shared/cors.ts";
import { refreshMonimeSession } from "../_shared/monimeFulfill.ts";
import { toMonimePhone } from "../_shared/phone.ts";
import {
  assertOnlineAmount,
  CheckoutError,
  createCheckoutSession,
  planBookingAmount,
  type PaymentKind,
} from "../_shared/monimeCheckout.ts";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status, headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders });
  }
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const bearer = req.headers.get("Authorization")?.match(/^Bearer\s+(\S+)$/i);
    if (!bearer) return json({ error: "Unauthorized" }, 401);
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const caller = createClient(supabaseUrl, Deno.env.get("SUPABASE_ANON_KEY")!);
    const { data: { user }, error: userErr } = await caller.auth.getUser(bearer[1]);
    if (userErr || !user) return json({ error: "Unauthorized" }, 401);

    const supabase = createClient(
      supabaseUrl,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
      { auth: { persistSession: false, autoRefreshToken: false } },
    );

    let body;
    try { body = await req.json(); } catch { return json({ error: "Invalid checkout request" }, 400); }
    if (!body || typeof body !== "object") return json({ error: "Invalid checkout request" }, 400);
    let { amount, purpose, related_id, invoice_source, mode } = body;
    const { reference, topup_order_id, retry_reference } = body;
    if (topup_order_id != null && (typeof topup_order_id !== "string" || !uuid.test(topup_order_id))) {
      return json({ error: "Invalid top-up order" }, 400);
    }

    if (retry_reference !== undefined && retry_reference !== null) {
      if (typeof retry_reference !== "string" || !retry_reference || retry_reference.length > 255) {
        return json({ error: "Invalid payment reference" }, 400);
      }
      const { data: previous, error } = await supabase.from("monime_payments").select("*")
        .eq("user_id", user.id).eq("reference", retry_reference).neq("kind", "field").maybeSingle();
      if (error) return json({ error: "Could not load the payment" }, 503);
      if (!previous) return json({ error: "Payment not found" }, 404);
      if (previous.status === "completed" || previous.provider_completed_at) {
        return json({ reference: previous.reference, amount: previous.amount_sle, kind: previous.kind, status: "processing" });
      }
      if (["failed", "cancelled"].includes(previous.status)) {
        const outcome = await refreshMonimeSession(supabase, previous, "monime_verify");
        if (!outcome.retryable) {
          return json({ reference: previous.reference, amount: previous.amount_sle, kind: previous.kind, status: outcome.status });
        }
      }
      purpose = previous.purpose;
      related_id = previous.related_id;
      invoice_source = previous.invoice_source;
      mode = previous.kind === "deposit" ? "deposit" : "full";
      amount = previous.amount_sle;
    }

    if (!["invoice", "wallet_topup", "booking"].includes(purpose)) {
      return json({ error: "Invalid purpose" }, 400);
    }
    if (purpose !== "wallet_topup" && (typeof related_id !== "string" || !uuid.test(related_id))) {
      return json({ error: "A valid payment target is required" }, 400);
    }
    if (invoice_source != null && !["finance", "smart_sort"].includes(invoice_source)) {
      return json({ error: "Invalid invoice source" }, 400);
    }

    let amountSle: number;
    let kind: PaymentKind = "full";
    let relatedId: string | null = null;
    let invoiceSource: "finance" | "smart_sort" | null = null;
    let label = "Wallet top-up";
    let summary: Record<string, unknown> = {};

    if (purpose === "wallet_topup") {
      amountSle = round2(Number(amount));
    } else if (purpose === "booking") {
      if (!related_id) return json({ error: "Booking id is required" }, 400);
      const { data: booking, error: bookingError } = await supabase
        .from("bookings")
        .select("id, user_id, status, deleted_at, details, amount_paid_sle, payment_status")
        .eq("id", related_id)
        .maybeSingle();
      if (bookingError) return json({ error: "Could not load the booking" }, 503);
      if (!booking) return json({ error: "Booking not found" }, 404);
      if (booking.user_id !== user.id) return json({ error: "You do not own this booking" }, 403);
      if (booking.status === "cancelled" || booking.deleted_at) {
        return json({ error: "This booking cannot be paid." }, 400);
      }
      if (retry_reference && ["paid", "verified"].includes(booking.payment_status || "")) {
        return json({ reference: retry_reference, status: "pending" });
      }
      const plan = planBookingAmount(booking, mode === "deposit" ? "deposit" : "full");
      amountSle = plan.amountSle;
      kind = plan.kind;
      relatedId = booking.id;
      label = kind === "deposit" ? "Booking deposit" : kind === "balance" ? "Booking balance" : "Booking payment";
      summary = { total: plan.totalSle, paid: plan.paidSle, due: plan.dueSle, deposit: plan.depositSle };
    } else {
      if (!related_id) return json({ error: "Invoice id is required" }, 400);
      const { data: financeInv, error: financeError } = invoice_source === "smart_sort"
        ? { data: null, error: null }
        : await supabase.from("invoices").select("id, user_id, status, total, amount_paid")
          .eq("id", related_id).eq("user_id", user.id).maybeSingle();
      if (financeError) return json({ error: "Could not load the invoice" }, 503);
      const { data: smartInv, error: smartError } = financeInv || invoice_source === "finance"
        ? { data: null, error: null }
        : await supabase
          .from("smart_sort_invoices")
          .select("id, user_id, status, amount_sle, amount_paid_sle")
          .eq("id", related_id)
          .eq("user_id", user.id)
          .maybeSingle();
      if (smartError) return json({ error: "Could not load the invoice" }, 503);
      const invoice = financeInv || smartInv;
      if (!invoice) return json({ error: "Invoice not found" }, 404);
      if (invoice.user_id !== user.id) return json({ error: "You do not own this invoice" }, 403);
      if (retry_reference && invoice.status === "paid") return json({ reference: retry_reference, status: "pending" });
      if (["draft", "cancelled", "void", "paid"].includes(invoice.status)) {
        return json({ error: "This invoice cannot be paid online." }, 400);
      }
      const total = Number(financeInv ? financeInv.total : smartInv?.amount_sle) || 0;
      const paid = Number(financeInv ? financeInv.amount_paid : smartInv?.amount_paid_sle) || 0;
      amountSle = round2(Math.max(0, total - paid));
      if (amountSle <= 0) return json({ error: "This invoice is already paid." }, 400);
      kind = paid > 0 ? "balance" : "full";
      relatedId = invoice.id;
      invoiceSource = financeInv ? "finance" : "smart_sort";
      label = "Invoice payment";
      summary = { total, paid, due: amountSle };
    }

    assertOnlineAmount(amountSle, purpose);

    const { data: profile } = await supabase
      .from("profiles")
      .select("phone_e164, phone")
      .eq("id", user.id)
      .maybeSingle();

    const session = await createCheckoutSession(supabase, {
      ownerId: user.id,
      purpose,
      relatedId,
      amountSle,
      kind,
      appOrigin: resolveReturnOrigin(),
      returnPage: "payment-return",
      referenceBase: typeof reference === "string" && reference.trim() ? reference.trim() : null,
      customerPhone: toMonimePhone(profile?.phone_e164 || profile?.phone || ""),
      label,
      invoiceSource,
      topupOrderId: topup_order_id,
      previousReference: retry_reference,
    });

    return json({
      checkoutUrl: session.checkoutUrl,
      sessionId: session.sessionId,
      reference: session.reference,
      amount: session.amountSle,
      kind: session.kind,
      reused: session.reused,
      status: session.status || "pending",
      intent_id: session.intent_id,
      attempt_no: session.attempt_no,
      attempts_remaining: session.attempts_remaining,
      retry_eligible: session.retry_eligible,
      ...summary,
    });
  } catch (err) {
    if (err instanceof CheckoutError) return json({ error: err.message, ...err.extra }, err.status);
    console.error("Could not start Monime checkout:", err);
    return json({ error: "Could not start checkout. Please try again." }, 500);
  }
});
