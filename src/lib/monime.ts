import { Capacitor } from '@capacitor/core';
import type { SupabaseClient } from '@supabase/supabase-js';
import { emitCheckoutOpen, openPaymentReturnInPlace } from './checkoutBridge';
import { PRODUCTION_HTTPS_ORIGIN } from './site';
import { shouldKeepCheckoutShell } from './pwa';
import { supabase } from './supabase';
import { isCompactViewport } from './viewport';
import {
  checkoutUrl, readMonimeStatus, shouldOpenCreatedCheckout,
  type InvoiceSource, type MonimeStatus, type PaymentPurpose,
} from './monimeOutcome';
import { attachWalletTopupReference, reserveWalletTopupOrderAcrossTabs } from './walletTopupOrder';

export type { PaymentPurpose } from './monimeOutcome';

export interface MonimePayment {
  id: string;
  checkout_session_id: string | null;
  payment_id: string | null;
  reference: string;
  amount_sle: number;
  status: string;
  purpose: PaymentPurpose;
  related_id: string | null;
  checkout_url: string | null;
  paid_at: string | null;
  created_at: string;
}

export type PayMode = 'full' | 'deposit';

export interface CreateCheckoutResult extends MonimeStatus {
  reference: string;
  checkoutUrl?: string;
}

export interface MonimeReturnContext {
  reference: string;
  purpose: PaymentPurpose;
  relatedId?: string;
  nextPage?: string;
  amount?: number;
  mode?: PayMode;
}

export async function invokeFunction<T = any>(
  name: string,
  body: Record<string, unknown>,
  client: SupabaseClient = supabase,
): Promise<T> {
  const { data, error } = await client.functions.invoke(name, { body });
  if (error) {
    let message = error.message || 'Request failed';
    const ctx = (error as { context?: Response }).context;
    if (ctx && typeof ctx.json === 'function') {
      try {
        const parsed = await ctx.json();
        if (parsed?.error) message = parsed.error;
      } catch {
        /* keep default message */
      }
    }
    throw new Error(message);
  }
  if (data?.error) throw new Error(data.error);
  return data as T;
}

const RETURN_KEY = 'atn_monime_return';

export function rememberMonimeReturn(ctx: MonimeReturnContext) {
  try {
    sessionStorage.setItem(RETURN_KEY, JSON.stringify(ctx));
  } catch {
    /* ignore */
  }
}

export function readMonimeReturn(): MonimeReturnContext | null {
  try {
    const raw = sessionStorage.getItem(RETURN_KEY);
    return raw ? JSON.parse(raw) as MonimeReturnContext : null;
  } catch {
    return null;
  }
}

export function clearMonimeReturn(reference?: string) {
  if (reference && readMonimeReturn()?.reference !== reference) return;
  try {
    sessionStorage.removeItem(RETURN_KEY);
  } catch {
    /* ignore */
  }
}

function destinationForPurpose(purpose: PaymentPurpose, nextPage?: string): string {
  if (nextPage) return nextPage;
  if (purpose === 'booking') return 'bookings';
  if (purpose === 'invoice') return 'billing';
  if (purpose === 'wallet_topup') return 'payments';
  return 'home';
}

export function nextPageForMonime(purpose: PaymentPurpose, nextPage?: string): string {
  return destinationForPurpose(purpose, nextPage);
}

/**
 * Creates a Monime checkout session. For bookings and invoices the server charges the
 * amount due from the ledger; `amount` is only used for wallet top-ups.
 */
async function createMonimeCheckout(
  amount: number,
  purpose: PaymentPurpose,
  relatedId?: string,
  reference?: string,
  mode: PayMode = 'full',
  options?: { invoiceSource?: InvoiceSource; topupOrderId?: string },
): Promise<CreateCheckoutResult> {
  return requestCheckout({
    amount,
    purpose,
    related_id: relatedId || null,
    reference: reference || null,
    mode,
    app_origin: window.location.origin,
    ...(options?.invoiceSource ? { invoice_source: options.invoiceSource } : {}),
    ...(options?.topupOrderId ? { topup_order_id: options.topupOrderId } : {}),
  });
}

async function requestCheckout(body: Record<string, unknown>, fallbackReference?: string): Promise<CreateCheckoutResult> {
  const data = await invokeFunction<Record<string, unknown>>('create-monime-checkout', body);
  const result = readMonimeStatus(data);
  const reference = result.reference ?? fallbackReference;
  if (!reference) throw new Error('We could not confirm that checkout opened. Check your Payments history before starting another payment.');
  return { ...result, reference, checkoutUrl: checkoutUrl(data?.checkoutUrl) };
}

export function openMonimeCheckout(url: string, reference: string, stayInApp = false) {
  const onLiveProduction = window.location.origin === PRODUCTION_HTTPS_ORIGIN;
  // Stay on the page that is already working. A phone, an installed app, or any
  // non-production origin must not be sent to the production cancel URL.
  const keepShell = Capacitor.isNativePlatform()
    || shouldKeepCheckoutShell()
    || isCompactViewport()
    || !onLiveProduction;
  if (keepShell || stayInApp) {
    let popup: Window | null = null;
    try { popup = window.open(url, 'atn-monime-checkout'); } catch { /* use the sheet action below */ }
    emitCheckoutOpen({ reference, checkoutUrl: url, popup });
    return;
  }
  window.location.assign(url);
}

/**
 * Creates a checkout session and opens Monime.
 * Phones and any origin other than production keep this app open. Desktop production
 * navigates in the same tab. A blocked popup stays on the in-app checkout sheet.
 */
const starting = new Map<string, Promise<void>>();

export function startMonimePayment(
  amount: number,
  purpose: PaymentPurpose,
  relatedId?: string,
  reference?: string,
  options?: { nextPage?: string; mode?: PayMode; invoiceSource?: InvoiceSource; walletUserId?: string },
): Promise<void> {
  const mode = options?.mode ?? 'full';
  const key = JSON.stringify([purpose, relatedId, options?.invoiceSource, mode, options?.walletUserId, purpose === 'wallet_topup' ? Math.round(amount * 100) : null]);
  const inFlight = starting.get(key);
  if (inFlight) return inFlight;
  const run = (async () => {
    const walletUser = options?.walletUserId;
    if (purpose === 'wallet_topup' && !walletUser) throw new Error('Sign in before topping up your wallet.');
    const topup = purpose === 'wallet_topup' && walletUser ? await reserveWalletTopupOrderAcrossTabs(walletUser, amount) : undefined;
    if (topup?.reference) {
      openPaymentReturnInPlace({ ref: topup.reference, status: '' });
      return;
    }
    const result = await createMonimeCheckout(amount, purpose, relatedId, reference, mode, {
      invoiceSource: options?.invoiceSource,
      topupOrderId: topup?.id,
    });
    if (topup && walletUser) attachWalletTopupReference(walletUser, amount, topup.id, result.reference);
    rememberMonimeReturn({
      reference: result.reference,
      purpose,
      relatedId,
      nextPage: options?.nextPage,
      amount: result.amount,
      mode,
    });
    if (result.checkoutUrl && shouldOpenCreatedCheckout(result.status)) {
      openMonimeCheckout(result.checkoutUrl, result.reference);
    } else {
      openPaymentReturnInPlace({ ref: result.reference, status: '' });
    }
  })().finally(() => starting.delete(key));
  starting.set(key, run);
  return run;
}

/** Only called by the explicit Retry action after verification. */
export function retryMonimePayment(reference: string): Promise<CreateCheckoutResult> {
  return requestCheckout({ retry_reference: reference }, reference);
}

// Legacy verification can report provider completion even if the credit write failed.
// In that case require the corresponding owner-visible ledger credit before showing success.
async function hasLegacyLedgerCredit(reference: string, purpose: PaymentPurpose, userId: string) {
  const tables = purpose === 'wallet_topup'
    ? [{ name: 'wallet_transactions', status: 'completed' }]
    : purpose === 'booking'
      ? [{ name: 'payments', status: 'confirmed' }]
      : purpose === 'invoice'
        ? [{ name: 'payments', status: 'confirmed' }, { name: 'smart_sort_payments', status: 'confirmed' }]
        : [];
  const results = await Promise.all(tables.map(({ name, status }) => supabase.from(name)
    .select('id').eq('user_id', userId).eq('reference', reference).eq('method', 'monime').eq('status', status).limit(1)));
  return results.some(({ data, error }) => !error && !!data?.length);
}

export async function verifyMonimePayment(reference: string, userId: string): Promise<MonimeStatus> {
  const data = await invokeFunction<Record<string, unknown>>('verify-monime-payment', { reference });
  const result = readMonimeStatus(data);
  if (result.status === 'completed' && result.applied === undefined && !result.intent_id && result.purpose) {
    result.applied = await hasLegacyLedgerCredit(result.reference ?? reference, result.purpose, userId);
    if (result.applied && !result.receipt_id) {
      const { data: receipt } = await supabase.from('payment_receipts').select('id')
        .eq('user_id', userId).eq('reference', result.reference ?? reference).limit(1).maybeSingle();
      result.receipt_id = receipt?.id;
    }
  }
  return { ...result, reference: result.reference ?? reference };
}
