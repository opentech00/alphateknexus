import assert from "node:assert/strict";
import { recoverMonimeCheckout, type ReservedMonimePayment } from "./monimeSessionCreate.ts";

Deno.test("lost Monime create response replays the original request, not another checkout attempt", async () => {
  const credentials = { MONIME_ACCESS_KEY: "test-key", MONIME_SPACE_ID: "test-space" };
  const prior = Object.entries(credentials).map(([name, value]) => {
    const old = Deno.env.get(name);
    Deno.env.set(name, value);
    return [name, old] as const;
  });
  try {
    const reserved: ReservedMonimePayment = {
      id: "local-1", reference: "ATN-TEST", status: "pending", checkout_session_id: null,
      checkout_url: null, intent_id: "intent-1", attempt_no: 2, amount_sle: 100, kind: "full",
    };
    const body = '{"reference":"ATN-TEST"}';
    const rpcCalls: string[] = [];
    let updated = reserved;
    const database = {
      rpc: (fn: string, args: unknown) => {
        rpcCalls.push(fn);
        assert.deepEqual(args, { p_payment_id: reserved.id, p_space_id: "test-space" });
        return Promise.resolve({ data: { idempotency_key: "reserved-key", request_body: body } });
      },
      from: (table: string) => {
        assert.equal(table, "monime_payments");
        return {
          update: (values: Partial<ReservedMonimePayment>) => {
            updated = { ...reserved, ...values };
            const query = {
              eq: (field: string, value: string) => {
                assert.deepEqual([field, value], ["id", reserved.id]);
                return query;
              },
              is: (field: string, value: null) => {
                assert.deepEqual([field, value], ["checkout_session_id", null]);
                return query;
              },
              select: () => query,
              maybeSingle: () => Promise.resolve({ data: updated }),
            };
            return query;
          },
        };
      },
    };
    let providerCalls = 0;
    const provider: typeof fetch = (_url, init) => {
      providerCalls++;
      const requestHeaders = new Headers(init?.headers);
      assert.equal(requestHeaders.get("Idempotency-Key"), "reserved-key");
      assert.equal(requestHeaders.get("Monime-Space-Id"), "test-space");
      assert.equal(init?.body, body);
      if (providerCalls === 1) return Promise.reject(new Error("response lost"));
      return Promise.resolve(Response.json({
        success: true,
        result: { id: "session-1", reference: reserved.reference, redirectUrl: "https://checkout.example.test/" },
      }));
    };
    assert.equal(await recoverMonimeCheckout(database, reserved, provider), reserved);
    const recovered = await recoverMonimeCheckout(database, reserved, provider);
    assert.equal(recovered.checkout_session_id, "session-1");
    assert.equal(recovered.attempt_no, 2);
    assert.equal(await recoverMonimeCheckout(database, recovered, provider), recovered);
    assert.deepEqual(rpcCalls, ["claim_monime_checkout_request", "claim_monime_checkout_request"]);
    assert.equal(providerCalls, 2);
  } finally {
    for (const [name, value] of prior) {
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
  }
});
