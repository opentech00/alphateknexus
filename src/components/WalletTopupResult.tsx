import { useEffect, useState } from 'react';
import { CheckCircle2, Loader2, XCircle } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { openMonimeCheckout, retryMonimePayment, verifyMonimePayment } from '../lib/monime';
import { shouldOpenCreatedCheckout, verifiedOutcome, type MonimeStatus } from '../lib/monimeOutcome';
import { receiptHref } from '../lib/paymentReturn';
import { moneySLE } from '../lib/money';

export function walletResultTitle(result: MonimeStatus | null, checking: boolean) {
  const outcome = verifiedOutcome(result);
  if (checking && !result) return 'Checking payment';
  if (outcome.phase === 'success') return 'Top-up applied';
  if (result?.status === 'cancelled' || result?.failure_code === 'cancelled') return 'Checkout cancelled';
  if (outcome.phase === 'unsuccessful') return 'Top-up not completed';
  if (outcome.phase === 'processing') return 'Still confirming';
  return 'Still confirming';
}

export function WalletTopupResult({ reference, balanceAfter, onDone }: {
  reference: string;
  balanceAfter?: number;
  onDone: () => void;
}) {
  const [result, setResult] = useState<MonimeStatus | null>(null);
  const [checking, setChecking] = useState(true);
  const [error, setError] = useState('');
  const [retrying, setRetrying] = useState(false);
  const [run, setRun] = useState(0);

  useEffect(() => {
    let active = true;
    setChecking(true);
    supabase.auth.getUser().then(({ data }) => verifyMonimePayment(reference, data.user?.id || '')).then((verified) => {
      if (!active) return;
      setResult(verified);
      setError('');
    }).catch(() => {
      if (active) setError('We couldn’t verify the latest status. Your payment may still complete.');
    }).finally(() => {
      if (active) setChecking(false);
    });
    return () => { active = false; };
  }, [reference, run]);

  const outcome = verifiedOutcome(result);
  const cancelled = result?.status === 'cancelled' || result?.failure_code === 'cancelled';
  const title = walletResultTitle(result, checking);
  const displayRef = result?.reference ?? reference;

  const retry = async () => {
    if (outcome.phase !== 'unsuccessful' || !outcome.canRetry) return;
    setRetrying(true);
    try {
      const next = await retryMonimePayment(displayRef);
      if (next.checkoutUrl && shouldOpenCreatedCheckout(next.status)) {
        openMonimeCheckout(next.checkoutUrl, next.reference, true);
      }
      setRun(n => n + 1);
    } catch {
      setError('We couldn’t open another checkout. Check this payment again.');
    } finally {
      setRetrying(false);
    }
  };

  return (
    <div className="px-6 py-8 text-center" role="status" aria-live="polite">
      <div className={`mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full ${
        outcome.phase === 'success' ? 'bg-emerald-50 text-emerald-700' : cancelled ? 'bg-slate-100 text-slate-600' : 'bg-amber-50 text-amber-700'
      }`}>
        {checking ? <Loader2 className="h-8 w-8 animate-spin" /> : outcome.phase === 'success' ? <CheckCircle2 className="h-8 w-8" /> : <XCircle className="h-8 w-8" />}
      </div>
      <h2 className="text-xl font-bold text-slate-900">{title}</h2>
      {outcome.phase === 'success' && result?.amount !== undefined && (
        <p className="mt-3 text-sm text-slate-700">{moneySLE(result.amount)} added to your wallet.</p>
      )}
      {outcome.phase === 'success' && balanceAfter !== undefined && (
        <p className="mt-1 text-sm font-semibold text-slate-900">Balance {moneySLE(balanceAfter)}</p>
      )}
      {cancelled && <p className="mt-3 text-sm text-slate-700">You closed checkout. No money was taken and your balance is unchanged.</p>}
      {outcome.phase === 'unsuccessful' && !cancelled && (
        <p className="mt-3 text-sm text-slate-700">
          {result?.failure_reason || 'This top-up was not completed.'}
          {outcome.exhausted ? ' All 3 attempts have been used.' : outcome.remaining !== undefined ? ` ${outcome.remaining} attempts remaining.` : ''}
        </p>
      )}
      {(outcome.phase === 'pending' || outcome.phase === 'processing') && (
        <p className="mt-3 text-sm text-slate-700">
          {error || 'We are still confirming this top-up. Check again before starting another payment.'}
        </p>
      )}
      <p className="mt-4 break-all font-mono text-xs text-slate-500">Reference: {displayRef}</p>
      <div className="mt-6 grid gap-3">
        {outcome.phase === 'success' && result?.receipt_id && (
          <a className="min-h-12 rounded-xl border border-slate-200 px-4 py-3 text-sm font-semibold text-slate-800" href={receiptHref(result.receipt_id)}>View receipt</a>
        )}
        {outcome.phase === 'pending' && result?.checkout_url && (
          <button type="button" className="min-h-12 rounded-xl bg-emerald-700 px-4 py-3 text-sm font-semibold text-white" onClick={() => openMonimeCheckout(result.checkout_url!, displayRef, true)}>Resume checkout</button>
        )}
        {outcome.phase === 'unsuccessful' && outcome.canRetry && (
          <button type="button" className="min-h-12 rounded-xl bg-emerald-700 px-4 py-3 text-sm font-semibold text-white" disabled={retrying} onClick={() => void retry()}>{retrying ? 'Opening checkout…' : 'Try again'}</button>
        )}
        {outcome.phase !== 'success' && (
          <button type="button" className="min-h-12 rounded-xl border border-slate-200 px-4 py-3 text-sm font-semibold text-slate-800" onClick={() => setRun(n => n + 1)}>{checking ? 'Checking…' : 'Check again'}</button>
        )}
        <button type="button" className="min-h-12 rounded-xl bg-slate-900 px-4 py-3 text-sm font-semibold text-white" onClick={onDone}>Done</button>
      </div>
    </div>
  );
}
