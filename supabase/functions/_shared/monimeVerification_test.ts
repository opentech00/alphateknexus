import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { extractCaphEvent, verifyMonimeSignature } from "./monime.ts";
import { refreshMonimeSession } from "./monimeFulfill.ts";

Deno.test("Caph signature binds raw bytes and timestamp; checkout event exposes exact session", async () => {
  const timestamp = 1_800_000_000;
  const key = "test-webhook-key";
  const body = '{"id":"evt_a","name":"checkout_session.completed","object":{"id":"session_a","type":"checkout_session","reference":"ATN-a"},"memo":"Kréol"}';
  const sig = createHmac("sha256", key).update(`${timestamp}_${body}`).digest("base64");
  const signature = `t=${timestamp},v1=${sig}`;
  assert.equal(await verifyMonimeSignature(new TextEncoder().encode(body), signature, key, timestamp), true);
  assert.equal(await verifyMonimeSignature(body + " ", signature, key, timestamp), false);
  assert.equal(await verifyMonimeSignature(body, signature, key, timestamp + 301), false);
  assert.equal(await verifyMonimeSignature(body, `${signature},v1=${sig}`, key, timestamp), false);
  const event = extractCaphEvent(JSON.parse(body));
  assert.equal(event.eventName, "checkout_session_completed");
  assert.equal(event.sessionId, "session_a");
  assert.equal(event.reference, "ATN-a");
});

Deno.test("verified settlement requires a matching session and one actual provider payment", async () => {
  Deno.env.set("MONIME_ACCESS_KEY", "test-key");
  Deno.env.set("MONIME_SPACE_ID", "test-space");
  const row = { id: "local", checkout_session_id: "session_a", reference: "ATN-a", status: "pending" };
  const calls: string[] = [];
  const db = {
    rpc(name: string, args: Record<string, unknown>) {
      calls.push(name);
      if (name === "settle_monime_payment") {
        assert.equal(args.p_amount_minor, 10025);
        assert.equal(args.p_currency, "SLE");
        assert.equal(args.p_session_id, row.checkout_session_id);
        assert.equal(args.p_provider_payment_id, "payment_a");
        return { data: { status: "completed", receipt_id: "receipt" } };
      }
      return {};
    },
  };
  const session = { id: row.checkout_session_id, reference: row.reference, status: "completed", orderNumber: "order_a" };
  const payment = { id: "payment_a", status: "completed", orderNumber: "order_a", amount: { currency: "SLE", value: 10025 } };
  const provider = (s: object, records: unknown[], pagination?: object): typeof fetch => async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/payments")) {
      assert.equal(url.searchParams.get("orderNumber"), "order_a");
      return Response.json({ success: true, result: records, pagination });
    }
    return Response.json({ success: true, result: s });
  };
  const verify = (fetcher: typeof fetch) => refreshMonimeSession(db, { ...row }, "monime_verify", fetcher);

  assert.equal((await verify(provider({ ...session, reference: "ATN-other" }, [payment]))).status, "pending");
  assert.deepEqual(calls.splice(0), []);
  for (const fetcher of [
    provider(session, []),
    provider(session, [{ ...payment, orderNumber: "order_other" }]),
    provider(session, [payment, { ...payment, id: "second" }]),
    provider(session, [payment], { next: "page2" }),
  ]) {
    assert.equal((await verify(fetcher)).status, "processing");
    assert.deepEqual(calls.splice(0), ["note_monime_checkout_completed"]);
  }
  assert.deepEqual(await verify(provider(session, [payment])), { status: "completed", receipt_id: "receipt" });
  assert.deepEqual(calls, ["note_monime_checkout_completed", "settle_monime_payment"]);
});
