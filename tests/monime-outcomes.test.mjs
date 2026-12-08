import assert from 'node:assert/strict';
import test from 'node:test';
import {
  readMonimeStatus, resolveWalletTab, shouldOpenCreatedCheckout,
  shouldReturnToWallet, verifiedOutcome, WALLET_REDIRECT_SECONDS,
} from '../src/lib/monimeOutcome.ts';
import { parsePaymentReturnHref, paymentReturnHref, receiptHref } from '../src/lib/paymentReturn.ts';

const classify = data => verifiedOutcome(readMonimeStatus(data));
const budget = { intent_id: 'intent', attempt_no: 1, attempts_remaining: 2, retry_eligible: false };

test('browser success, failure and cancellation parameters do not decide the result', () => {
  for (const status of ['completed', 'failed', 'cancelled']) {
    const url = `https://example.test${paymentReturnHref('ref&safe', status)}`;
    assert.equal(parsePaymentReturnHref(url).ref, 'ref&safe');
    assert.equal(verifiedOutcome(null).phase, 'pending');
    assert.equal(shouldReturnToWallet(verifiedOutcome(null)), false);
  }
});

test('pending, resumable and processing outcomes never show retry or auto-route', () => {
  for (const status of ['pending', 'processing', 'completed']) {
    const outcome = classify({ ...budget, status, retry_eligible: true, applied: false });
    assert.equal(outcome.phase, status === 'pending' ? 'pending' : 'processing');
    assert.equal(outcome.canRetry, undefined);
    assert.equal(shouldReturnToWallet(outcome), false);
  }
  const payable = classify({ ...budget, status: 'failed', retry_eligible: true, checkout_url: 'https://checkout.example.test' });
  assert.equal(payable.phase, 'pending');
  assert.equal(shouldOpenCreatedCheckout('processing'), false);
});

test('only two explicit retries; both terminal redirects select Wallet with a disabled fallback', () => {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const outcome = classify({ ...budget, status: 'expired', attempt_no: attempt,
      attempts_remaining: 3 - attempt, retry_eligible: attempt < 3 });
    assert.deepEqual(outcome, { phase: 'unsuccessful', remaining: 3 - attempt, canRetry: attempt < 3, exhausted: attempt === 3 });
    assert.equal(shouldReturnToWallet(outcome), attempt === 3);
  }
  const exhausted = classify({ ...budget, status: 'cancelled', attempt_no: 3, attempts_remaining: 0 });
  const applied = classify({ status: 'completed', applied: true, reference: 'ref', purpose: 'booking', amount: '30.25' });
  for (const outcome of [applied, exhausted]) {
    assert.equal(shouldReturnToWallet(outcome), true);
    assert.equal(resolveWalletTab('wallet', true), 'wallet');
    assert.equal(resolveWalletTab('wallet', false), 'bills');
  }
  assert.equal(WALLET_REDIRECT_SECONDS, 5);
  assert.equal(classify({ status: 'completed', reference: 'ref', purpose: 'booking', amount: 30 }).phase, 'processing');
});

test('web, hash and native return links keep the reference and receipt links target Payments', () => {
  for (const url of [
    'https://example.test/payment-return?ref=abc',
    'https://example.test/#/payment-return?ref=abc',
    'https://example.test/?page=payment-return&ref=abc',
    'alphateknexus://app/payment-return?ref=abc',
  ]) {
    assert.deepEqual(parsePaymentReturnHref(url), { kind: 'payment-return', ref: 'abc', status: '' });
  }
  assert.equal(receiptHref('receipt-id'), '/?page=payments&receipt=receipt-id');
  assert.equal(resolveWalletTab('receipts', false), 'receipts');
});
