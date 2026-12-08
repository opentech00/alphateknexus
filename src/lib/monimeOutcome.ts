export type PaymentPurpose = 'invoice' | 'wallet_topup' | 'subscription' | 'booking';
export type InvoiceSource = 'finance' | 'smart_sort';

export interface MonimeStatus {
  status: string;
  reference?: string;
  intent_id?: string;
  attempt_no?: number;
  attempts_remaining?: number;
  retry_eligible?: boolean;
  checkout_url?: string;
  receipt_id?: string;
  purpose?: PaymentPurpose;
  related_id?: string;
  kind?: string;
  amount?: number;
  failure_code?: string;
  failure_reason?: string;
  applied?: boolean;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function number(value: unknown): number | undefined {
  if (typeof value !== 'number' && !text(value)) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function integer(value: unknown): number | undefined {
  const parsed = number(value);
  return Number.isInteger(parsed) ? parsed : undefined;
}

export function checkoutUrl(value: unknown): string | undefined {
  try {
    const url = new URL(text(value) ?? '');
    if (url.protocol === 'https:') return url.href;
  } catch {
    // Unknown or missing URLs are never opened.
  }
}

export function readMonimeStatus(data: Record<string, unknown> | null | undefined): MonimeStatus {
  const purpose = data?.purpose;
  const status = text(data?.status)?.toLowerCase();
  return {
    status: status === 'canceled' ? 'cancelled' : status ?? 'pending',
    reference: text(data?.reference),
    intent_id: text(data?.intent_id),
    attempt_no: integer(data?.attempt_no),
    attempts_remaining: integer(data?.attempts_remaining),
    retry_eligible: typeof data?.retry_eligible === 'boolean' ? data.retry_eligible : undefined,
    checkout_url: checkoutUrl(data?.checkout_url),
    receipt_id: text(data?.receipt_id),
    purpose: purpose === 'invoice' || purpose === 'wallet_topup' || purpose === 'subscription' || purpose === 'booking' ? purpose : undefined,
    related_id: text(data?.related_id),
    kind: text(data?.kind),
    amount: number(data?.amount),
    failure_code: text(data?.failure_code),
    failure_reason: text(data?.failure_reason) ?? text(data?.reason),
    applied: typeof data?.applied === 'boolean' ? data.applied : undefined,
  };
}

function hasAttemptBudget(result: MonimeStatus) {
  return !!result.intent_id &&
    (result.attempt_no === 1 || result.attempt_no === 2 || result.attempt_no === 3) &&
    result.attempts_remaining !== undefined &&
    result.attempts_remaining >= 0 && result.attempts_remaining <= 3 - result.attempt_no &&
    typeof result.retry_eligible === 'boolean';
}

export function verifiedOutcome(result: MonimeStatus | null) {
  if (!result) return { phase: 'pending' } as const;
  if (result.status === 'completed' && result.applied === true && result.reference && result.purpose &&
    result.amount !== undefined && result.amount > 0) {
    return { phase: 'success' } as const;
  }
  if (!result.checkout_url && (result.status === 'failed' || result.status === 'cancelled' || result.status === 'expired')) {
    const remaining = hasAttemptBudget(result) ? result.attempts_remaining : undefined;
    return {
      phase: 'unsuccessful',
      remaining,
      canRetry: result.retry_eligible === true &&
        (remaining !== undefined ? remaining > 0 && result.attempt_no !== 3 : result.attempt_no === undefined),
      exhausted: remaining === 0 && result.attempt_no === 3 && result.retry_eligible === false,
    } as const;
  }
  return { phase: result.status === 'processing' || result.status === 'completed' ? 'processing' : 'pending' } as const;
}

export const WALLET_REDIRECT_SECONDS = 5;

export function shouldReturnToWallet(outcome: ReturnType<typeof verifiedOutcome>): boolean {
  return outcome.phase === 'success' || (outcome.phase === 'unsuccessful' && outcome.exhausted);
}

export function resolveWalletTab<T extends string>(tab: T, walletEnabled: boolean): T | 'bills' {
  return !walletEnabled && tab === 'wallet' ? 'bills' : tab;
}

export function shouldOpenCreatedCheckout(status: string) {
  return status === 'pending';
}

export function paymentPurposeLabel(purpose?: PaymentPurpose, kind?: string) {
  switch (purpose) {
    case 'wallet_topup': return 'Wallet top-up';
    case 'invoice': return 'Invoice payment';
    case 'subscription': return 'Subscription payment';
    case 'booking': return kind === 'deposit' ? 'Booking deposit' : kind === 'balance' ? 'Booking balance' : 'Booking payment';
    default: return 'Payment';
  }
}
