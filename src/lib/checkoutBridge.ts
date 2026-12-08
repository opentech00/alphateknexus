import { PRODUCTION_HTTPS_ORIGIN } from './site';
import { parsePaymentReturnLocation, paymentReturnHref, type PaymentReturnLink } from './paymentReturn';

export const CHECKOUT_RETURN_MESSAGE = 'atn-monime-return';
export const CHECKOUT_RETURN_ACK = 'atn-monime-return-ack';
export const CHECKOUT_OPEN_EVENT = 'atn-checkout-open';
export const CHECKOUT_CLOSE_EVENT = 'atn-checkout-close';
export const PAYMENT_RETURN_EVENT = 'atn-payment-return';

export type CheckoutOpenDetail = {
  reference: string;
  checkoutUrl: string;
  popup?: Window | null;
};

export type CheckoutReturnMessage = {
  type: typeof CHECKOUT_RETURN_MESSAGE;
  ref: string;
  status: string;
};

export function allowedCheckoutOrigins(): string[] {
  const origins = new Set<string>([PRODUCTION_HTTPS_ORIGIN]);
  if (typeof window !== 'undefined' && window.location.origin) {
    origins.add(window.location.origin);
  }
  return [...origins];
}

export function isCheckoutReturnMessage(data: unknown): data is CheckoutReturnMessage {
  if (!data || typeof data !== 'object') return false;
  const value = data as Record<string, unknown>;
  return value.type === CHECKOUT_RETURN_MESSAGE && typeof value.ref === 'string' && typeof value.status === 'string';
}

export function emitCheckoutOpen(detail: CheckoutOpenDetail) {
  window.dispatchEvent(new CustomEvent(CHECKOUT_OPEN_EVENT, { detail }));
}

export function emitCheckoutClose() {
  window.dispatchEvent(new Event(CHECKOUT_CLOSE_EVENT));
}

export function openPaymentReturnInPlace(link: Pick<PaymentReturnLink, 'ref' | 'status'>) {
  const href = paymentReturnHref(link.ref, link.status);
  if (parsePaymentReturnLocation()?.kind === 'payment-return') window.history.replaceState({}, '', href);
  else window.history.pushState({}, '', href);
  window.dispatchEvent(new CustomEvent(PAYMENT_RETURN_EVENT, { detail: link }));
}

export function notifyOpenerOfCheckoutReturn(ref: string, status: string): (() => void) | undefined {
  const opener = window.opener as Window | null;
  if (!opener || opener.closed || !ref) return;
  const acknowledge = (event: MessageEvent) => {
    if (event.source === opener && event.data?.type === CHECKOUT_RETURN_ACK && event.data?.ref === ref) {
      window.close();
    }
  };
  window.addEventListener('message', acknowledge);
  const payload: CheckoutReturnMessage = { type: CHECKOUT_RETURN_MESSAGE, ref, status };
  // The opener can be an installed or preview app. The receiving host checks window,
  // origin and reference; this is only a signal to verify, never a payment outcome.
  try {
    opener.postMessage(payload, '*');
  } catch {
    /* ignore */
  }
  return () => window.removeEventListener('message', acknowledge);
}
