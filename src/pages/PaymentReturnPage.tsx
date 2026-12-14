import { useCallback, useEffect, useRef, useState } from 'react';
import { MonimeOutcomeStatus } from '../components/checkout/PaymentOutcome';
import { emitCheckoutClose } from '../lib/checkoutBridge';
import {
  clearMonimeReturn, nextPageForMonime, openMonimeCheckout, readMonimeReturn, rememberMonimeReturn,
  retryMonimePayment, verifyMonimePayment,
} from '../lib/monime';
import { shouldOpenCreatedCheckout, shouldReturnToWallet, verifiedOutcome, WALLET_REDIRECT_SECONDS, type MonimeStatus } from '../lib/monimeOutcome';
import { paymentReturnHref, receiptHref } from '../lib/paymentReturn';
import { reconcileWalletTopupOrder } from '../lib/walletTopupOrder';
import { rememberWalletTopupResult } from '../lib/walletResult';
import { useFeatureFlags } from '../hooks/useFeatureFlags';

const button = 'min-h-[48px] rounded-xl px-5 py-3 text-sm font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-600 disabled:opacity-60';
const primary = `${button} bg-emerald-700 text-white hover:bg-emerald-800`;
const secondary = `${button} border border-slate-200 text-slate-800 hover:bg-slate-50`;

export function PaymentReturnPage({ reference, userId, onNavigate }: {
  reference: string;
  userId: string;
  onNavigate: (page: string) => void;
}) {
  const { wallet_enabled } = useFeatureFlags();
  const [stored] = useState(() => {
    const ctx = readMonimeReturn();
    return ctx?.reference === reference ? ctx : null;
  });
  const current = useRef(reference);
  const mounted = useRef(false);
  const retryLock = useRef(false);
  const [result, setResult] = useState<MonimeStatus | null>(null);
  const [checking, setChecking] = useState(!!reference);
  const [error, setError] = useState('');
  const [retrying, setRetrying] = useState(false);
  const [checkRun, setCheckRun] = useState(0);
  const [seconds, setSeconds] = useState(WALLET_REDIRECT_SECONDS);

  const changeReference = useCallback((ref: string) => {
    if (ref === current.current) return;
    const ctx = readMonimeReturn();
    if (ctx?.reference === current.current) rememberMonimeReturn({ ...ctx, reference: ref });
    current.current = ref;
    window.history.replaceState({}, '', paymentReturnHref(ref));
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!reference) return;
    let active = true;
    let timer: number | undefined;
    let checks = 0;
    const check = async () => {
      const previous = current.current;
      try {
        const verified = await verifyMonimePayment(previous, userId);
        if (!active) return;
        const next = verified.reference ?? previous;
        const outcome = verifiedOutcome(verified);
        if (verified.purpose === 'wallet_topup' && verified.amount !== undefined) {
          reconcileWalletTopupOrder(userId, verified.amount, previous, next, shouldReturnToWallet(outcome));
        }
        changeReference(next);
        setResult(verified);
        setError('');
        if (outcome.phase === 'success' || outcome.phase === 'unsuccessful') {
          emitCheckoutClose();
          return;
        }
      } catch {
        if (!active) return;
        setError('We couldn’t verify the latest status. Your payment may still complete.');
      } finally {
        if (active) setChecking(false);
      }
      if (active && ++checks < 20) timer = window.setTimeout(() => { void check(); }, 4000);
    };
    void check();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [reference, userId, checkRun, changeReference]);

  const outcome = verifiedOutcome(result);
  const autoRoute = shouldReturnToWallet(outcome);
  const target = wallet_enabled ? 'Payments → Wallet' : 'Payments → Invoices';
  const leave = useCallback((page: string) => {
    emitCheckoutClose();
    clearMonimeReturn(current.current);
    onNavigate(page);
  }, [onNavigate]);
  const goToPayments = useCallback(() => {
    if ((result?.purpose ?? stored?.purpose) === 'wallet_topup' && current.current) {
      rememberWalletTopupResult(current.current);
    }
    leave(wallet_enabled ? 'payments' : 'payments');
  }, [leave, result?.purpose, stored?.purpose, wallet_enabled]);

  useEffect(() => {
    if (!autoRoute) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) setSeconds(n => Math.max(0, n - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [autoRoute]);

  useEffect(() => {
    if (autoRoute && seconds === 0) goToPayments();
  }, [autoRoute, seconds, goToPayments]);

  const checkAgain = () => {
    if (retryLock.current || !current.current) return;
    setChecking(true);
    setError('');
    setResult(null);
    setCheckRun(n => n + 1);
  };

  const retry = async () => {
    if (retryLock.current || outcome.phase !== 'unsuccessful' || !outcome.canRetry || error) return;
    retryLock.current = true;
    setRetrying(true);
    try {
      const previous = current.current;
      const next = await retryMonimePayment(previous);
      if (!mounted.current) return;
      if (result?.purpose === 'wallet_topup' && result.amount !== undefined) {
        reconcileWalletTopupOrder(userId, result.amount, previous, next.reference, false);
      }
      changeReference(next.reference);
      if (next.checkoutUrl && shouldOpenCreatedCheckout(next.status)) {
        openMonimeCheckout(next.checkoutUrl, next.reference, true);
      }
    } catch {
      // The server might have accepted Retry; verification must resolve the latest attempt.
    } finally {
      retryLock.current = false;
      if (mounted.current) {
        setRetrying(false);
        checkAgain();
      }
    }
  };

  const displayRef = result?.reference ?? current.current;
  const back = () => leave(nextPageForMonime(result?.purpose ?? stored?.purpose ?? 'wallet_topup', stored?.nextPage));

  return (
    <main className="min-h-screen flex items-center justify-center px-4 py-8 sm:py-16 bg-slate-50">
      <div className="text-center max-w-md w-full bg-white border border-slate-200 rounded-3xl p-6 sm:p-8 shadow-sm">
        <MonimeOutcomeStatus reference={displayRef} result={result} checking={checking} error={error} />
        {autoRoute && (
          <p role="timer" className="mt-5 text-sm text-slate-700">
            Opening {target} in {seconds} {seconds === 1 ? 'second' : 'seconds'}.
          </p>
        )}
        <div className="mt-6 grid gap-3">
          {outcome.phase === 'success' && result?.receipt_id && (
            <a className={secondary} href={receiptHref(result.receipt_id)}>View receipt</a>
          )}
          {result?.checkout_url && !checking && !error && outcome.phase === 'pending' && (
            <button type="button" className={primary}
              onClick={() => openMonimeCheckout(result.checkout_url!, displayRef, true)}>
              Reopen secure checkout
            </button>
          )}
          {outcome.phase === 'unsuccessful' && outcome.canRetry && (
            <button type="button" className={primary} onClick={() => void retry()} disabled={retrying}>
              {retrying ? 'Opening checkout…' : 'Try again'}
            </button>
          )}
          {reference && !autoRoute && (
            <button type="button" className={secondary} onClick={checkAgain} disabled={checking || retrying}>
              {checking ? 'Checking…' : 'Check again'}
            </button>
          )}
          {outcome.phase === 'unsuccessful' && !outcome.canRetry && (
            <button type="button" className={secondary} onClick={() => leave('support')}>Contact support</button>
          )}
          <button type="button" className={autoRoute ? primary : secondary} disabled={retrying}
            onClick={autoRoute || !reference ? goToPayments : back}>
            {autoRoute ? (wallet_enabled ? 'Go to Wallet now' : 'Go to Payments now') : !reference ? 'Go to Payments' : 'Back to AlphaTek Nexus'}
          </button>
        </div>
      </div>
    </main>
  );
}
