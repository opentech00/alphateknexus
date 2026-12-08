import { expect, test } from '@playwright/test';

const userId = '7071a600-89b4-4d55-9784-a65b9a2c68b1';
const receiptId = '9c557e22-e01c-4fa2-84ef-de00ea279126';
const invoiceId = '4efc6d63-20cf-4fc7-a555-fd69fc592501';
const checkoutHost = 'https://checkout.monime.invalid';
const apiHost = 'https://payment-test.supabase.invalid';
const productionOrigin = 'https://alphateknexus.vercel.app';
const user = {
  id: userId, aud: 'authenticated', role: 'authenticated', email: 'customer@example.invalid',
  app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z',
};
const cors = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': '*',
};

async function setUp(context, baseURL, { walletEnabled = true, blockPopups = false, simulateProductionOrigin = false } = {}) {
  const appOrigin = simulateProductionOrigin ? productionOrigin : baseURL;
  const attempts = [];
  const requests = [];
  const verifications = [];
  const unexpectedWrites = [];
  let credit = null;
  const receipt = {
    id: receiptId, user_id: userId, receipt_number: 'RCT-WEB-0001', purpose: walletEnabled ? 'wallet_topup' : 'invoice',
    amount_sle: 50, currency: 'SLE', payment_method: 'monime', paid_at: new Date().toISOString(),
    description: 'Test payment via Monime', email_sent: false,
  };
  await context.addInitScript(({ origin, actor, blocked }) => {
    if (location.origin !== origin) return;
    localStorage.setItem('sb-payment-test-auth-token', JSON.stringify({
      access_token: 'fixture-only', refresh_token: 'fixture-only', expires_at: Math.floor(Date.now() / 1000) + 3600,
      token_type: 'bearer', user: actor,
    }));
    if (blocked) window.open = () => null;
  }, { origin: appOrigin, actor: user, blocked: blockPopups });

  await context.routeWebSocket('**/*', socket => socket.close());
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === baseURL) return route.continue();
    if (simulateProductionOrigin && url.origin === productionOrigin) {
      // Exercise the same-tab production branch using only local Vite responses.
      const local = new URL(baseURL);
      local.pathname = url.pathname;
      local.search = url.search;
      const response = await context.request.get(local.href, { maxRedirects: 0 });
      return route.fulfill({ response });
    }
    if (url.origin === checkoutHost) {
      const current = attempts.find(attempt => attempt.reference === url.pathname.slice(1));
      if (!current) return route.fulfill({ status: 404 });
      const action = url.searchParams.get('action');
      if (action) {
        if (action === 'pay') current.status = 'processing';
        if (action === 'cancel') current.status = 'cancelled';
        const returnUrl = `${appOrigin}/payment-return?ref=${current.reference}&status=${action === 'cancel' ? 'cancelled' : 'success'}`;
        // Start a new browser navigation; Playwright routes only the first URL in an HTTP redirect chain.
        return route.fulfill({
          contentType: 'text/html',
          body: `<!doctype html><script>location.replace(${JSON.stringify(returnUrl)})</script>`,
        });
      }
      return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><title>Simulated hosted Monime</title><a href="?action=pay">Confirm test payment</a> <a href="?action=cancel">Cancel test payment</a> <a href="?action=unverified">Return without payment</a>',
      });
    }
    if (url.origin !== apiHost) return route.abort();
    const method = request.method();
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const send = (json, status = 200) => route.fulfill({
      status, headers: { ...cors, 'content-range': '0-0/0' }, json,
    });
    if (url.pathname === '/auth/v1/user') return send(user);
    if (url.pathname === '/functions/v1/create-monime-checkout') {
      const body = request.postDataJSON();
      requests.push(body);
      if (body.retry_reference && (attempts.at(-1)?.reference !== body.retry_reference
        || attempts.at(-1)?.status !== 'cancelled' || attempts.length === 3)) {
        return send({ error: 'Retry not allowed' }, 409);
      }
      const number = attempts.length + 1;
      const reference = `ATN-WEB-${number}`;
      const checkoutUrl = `${checkoutHost}/${reference}`;
      attempts.push({ reference, number, checkoutUrl, status: 'pending', purpose: body.purpose ?? attempts.at(-1)?.purpose });
      return send({ reference, checkoutUrl, status: 'pending' });
    }
    if (url.pathname === '/functions/v1/verify-monime-payment') {
      const { reference } = request.postDataJSON();
      verifications.push(reference);
      const attempt = attempts.find(item => item.reference === reference);
      if (!attempt) return send({ error: 'Unknown test reference' }, 404);
      return send({
        reference, status: attempt.status, applied: attempt.status === 'completed',
        purpose: attempt.purpose, kind: 'full', amount: 50,
        intent_id: 'intent-web', attempt_no: attempt.number, attempts_remaining: 3 - attempt.number,
        checkout_url: attempt.status === 'pending' ? attempt.checkoutUrl : undefined,
        retry_eligible: attempt.status === 'cancelled' && attempt.number < 3,
        receipt_id: attempt.status === 'completed' ? receiptId : undefined,
      });
    }
    if (url.pathname.startsWith('/rest/v1/')) {
      const accept = request.headers().accept;
      const single = accept?.includes('object');
      const table = url.pathname.split('/').at(-1);
      if (['POST', 'PATCH', 'DELETE', 'PUT'].includes(method) && table !== 'update_last_seen') {
        unexpectedWrites.push(`${method} ${table}`);
        return send({ error: 'Browser test only permits read-only ledger access' }, 405);
      }
      if (method === 'HEAD') return route.fulfill({ status: 200, headers: { ...cors, 'content-range': '*/0' } });
      if (table === 'profiles') return send({ ...user, full_name: 'Checkout Customer', is_verified: true, phone_verification_required: false });
      if (table === 'app_settings') return send({ wallet_enabled: walletEnabled, referral_enabled: false });
      if (table === 'wallet_transactions') return send(credit ? [credit] : []);
      if (table === 'invoices' && !walletEnabled) {
        return send([{ id: invoiceId, invoice_number: 'INV-WEB-01', status: credit ? 'paid' : 'sent', total: 50,
          amount_paid: credit ? 50 : 0, issue_date: '2026-01-01', due_date: '2026-01-31' }]);
      }
      if (table === 'monime_payments') {
        return send(attempts.map(({ reference, number, status, purpose }) => ({
          id: reference, reference, status, amount_sle: 50, purpose, kind: 'full',
          created_at: new Date().toISOString(), attempt_no: number,
          provider_completed_at: ['processing', 'completed'].includes(status) ? new Date().toISOString() : null,
          ledger_verified_at: status === 'completed' ? new Date().toISOString() : null,
          settled_receipt_id: status === 'completed' ? receiptId : null,
        })).filter(row => !url.searchParams.has('status') || row.status !== 'completed'));
      }
      if (table === 'payment_receipts') {
        return send(credit ? (url.searchParams.has('id') ? { ...receipt, reference: credit.reference } : [{ ...receipt, reference: credit.reference }]) : []);
      }
      return send(single ? null : []);
    }
    return send({});
  });

  return {
    attempts, requests, verifications, unexpectedWrites,
    apply() {
      const attempt = attempts.at(-1);
      expect(attempt.status).toBe('processing');
      if (!credit) {
        credit = { id: receiptId, reference: attempt.reference, type: 'topup', status: 'completed',
          method: 'monime', description: 'Wallet top-up via Monime', amount_sle: 50, created_at: new Date().toISOString() };
      }
      attempt.status = 'completed';
    },
  };
}

async function prepareTopup(page, origin = '') {
  await page.goto(`${origin}/?page=payments`);
  await page.getByRole('button', { name: 'Top Up', exact: true }).click();
  await page.getByPlaceholder('0.00').fill('50');
  return page.getByRole('button', { name: 'Pay with Monime' });
}

async function withPopup(page, button, action) {
  const [popup] = await Promise.all([page.waitForEvent('popup', { timeout: 15_000 }), button.click()]);
  await popup.getByRole('link', { name: action }).click();
}

test('hosted web checkout waits for ledger application, then opens Wallet and makes the receipt available', async ({ context, page, baseURL }) => {
  const gateway = await setUp(context, baseURL);
  await withPopup(page, await prepareTopup(page), 'Confirm test payment');
  await expect(page.getByRole('heading', { name: 'Payment processing' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  await expect(page.getByRole('timer')).toHaveCount(0);
  expect(gateway.requests).toHaveLength(1);
  expect(gateway.requests[0]).toMatchObject({ amount: 50, purpose: 'wallet_topup', topup_order_id: expect.any(String) });
  gateway.apply();
  await page.getByRole('button', { name: 'Check again' }).click();
  await expect(page.getByRole('heading', { name: 'Payment applied' })).toBeVisible();
  await expect(page.getByRole('timer')).toHaveText(/Opening Payments → Wallet in [1-5] seconds/);
  await expect(page.getByRole('link', { name: 'View receipt' })).toBeVisible();
  await expect(page.getByText('Available Balance')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(/SLE\s*50\.00/).first()).toBeVisible();
  await page.getByRole('button', { name: 'View Monime checkout history' }).click();
  await expect(page.getByText('Applied ·', { exact: false })).toBeVisible();
  await page.getByRole('link', { name: 'View receipt' }).click();
  await expect(page.getByText('RCT-WEB-0001', { exact: true })).toBeVisible();
  expect(gateway.unexpectedWrites).toEqual([]);
});

test('blocked popup falls back to the same tab; a browser success hint does not allow retry or credit', async ({ context, page, baseURL }) => {
  const gateway = await setUp(context, baseURL, { blockPopups: true });
  await (await prepareTopup(page)).click();
  await page.getByRole('link', { name: 'Open in this tab' }).click();
  await page.getByRole('link', { name: 'Return without payment' }).click();
  await page.waitForURL(/status=success/);
  await expect(page.getByRole('heading', { name: 'Still confirming payment' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reopen secure checkout' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  await expect(page.getByRole('timer')).toHaveCount(0);
  const beforeReload = gateway.verifications.length;
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Still confirming payment' })).toBeVisible();
  await expect.poll(() => gateway.verifications.length).toBeGreaterThan(beforeReload);
  expect(new Set(gateway.verifications)).toEqual(new Set(['ATN-WEB-1']));
  expect(gateway.requests).toHaveLength(1);
  expect(gateway.unexpectedWrites).toEqual([]);
});

test('confirmed cancellation offers only two explicit retries and routes to Wallet without a credit', async ({ context, page, baseURL }) => {
  const gateway = await setUp(context, baseURL);
  await withPopup(page, await prepareTopup(page), 'Cancel test payment');
  for (const remaining of [2, 1]) {
    await expect(page.getByText(new RegExp(`${remaining} attempts? remaining`))).toBeVisible();
    await expect(page.getByRole('timer')).toHaveCount(0);
    await withPopup(page, page.getByRole('button', { name: 'Try again' }), 'Cancel test payment');
  }
  await expect(page.getByText('No retries left.', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Contact support' })).toBeVisible();
  await expect(page.getByRole('timer')).toHaveText(/Opening Payments → Wallet in [1-5] seconds/);
  await expect(page.getByText('Available Balance')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(/SLE\s*0\.00/).first()).toBeVisible();
  expect(gateway.requests.slice(1)).toEqual([{ retry_reference: 'ATN-WEB-1' }, { retry_reference: 'ATN-WEB-2' }]);
  expect(gateway.unexpectedWrites).toEqual([]);
});

test('a finance invoice refreshes after payment and falls back to Invoices when Wallet is disabled', async ({ context, page, baseURL }) => {
  const gateway = await setUp(context, baseURL, { walletEnabled: false });
  await page.goto('/?page=payments');
  await expect(page.getByText('INV-WEB-01', { exact: true })).toBeVisible();
  await withPopup(page, page.getByRole('button', { name: 'Pay with Monime' }), 'Confirm test payment');
  await expect(page.getByRole('heading', { name: 'Payment processing' })).toBeVisible();
  expect(gateway.requests).toEqual([expect.objectContaining({ purpose: 'invoice', invoice_source: 'finance', related_id: invoiceId })]);
  gateway.apply();
  await page.getByRole('button', { name: 'Check again' }).click();
  await expect(page.getByRole('timer')).toHaveText(/Opening Payments → Invoices/);
  await page.getByRole('button', { name: 'Go to Payments now' }).click();
  await expect(page.getByRole('button', { name: 'Bills' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'Wallet', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Pay with Monime' })).toHaveCount(0);
  await page.getByRole('tab', { name: 'paid', exact: true }).click();
  await expect(page.getByText('INV-WEB-01', { exact: true })).toBeVisible();
  expect(gateway.unexpectedWrites).toEqual([]);
});

test('production-style desktop uses the same tab for the hosted checkout and return', async ({ context, page, baseURL }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop-web', 'Mobile web uses the checkout host or its fallback.');
  const gateway = await setUp(context, baseURL, { simulateProductionOrigin: true });
  await (await prepareTopup(page, productionOrigin)).click();
  await expect(page).toHaveURL(`${checkoutHost}/ATN-WEB-1`);
  expect(context.pages()).toEqual([page]);
  await page.getByRole('link', { name: 'Confirm test payment' }).click();
  await expect(page.getByRole('heading', { name: 'Payment processing' })).toBeVisible();
  gateway.apply();
  await page.getByRole('button', { name: 'Check again' }).click();
  await page.getByRole('button', { name: 'Go to Wallet now' }).click();
  await expect(page.getByText('Available Balance')).toBeVisible();
  expect(gateway.unexpectedWrites).toEqual([]);
});
