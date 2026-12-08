import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const migration = new URL('../supabase/migrations/20261207160000_monime_checkout_intents.sql', import.meta.url);
const guardMigration = new URL('../supabase/migrations/20261207160200_monime_obligation_guards.sql', import.meta.url);
const owner = randomUUID();
const guest = randomUUID();
const booking = randomUUID();
const invoice = randomUUID();
const collector = randomUUID();

test('Monime reservation transaction', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (id uuid PRIMARY KEY);
    CREATE TABLE public.bookings (id uuid PRIMARY KEY, user_id uuid, details jsonb,
      amount_paid_sle numeric, payment_status text, status text, deleted_at timestamptz);
    CREATE TABLE public.invoices (id uuid PRIMARY KEY, user_id uuid, total numeric,
      amount_paid numeric, status text);
    CREATE TABLE public.smart_sort_invoices (id uuid PRIMARY KEY, user_id uuid, amount_sle numeric,
      amount_paid_sle numeric, status text);
    CREATE TABLE public.monime_payments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid, amount_sle numeric, currency text DEFAULT 'SLE', status text,
      purpose text, related_id uuid, reference text UNIQUE, kind text,
      initiated_by uuid, checkout_session_id text UNIQUE, checkout_url text, created_at timestamptz DEFAULT now(),
      provider_completed_at timestamptz, ledger_verified_at timestamptz);
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.monime_payments TO authenticated;
    CREATE FUNCTION public.wallet_feature_enabled() RETURNS boolean LANGUAGE sql AS 'SELECT true';
    CREATE FUNCTION public.booking_total_sle(jsonb) RETURNS numeric LANGUAGE sql AS 'SELECT ($1->>''total_sle'')::numeric';
  `);
  await db.exec(await readFile(migration, 'utf8'));
  await db.query('INSERT INTO auth.users (id) VALUES ($1), ($2)', [owner, guest]);
  await db.query(`INSERT INTO public.bookings VALUES ($1, $2, '{"total_sle":100,"deposit_sle":30}', 0, 'unpaid', 'confirmed', NULL)`, [booking, owner]);
  await db.query('INSERT INTO public.invoices VALUES ($1, $2, 200, 0, \'unpaid\')', [invoice, owner]);
  await db.query('INSERT INTO public.smart_sort_invoices VALUES ($1, $2, 200, 0, \'unpaid\')', [invoice, owner]);

  async function reserve({
    purpose = 'booking', target = booking, source = null, topup = null, retry = null,
    enforced = true, amount = 100, kind = 'full', actor = null, user = owner,
  } = {}) {
    const ref = randomUUID();
    const { rows } = await db.query(
      'SELECT public.reserve_monime_checkout($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) AS result',
      [user, purpose, target, source, topup, retry, enforced, ref, `key-${ref}`, 'space',
        `{"reference":"${ref}","amount":${amount}}`, amount, kind, actor],
    );
    return rows[0].result;
  }
  const state = (payment, status) => db.query('UPDATE public.monime_payments SET status=$2 WHERE id=$1', [payment.id, status]);
  async function claim(payment, space = 'space') {
    const { rows } = await db.query('SELECT public.claim_monime_checkout_request($1, $2) AS request', [payment.id, space]);
    return rows[0].request;
  }

  await t.test('a duplicate start, changed mode, and field checkout cannot create a competing payment', async () => {
    const [first, second] = await Promise.all([reserve({ kind: 'deposit', amount: 30 }), reserve({ kind: 'deposit', amount: 30 })]);
    assert.equal(first.action, 'create');
    assert.equal(second.action, 'resume');
    assert.equal(first.payment.id, second.payment.id);
    assert.equal(first.payment.attempt_no, 1);
    assert.equal((await reserve()).payment.id, first.payment.id);
    assert.equal((await reserve({ kind: 'field', actor: collector })).action, 'obligation_busy');
    assert.equal((await reserve({ user: guest, retry: first.payment.reference })).action, 'not_found');

    assert.equal(await claim(first.payment, 'other-space'), null);
    const request = await claim(first.payment);
    assert.equal(request.request_body, `{"reference":"${first.payment.reference}","amount":30}`);
    assert.equal(await claim(first.payment), null);
    await db.query('UPDATE public.monime_checkout_requests SET next_attempt_at = now() WHERE payment_id=$1', [first.payment.id]);
    const replay = await claim(first.payment);
    assert.equal(replay.idempotency_key, request.idempotency_key);
    assert.equal(replay.request_body, request.request_body);
    await state(first.payment, 'failed');

    const noRetry = await reserve();
    assert.equal(noRetry.action, 'outcome');
    assert.equal(noRetry.payment.attempt_no, 1);
    const retryOptions = { retry: first.payment.reference, kind: 'deposit', amount: 30 };
    const [next, duplicate] = await Promise.all([reserve(retryOptions), reserve(retryOptions)]);
    assert.equal(next.payment.attempt_no, 2);
    assert.equal(duplicate.payment.id, next.payment.id);
    await state(next.payment, 'cancelled');
    const third = await reserve({ ...retryOptions, retry: next.payment.reference });
    assert.equal(third.payment.attempt_no, 3);
    assert.equal((await reserve(retryOptions)).payment.id, third.payment.id);
    await state(third.payment, 'failed');
    assert.equal((await reserve({ ...retryOptions, retry: third.payment.reference })).action, 'outcome');
    assert.equal((await reserve({ enforced: false })).payment.id, third.payment.id, 'ending the pilot does not reset an existing budget');
    assert.equal((await db.query('SELECT count(*)::int AS count FROM public.monime_payments WHERE intent_id = $1', [first.payment.intent_id])).rows[0].count, 3);
  });

  await t.test('an applied deposit permits an independent balance stage', async () => {
    const secondBooking = randomUUID();
    await db.query(`INSERT INTO public.bookings VALUES ($1, $2, '{"total_sle":100,"deposit_sle":30}', 0, 'unpaid', 'confirmed', NULL)`, [secondBooking, owner]);
    const deposit = await reserve({ target: secondBooking, kind: 'deposit', amount: 30 });
    await state(deposit.payment, 'completed');
    await db.query("UPDATE public.bookings SET amount_paid_sle = 30, payment_status = 'deposit_paid' WHERE id = $1", [secondBooking]);
    const stale = await reserve({ target: secondBooking, retry: deposit.payment.reference, kind: 'balance', amount: 70 });
    assert.equal(stale.payment.id, deposit.payment.id);
    const balance = await reserve({ target: secondBooking, kind: 'balance', amount: 70 });
    assert.equal(balance.action, 'create');
    assert.equal(balance.payment.attempt_no, 1);
    assert.notEqual(balance.payment.intent_id, deposit.payment.intent_id);
  });

  await t.test('separates equal top-up orders and invoice sources', async () => {
    const order = { purpose: 'wallet_topup', target: null, amount: 25, topup: randomUUID() };
    const a = await reserve(order);
    assert.equal((await reserve(order)).payment.id, a.payment.id);
    const b = await reserve({ ...order, topup: randomUUID() });
    assert.equal(b.payment.attempt_no, 1);
    assert.notEqual(a.payment.intent_id, b.payment.intent_id);
    const opts = { purpose: 'invoice', target: invoice, amount: 200 };
    const f = await reserve({ ...opts, source: 'finance' });
    const s = await reserve({ ...opts, source: 'smart_sort' });
    assert.equal(s.payment.attempt_no, 1);
    assert.notEqual(f.payment.intent_id, s.payment.intent_id);
  });

  await t.test('adopts a single legacy session and suppresses a retry when an older attempt collects funds', async () => {
    const target = randomUUID();
    const reference = randomUUID();
    await db.query(`INSERT INTO public.bookings VALUES ($1, $2, '{"total_sle":100}', 0, 'unpaid', 'confirmed', NULL)`, [target, owner]);
    await db.query(`INSERT INTO public.monime_payments
      (user_id, amount_sle, status, purpose, related_id, reference, kind, checkout_session_id)
      VALUES ($1, 100, 'pending', 'booking', $2, $3, 'full', $3)`, [owner, target, reference]);
    const first = await reserve({ target });
    assert.equal(first.payment.attempt_no, 1);
    assert.equal(first.payment.reference, reference);
    await state(first.payment, 'failed');
    const second = await reserve({ target, retry: reference });
    assert.equal(second.payment.attempt_no, 2);
    await db.query("UPDATE public.monime_payments SET status='pending', provider_completed_at=now() WHERE id=$1", [first.payment.id]);
    const hold = await reserve({ target, retry: reference });
    assert.equal(hold.action, 'outcome');
    assert.equal(hold.payment.id, first.payment.id);
  });

  await t.test('does not grant monime write or reserve privileges to the browser', async () => {
    const { rows } = await db.query(`
      SELECT has_table_privilege('authenticated', 'public.monime_payments', 'UPDATE') AS update_allowed,
             has_function_privilege('authenticated', 'public.claim_monime_checkout_request(uuid,text)', 'EXECUTE') AS claim_allowed,
             has_table_privilege('authenticated', 'public.monime_checkout_requests', 'SELECT') AS read_request_allowed
    `);
    assert.deepEqual(rows[0], { update_allowed: false, claim_allowed: false, read_request_allowed: false });
  });

  await t.test('holds price and bank approval while a Monime booking is payable', async () => {
    await db.exec(`
      CREATE FUNCTION public.safe_numeric(text) RETURNS numeric LANGUAGE sql AS 'SELECT $1::numeric';
      CREATE FUNCTION public.monime_settlement_invoice_source(uuid) RETURNS text LANGUAGE sql AS 'SELECT ''finance''::text';
      CREATE FUNCTION public.finance_can_manage_ledgers() RETURNS boolean LANGUAGE sql AS 'SELECT true';
      CREATE FUNCTION public.monime_wallet_obligation_busy(text,uuid,text,uuid) RETURNS boolean LANGUAGE sql AS
        'SELECT EXISTS (SELECT 1 FROM public.monime_payments WHERE purpose=$1 AND related_id=$2 AND user_id=$4 AND status=''pending'')';
      CREATE TABLE public.payment_verifications (
        id uuid PRIMARY KEY, booking_id uuid, user_id uuid, status text, amount_sle numeric
      );
      CREATE FUNCTION public.finance_review_bank_slip(uuid,boolean,text) RETURNS jsonb LANGUAGE sql AS
        'SELECT jsonb_build_object(''success'',true)';
    `);
    await db.exec(await readFile(guardMigration, 'utf8'));
    const target = randomUUID();
    const slip = randomUUID();
    await db.query(`INSERT INTO public.bookings VALUES ($1, $2, '{"total_sle":100}', 0, 'unpaid', 'confirmed', NULL)`, [target, owner]);
    await db.query("INSERT INTO public.payment_verifications VALUES ($1,$2,$3,'pending',100)", [slip, target, owner]);
    const attempt = await reserve({ target });
    const canResume = async () => (await db.query('SELECT public.monime_checkout_matches_obligation($1) AS matches', [attempt.payment.id])).rows[0].matches;
    const canRetry = async () => (await db.query('SELECT public.monime_payment_retry_available($1) AS available', [attempt.payment.id])).rows[0].available;
    const bank = async () => (await db.query("SELECT public.finance_review_bank_slip($1,true,null) AS result", [slip])).rows[0].result;
    assert.equal(await canResume(), true);
    assert.equal(await canRetry(), false);
    assert.equal((await bank()).success, false);
    await db.query(`UPDATE public.bookings SET details='{"total_sle":100,"label":"renamed"}' WHERE id=$1`, [target]);
    await assert.rejects(db.query(`UPDATE public.bookings SET details='{"total_sle":120}' WHERE id=$1`, [target]), /awaiting verification/);
    await state(attempt.payment, 'failed');
    assert.equal(await canRetry(), true);
    await db.query(`UPDATE public.bookings SET details='{"total_sle":120}' WHERE id=$1`, [target]);
    assert.equal(await canResume(), false);
    assert.equal((await bank()).success, true);
    await db.query("UPDATE public.bookings SET amount_paid_sle=120, payment_status='paid' WHERE id=$1", [target]);
    assert.equal(await canRetry(), false);
  });
});
