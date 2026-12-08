import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, ShieldCheck, X } from 'lucide-react';
import {
  CHECKOUT_CLOSE_EVENT,
  CHECKOUT_OPEN_EVENT,
  CHECKOUT_RETURN_ACK,
  allowedCheckoutOrigins,
  emitCheckoutClose,
  isCheckoutReturnMessage,
  openPaymentReturnInPlace,
  type CheckoutOpenDetail,
} from '../../lib/checkoutBridge';

export function MonimeCheckoutHost() {
  const [session, setSession] = useState<CheckoutOpenDetail | null>(null);
  const returned = useRef(false);

  const stayInApp = useCallback(() => {
    if (!session || returned.current) return;
    returned.current = true;
    emitCheckoutClose();
    openPaymentReturnInPlace({ ref: session.reference, status: '' });
  }, [session]);

  const openCheckout = () => {
    if (!session) return;
    try {
      const popup = window.open(session.checkoutUrl, 'atn-monime-checkout');
      if (popup) setSession({ ...session, popup });
    } catch {
      /* the same-tab fallback remains available */
    }
  };

  useEffect(() => {
    const onOpen = (event: Event) => {
      const detail = (event as CustomEvent<CheckoutOpenDetail>).detail;
      if (detail?.reference && detail.checkoutUrl) {
        returned.current = false;
        setSession(detail);
      }
    };
    const onClose = () => setSession(null);
    window.addEventListener(CHECKOUT_OPEN_EVENT, onOpen);
    window.addEventListener(CHECKOUT_CLOSE_EVENT, onClose);
    return () => {
      window.removeEventListener(CHECKOUT_OPEN_EVENT, onOpen);
      window.removeEventListener(CHECKOUT_CLOSE_EVENT, onClose);
    };
  }, []);

  useEffect(() => {
    if (!session) return;
    const allowed = new Set(allowedCheckoutOrigins());
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') stayInApp();
    };
    const onMessage = (event: MessageEvent) => {
      if (!session.popup || event.source !== session.popup || !allowed.has(event.origin) ||
        !isCheckoutReturnMessage(event.data) || event.data.ref !== session.reference) return;
      session.popup.postMessage({ type: CHECKOUT_RETURN_ACK, ref: session.reference }, event.origin);
      stayInApp();
    };
    window.addEventListener('message', onMessage);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('message', onMessage);
      window.removeEventListener('keydown', onKey);
    };
  }, [session, stayInApp]);

  useEffect(() => {
    if (!session?.popup) return;
    const timer = window.setInterval(() => {
      try {
        if (session.popup?.closed) stayInApp();
      } catch {
        /* ignore */
      }
    }, 400);
    return () => window.clearInterval(timer);
  }, [session, stayInApp]);

  if (!session) return null;

  return (
    <div className="fixed inset-0 z-[200] flex items-end sm:items-center justify-center bg-slate-900/50 px-4 py-6">
      <div role="dialog" aria-modal="true" aria-labelledby="monime-checkout-title"
        className="w-full max-w-md bg-white rounded-3xl shadow-2xl p-6 sm:p-8 relative animate-slideUp">
        <button
          type="button"
          onClick={stayInApp}
          className="absolute top-4 right-4 p-2 rounded-full text-slate-400 hover:text-slate-700 hover:bg-slate-100"
          aria-label="Close checkout dialog and check payment"
          autoFocus
        >
          <X className="w-5 h-5" />
        </button>
        <div className="flex items-center gap-2 text-emerald-700 text-xs font-semibold uppercase tracking-wide mb-4">
          <ShieldCheck className="w-4 h-4" />
          Secure Monime checkout
        </div>
        <h2 id="monime-checkout-title" className="text-xl font-bold text-slate-900">Finish payment in the secure window</h2>
        <p className="mt-3 text-sm text-slate-500 leading-relaxed">
          {session.popup
            ? 'AlphaTek Nexus stays open while you pay. Come back here to check if the payment was applied.'
            : 'The secure window didn’t open. Open the same checkout below or check this payment’s status.'}
        </p>
        <p className="mt-3 text-xs text-slate-400 font-mono break-all">{session.reference}</p>
        <div role="status" className="mt-6 flex items-center gap-2 text-sm text-slate-500">
          <Loader2 aria-hidden="true" className="w-4 h-4 motion-safe:animate-spin text-emerald-600" />
          Waiting for Monime…
        </div>
        <div className="mt-6 grid gap-3">
          <button type="button" onClick={openCheckout}
            className="min-h-[48px] px-5 py-3 bg-emerald-600 text-white font-semibold rounded-xl text-center hover:bg-emerald-700"
          >
            {session.popup ? 'Reopen checkout' : 'Open secure checkout'}
          </button>
          {!session.popup && (
            <a href={session.checkoutUrl} className="min-h-[48px] px-5 py-3 text-center text-sm font-semibold text-emerald-800 underline">
              Open in this tab
            </a>
          )}
          <button
            type="button"
            onClick={stayInApp}
            className="min-h-[48px] px-5 py-3 bg-slate-100 text-slate-700 font-semibold rounded-xl hover:bg-slate-200"
          >
            Check payment status
          </button>
        </div>
      </div>
    </div>
  );
}
