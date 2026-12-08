import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

test('Monime verified settlement migration', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const owner = randomUUID();
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (id uuid PRIMARY KEY);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS 'SELECT nullif(current_setting(''app.user'', true), '''')::uuid';
    CREATE TABLE bookings (id uuid PRIMARY KEY, user_id uuid, details jsonb, amount_paid_sle numeric,
      payment_status text, payment_method text, status text, deleted_at timestamptz);
    CREATE TABLE invoices (id uuid PRIMARY KEY, user_id uuid, total numeric, amount_paid numeric,
      status text, payment_method text, paid_at timestamptz, invoice_number text, currency text DEFAULT 'SLE');
    CREATE TABLE smart_sort_invoices (id uuid PRIMARY KEY, user_id uuid, amount_sle integer,
      amount_paid_sle integer, status text);
    CREATE TABLE monime_payments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, amount_sle numeric,
      currency text DEFAULT 'SLE', status text, purpose text, related_id uuid, reference text UNIQUE, kind text,
      initiated_by uuid, checkout_session_id text UNIQUE, checkout_url text, created_at timestamptz DEFAULT now(),
      paid_at timestamptz, payment_id text, provider_id text, channel text, failure_code text, failure_reason text,
      raw_payload jsonb, updated_at timestamptz, ledger_applied_at timestamptz);
    CREATE TABLE payments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, payable_type text, payable_id uuid,
      amount_sle numeric, method text, status text, reference text, monime_payment_id uuid UNIQUE,
      collector_id uuid, confirmed_at timestamptz);
    CREATE TABLE smart_sort_payments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), invoice_id uuid, user_id uuid,
      amount_sle integer, method text, reference text, status text, monime_payment_id uuid UNIQUE);
    CREATE TABLE wallet_transactions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, type text, amount_sle numeric,
      method text, reference text, description text, status text, recorded_by text, monime_payment_id uuid UNIQUE);
    CREATE TABLE payment_receipts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, monime_payment_id uuid UNIQUE,
      wallet_transaction_id uuid, receipt_number text, reference text, amount_sle integer, currency text, purpose text,
      description text, payment_method text, payment_id text, paid_at timestamptz, email_sent boolean,
      created_at timestamptz DEFAULT now());
    CREATE VIEW revenue_daily AS SELECT sum(amount_sle) FROM payment_receipts;
    CREATE TABLE monime_webhook_unmatched (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status text DEFAULT 'open',
      outcome text, event_id text UNIQUE, session_id text, reference text, resolved_at timestamptz,
      matched_payment_id uuid, note text);
    CREATE TABLE queued_jobs (kind text, job_data jsonb);
    CREATE FUNCTION wallet_feature_enabled() RETURNS boolean LANGUAGE sql AS 'SELECT true';
    CREATE FUNCTION booking_total_sle(jsonb) RETURNS numeric LANGUAGE sql AS 'SELECT ($1->>''total_sle'')::numeric';
    CREATE FUNCTION safe_numeric(text) RETURNS numeric LANGUAGE sql AS 'SELECT $1::numeric';
    CREATE FUNCTION generate_cash_receipt_on_confirm() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
    CREATE TRIGGER payments_cash_receipt_on_confirm AFTER INSERT OR UPDATE ON payments
      FOR EACH ROW EXECUTE FUNCTION generate_cash_receipt_on_confirm();
    CREATE FUNCTION is_admin() RETURNS boolean LANGUAGE sql AS 'SELECT false';
    CREATE FUNCTION generate_receipt_number() RETURNS text LANGUAGE sql AS 'SELECT gen_random_uuid()::text';
    CREATE FUNCTION enqueue_job(text,jsonb) RETURNS void LANGUAGE sql AS 'INSERT INTO queued_jobs VALUES ($1,$2)';
    CREATE FUNCTION enqueue_admin_notification(text,text,text,text,jsonb) RETURNS void LANGUAGE sql AS
      'INSERT INTO queued_jobs VALUES ($1,$5)';
    CREATE FUNCTION increment_invoice_paid(uuid,numeric) RETURNS void LANGUAGE sql AS
      'UPDATE smart_sort_invoices SET amount_paid_sle=amount_paid_sle+$2,status=''paid'' WHERE id=$1';
    CREATE FUNCTION apply_monime_ledger(p_monime_payment_id uuid) RETURNS jsonb LANGUAGE sql AS 'SELECT ''{}''::jsonb';
    CREATE FUNCTION pay_booking_from_wallet(p_booking_id uuid,p_amount numeric) RETURNS jsonb LANGUAGE sql AS
      'UPDATE bookings SET amount_paid_sle=amount_paid_sle+$2 WHERE id=$1 RETURNING ''{"success":true}''::jsonb';
    CREATE FUNCTION pay_invoice_from_wallet(p_invoice_id uuid,p_source text DEFAULT 'finance') RETURNS jsonb LANGUAGE sql AS
      'SELECT ''{"success":true}''::jsonb';
    CREATE FUNCTION debit_wallet_for_smart_sort_invoice(p_invoice_id uuid) RETURNS jsonb LANGUAGE sql AS
      'SELECT ''{"success":true}''::jsonb';
    ALTER TABLE payments ENABLE ROW LEVEL SECURITY;
    GRANT SELECT, INSERT, UPDATE, DELETE ON payments TO authenticated;
    CREATE POLICY test_base ON payments FOR ALL TO authenticated USING (true) WITH CHECK (true);
  `);
  for (const migration of ['20261207160000_monime_checkout_intents.sql', '20261207160100_monime_verified_settlement.sql']) {
    await db.exec(await readFile(new URL(`../supabase/migrations/${migration}`, import.meta.url), 'utf8'));
  }
  await db.exec(`CREATE TRIGGER invoice_paid AFTER UPDATE ON invoices FOR EACH ROW
    EXECUTE FUNCTION generate_receipt_on_invoice_paid()`);
  await db.query('INSERT INTO auth.users VALUES ($1)', [owner]);
  await db.query("SELECT set_config('app.user',$1,false)", [owner]);

  const scalar = async (sql, params = []) => Object.values((await db.query(sql, params)).rows[0])[0];
  const newBooking = async () => {
    const id = randomUUID();
    await db.query("INSERT INTO bookings VALUES ($1,$2,'{\"total_sle\":100}',0,'unpaid',NULL,'confirmed',NULL)", [id, owner]);
    return id;
  };
  const attempt = async (purpose, target = null, source = null, amount = 100) => {
    const ref = randomUUID();
    const kind = purpose === 'wallet_topup' ? 'topup' : purpose === 'invoice' ? 'invoice' : 'full';
    const reserved = await scalar(
      'SELECT reserve_monime_checkout($1,$2,$3,$4,$5,NULL,true,$6,$6,\'space\',\'{}\',$7,$8,NULL)',
      [owner, purpose, target, source, purpose === 'wallet_topup' ? randomUUID() : null, ref, amount, kind],
    );
    assert.equal(reserved.action, 'create');
    const session = `session-${ref}`;
    await db.query('UPDATE monime_payments SET checkout_session_id=$2 WHERE id=$1', [reserved.payment.id, session]);
    return { id: reserved.payment.id, session, ref, amount };
  };
  const settle = (row, { session = row.session, providerId = `provider-${row.ref}`, amount = Math.round(row.amount * 100), currency = 'SLE' } = {}) => scalar(
    "SELECT settle_monime_payment($1,$2,'order',$3,$4,$5,NULL,NULL,'{}','monime_verify')",
    [row.id, session, providerId, amount, currency],
  );
  const terminal = row => scalar("SELECT record_monime_terminal_session($1,$2,'failed','expired','expired','{}')", [row.id, row.session]);

  await t.test('rejects mismatched evidence and blocks a competing wallet debit', async () => {
    const target = await newBooking();
    const row = await attempt('booking', target);
    assert.equal((await scalar('SELECT pay_booking_from_wallet($1,100)', [target])).code, 'monime_pending');
    assert.equal((await settle(row, { session: 'wrong' })).status, 'processing');
    assert.equal((await settle(row, { currency: 'USD' })).status, 'processing');
    assert.equal((await settle(row, { amount: 9999 })).status, 'processing');
    assert.equal((await terminal(row)).status, 'processing');
    assert.equal(Number(await scalar('SELECT amount_paid_sle FROM bookings WHERE id=$1', [target])), 0);
    const applied = await settle(row);
    assert.equal(applied.status, 'completed');
    assert.equal((await settle(row)).receipt_id, applied.receipt_id);
    assert.equal((await terminal(row)).status, 'completed');
    assert.equal(Number(await scalar('SELECT amount_paid_sle FROM bookings WHERE id=$1', [target])), 100);
    assert.equal(await scalar('SELECT count(*)::int FROM payment_receipts WHERE reference=$1', [row.ref]), 1);
    assert.equal(await scalar("SELECT count(*)::int FROM queued_jobs WHERE kind='send_monime_receipt' AND job_data->>'receipt_id'=$1", [applied.receipt_id]), 1);
    await db.exec('SET ROLE authenticated');
    try {
      assert.equal((await db.query('DELETE FROM payments WHERE monime_payment_id=$1', [row.id])).affectedRows, 0);
    } finally { await db.exec('RESET ROLE'); }
  });

  await t.test('late settlement after an alternate payment is held for reconciliation', async () => {
    const target = await newBooking();
    const row = await attempt('booking', target);
    assert.equal((await terminal(row)).retryable, true);
    assert.equal((await scalar('SELECT pay_booking_from_wallet($1,100)', [target])).success, true);
    assert.equal((await settle(row)).status, 'processing');
    assert.equal(await scalar('SELECT settlement_error FROM monime_payments WHERE id=$1', [row.id]), 'obligation_balance_changed');
    assert.equal(await scalar('SELECT count(*)::int FROM payments WHERE monime_payment_id=$1', [row.id]), 0);
  });

  await t.test('rolls back after a receipt failure and safely applies on recovery', async () => {
    const row = await attempt('wallet_topup', null, null, 25.75);
    await db.exec('ALTER TABLE payment_receipts ADD CONSTRAINT temporary_receipt_failure CHECK (amount_sle <> 25.75)');
    await assert.rejects(settle(row), /temporary_receipt_failure/);
    assert.equal(await scalar('SELECT count(*)::int FROM wallet_transactions WHERE monime_payment_id=$1', [row.id]), 0);
    assert.equal(await scalar('SELECT ledger_verified_at FROM monime_payments WHERE id=$1', [row.id]), null);
    await db.exec('ALTER TABLE payment_receipts DROP CONSTRAINT temporary_receipt_failure');
    assert.equal((await settle(row)).status, 'completed');
    assert.equal(Number(await scalar('SELECT amount_sle FROM payment_receipts WHERE monime_payment_id=$1', [row.id])), 25.75);
    const duplicate = await attempt('wallet_topup', null, null, 25.75);
    assert.equal((await settle(duplicate, { providerId: `provider-${row.ref}` })).status, 'processing');
    assert.equal(await scalar('SELECT settlement_error FROM monime_payments WHERE id=$1', [duplicate.id]), 'provider_payment_already_claimed');
  });

  await t.test('settles matching finance and Smart Sort invoice IDs on their own ledgers', async () => {
    const id = randomUUID();
    await db.query("INSERT INTO invoices (id,user_id,total,amount_paid,status,invoice_number) VALUES ($1,$2,100.25,0,'sent','F-1')", [id, owner]);
    await db.query("INSERT INTO smart_sort_invoices VALUES ($1,$2,300,0.25,'sent')", [id, owner]);
    const finance = await attempt('invoice', id, 'finance', 100.25);
    const smartSort = await attempt('invoice', id, 'smart_sort', 299.75);
    assert.equal((await scalar('SELECT debit_wallet_for_smart_sort_invoice($1)', [id])).code, 'monime_pending');
    assert.equal((await settle(finance)).status, 'completed');
    assert.equal((await settle(smartSort)).status, 'completed');
    assert.equal(Number(await scalar('SELECT amount_paid_sle FROM smart_sort_invoices WHERE id=$1', [id])), 300);
    assert.equal(await scalar('SELECT count(*)::int FROM payment_receipts WHERE reference IN ($1,$2,\'F-1\')', [finance.ref, smartSort.ref]), 2);
  });

  await t.test('durable event IDs deduplicate deliveries and stale workers cannot close a re-claimed event', async () => {
    await db.exec(`INSERT INTO monime_webhook_unmatched (event_id,outcome) VALUES ('evt_1','completed'), ('evt_1','completed')
      ON CONFLICT (event_id) DO NOTHING`);
    const first = (await db.query('SELECT id,recovery_attempts FROM claim_monime_inbox(4)')).rows;
    assert.equal(first.length, 1);
    assert.equal((await db.query('SELECT * FROM claim_monime_inbox(4)')).rows.length, 0);
    await db.query('UPDATE monime_webhook_unmatched SET recovery_after=now() WHERE id=$1', [first[0].id]);
    const second = (await db.query('SELECT id,recovery_attempts FROM claim_monime_inbox(4)')).rows[0];
    assert.equal(second.recovery_attempts, first[0].recovery_attempts + 1);
    await db.query("SELECT finish_monime_inbox($1,$2,NULL,true,'stale')", [first[0].id, first[0].recovery_attempts]);
    assert.equal(await scalar('SELECT status FROM monime_webhook_unmatched WHERE id=$1', [first[0].id]), 'open');
    await db.query("SELECT finish_monime_inbox($1,$2,NULL,true,'verified')", [second.id, second.recovery_attempts]);
    assert.equal(await scalar('SELECT status FROM monime_webhook_unmatched WHERE id=$1', [second.id]), 'resolved');
  });
});
