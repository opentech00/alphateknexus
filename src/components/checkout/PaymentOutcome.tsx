import { CheckCircle2, Loader2, RotateCcw, Search, XCircle } from 'lucide-react';
import { StatusOrb } from './CheckoutUi';
import {
  describePaymentFailure,
  type PaymentFailureCode,
} from '../../lib/paymentFailure';
import { paymentPurposeLabel, verifiedOutcome, type MonimeStatus } from '../../lib/monimeOutcome';
import { moneySLE } from '../../lib/money';

export function MonimeOutcomeStatus({ reference, result, checking, error }: {
  reference: string;
  result: MonimeStatus | null;
  checking: boolean;
  error: string;
}) {
  const outcome = verifiedOutcome(result);
  const success = outcome.phase === 'success';
  const failure = outcome.phase === 'unsuccessful'
    ? describePaymentFailure(result?.failure_code ?? (result?.status === 'expired' ? 'expired' : undefined), result?.failure_reason, result?.status)
    : null;
  const title = success ? 'Payment applied' : failure ? failure.title
    : !reference ? 'Payment reference needed' : checking ? 'Checking payment'
    : outcome.phase === 'processing' ? 'Payment processing' : 'Still confirming payment';
  return (
    <div role="status" aria-live="polite">
      <div aria-hidden="true">
        <StatusOrb tone={success ? 'emerald' : failure?.tone ?? 'amber'}>
          {success ? <CheckCircle2 className="w-9 h-9" /> : failure ? <XCircle className="w-9 h-9" />
            : <Loader2 className={`w-9 h-9 ${checking ? 'motion-safe:animate-spin' : ''}`} />}
        </StatusOrb>
      </div>
      <h1 className="text-xl font-bold text-slate-900">{title}</h1>
      {success && result?.amount !== undefined && (
        <p className="mt-3 text-sm text-slate-700">{moneySLE(result.amount)} · {paymentPurposeLabel(result.purpose, result.kind)}</p>
      )}
      {failure && outcome.phase === 'unsuccessful' && (
        <>
          <p className="mt-3 text-sm text-slate-700">{failure.body}</p>
          <p className="mt-3 text-sm font-semibold text-slate-800">
            {outcome.exhausted ? 'No retries left. All 3 payment attempts have been used.'
              : outcome.remaining !== undefined ? `${outcome.remaining} ${outcome.remaining === 1 ? 'attempt' : 'attempts'} remaining.`
              : outcome.canRetry ? 'You can try again with a new checkout.' : 'A retry is not available for this payment.'}
          </p>
          {!outcome.exhausted && !outcome.canRetry && outcome.remaining !== undefined && (
            <p className="mt-1 text-sm text-slate-700">A retry is not currently available for this payment.</p>
          )}
        </>
      )}
      {!success && !failure && (
        <p className="mt-3 text-sm text-slate-700">
          {!reference ? 'Open the payment from your Payments history to check its status.'
            : error || (outcome.phase === 'processing'
              ? 'We’re waiting for the payment to be applied. Check again before making another payment.'
              : 'Closing checkout or losing your connection doesn’t tell us whether you paid. Check again for an update.')}
        </p>
      )}
      {reference && <p className="mt-4 text-xs text-slate-600 font-mono break-all">Reference: {reference}</p>}
    </div>
  );
}

export function PaymentFailedPanel({
  code,
  reason,
  status,
  reference,
  retrying,
  onRetry,
  onCancel,
  onCheckAgain,
  retryLabel = 'Pay again',
  cancelLabel = 'Cancel',
}: {
  code?: string | null;
  reason?: string | null;
  status?: string | null;
  reference?: string | null;
  retrying?: boolean;
  onRetry: () => void;
  onCancel: () => void;
  onCheckAgain?: () => void;
  retryLabel?: string;
  cancelLabel?: string;
}) {
  const copy = describePaymentFailure(code, reason, status);
  const showCheck = copy.code === 'timeout' && !!onCheckAgain;

  return (
    <div className="px-6 py-8 text-center animate-slideUp">
      <StatusOrb tone={copy.tone}><XCircle className="w-9 h-9" /></StatusOrb>
      <h2 className="text-2xl font-bold text-slate-900">{copy.title}</h2>
      <p className="mt-3 text-sm text-slate-500 leading-relaxed">{copy.body}</p>
      <div className={`mt-4 rounded-xl border p-3 text-left text-xs leading-relaxed ${
        copy.tone === 'amber' ? 'bg-amber-50 border-amber-100 text-amber-800' : 'bg-red-50 border-red-100 text-red-700'
      }`}>
        {copy.hint}
      </div>
      {reference && (
        <p className="mt-4 text-xs text-slate-400 font-mono break-all">Ref: {reference}</p>
      )}
      <div className="mt-6 space-y-3">
        <button
          type="button"
          onClick={onRetry}
          disabled={retrying}
          className="w-full min-h-[48px] py-3.5 bg-emerald-600 text-white font-semibold rounded-xl hover:bg-emerald-700 active:scale-[0.98] transition-all inline-flex items-center justify-center gap-2 disabled:opacity-60"
        >
          {retrying ? <Loader2 className="w-4 h-4 animate-spin" /> : <RotateCcw className="w-4 h-4" />}
          {retryLabel}
        </button>
        {showCheck && (
          <button
            type="button"
            onClick={onCheckAgain}
            disabled={retrying}
            className="w-full min-h-[48px] py-3.5 bg-white border border-slate-200 text-slate-700 font-semibold rounded-xl hover:bg-slate-50 active:scale-[0.98] transition-all inline-flex items-center justify-center gap-2 disabled:opacity-60"
          >
            <Search className="w-4 h-4" />
            Check again
          </button>
        )}
        <button
          type="button"
          onClick={onCancel}
          disabled={retrying}
          className="w-full min-h-[48px] py-3.5 bg-slate-100 text-slate-700 font-semibold rounded-xl hover:bg-slate-200 active:scale-[0.98] transition-all"
        >
          {cancelLabel}
        </button>
      </div>
    </div>
  );
}

export function PaymentFailedScreen({
  message,
  failureCode,
  reference,
  onRetry,
  onViewBookings,
}: {
  message: string;
  failureCode?: PaymentFailureCode | string | null;
  reference?: string | null;
  onRetry: () => void;
  onViewBookings: () => void;
}) {
  return (
    <div className="min-h-screen flex items-center justify-center px-4 py-10 sm:py-16">
      <div className="max-w-md w-full bg-white border border-slate-200 rounded-3xl shadow-sm">
        <PaymentFailedPanel
          code={failureCode}
          reason={message}
          reference={reference}
          onRetry={onRetry}
          onCancel={onViewBookings}
          retryLabel="Pay again"
          cancelLabel="View my bookings"
        />
      </div>
    </div>
  );
}

