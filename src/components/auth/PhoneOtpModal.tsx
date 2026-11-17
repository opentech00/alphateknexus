import { useState, useEffect, useRef, FormEvent } from 'react';
import { Loader2, AlertCircle, CheckCircle2, RefreshCw, Smartphone } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../contexts/AuthContext';
import { maskPhone } from '../../lib/phone';

interface PhoneOtpModalProps {
  phone: string;
  onBack: () => void;
  onVerified: () => void;
}

async function extractFnError(res: { data: unknown; error: unknown }): Promise<string | null> {
  if (!res.error) return null;
  const err = res.error as { message?: string; context?: Response };
  if (err.context) {
    try {
      const body = await err.context.clone().json();
      if (body?.error) return body.error;
    } catch { /* ignore */ }
  }
  try {
    const body = res.data as Record<string, string> | null;
    if (body?.error) return body.error;
  } catch { /* ignore */ }
  return err?.message || 'Something went wrong';
}

const UPSTREAM_ERROR_PATTERNS = [
  'upstream connect error', 'disconnect', 'reset', 'transport failure',
  'connection failure', 'delayed connect error', 'ECONNRESET', 'ETIMEDOUT', 'fetch failed',
];

function isTransientError(msg: string): boolean {
  const lower = msg.toLowerCase();
  return UPSTREAM_ERROR_PATTERNS.some((p) => lower.includes(p.toLowerCase()));
}

async function invokeWithRetry(
  fn: 'send-phone-otp' | 'verify-phone-otp',
  body?: Record<string, unknown>,
  maxRetries = 3,
  onRetry?: () => void,
): Promise<{ data: unknown; error: unknown }> {
  let lastRes = { data: null, error: { message: 'Unknown error' } };
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = body
      ? await supabase.functions.invoke(fn, { body })
      : await supabase.functions.invoke(fn);
    lastRes = res as { data: null; error: { message: string } };
    const errMsg = await extractFnError(res);
    if (!errMsg) return res;
    if (attempt < maxRetries && isTransientError(errMsg)) {
      onRetry?.();
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
      continue;
    }
    return res;
  }
  return lastRes;
}

async function hasFreshAuthSession(): Promise<boolean> {
  const { data: sessionData } = await supabase.auth.getSession();
  const expiresAt = sessionData.session?.expires_at ?? 0;
  if (sessionData.session && expiresAt > Math.floor(Date.now() / 1000) + 60) return true;
  const { data: refreshed } = await supabase.auth.refreshSession();
  return Boolean(refreshed.session);
}

export function PhoneOtpModal({ phone, onBack, onVerified }: PhoneOtpModalProps) {
  const { refreshVerification } = useAuth();
  const [digits, setDigits] = useState<string[]>(['', '', '', '', '', '']);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [sending, setSending] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [resendCooldown, setResendCooldown] = useState(0);
  const [verified, setVerified] = useState(false);
  const inputRefs = useRef<(HTMLInputElement | null)[]>([]);
  const hasSentRef = useRef(false);

  useEffect(() => {
    if (!hasSentRef.current) {
      hasSentRef.current = true;
      void sendCode();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const t = setInterval(() => setResendCooldown((c) => c - 1), 1000);
    return () => clearInterval(t);
  }, [resendCooldown]);

  const sendCode = async () => {
    setSending(true);
    setError('');
    setInfo('');
    try {
      if (!await hasFreshAuthSession()) {
        setError('Your session has expired. Please sign in again.');
        setSending(false);
        return;
      }
      const res = await invokeWithRetry('send-phone-otp', undefined, 3, () => setRetrying(true));
      setRetrying(false);
      const errMsg = await extractFnError(res);
      if (errMsg) {
        setError(errMsg);
      } else {
        setInfo(`A 6-digit code was sent by SMS to ${maskPhone(phone)}.`);
        setResendCooldown(60);
      }
    } catch {
      setError('Could not send the verification code. Please try again.');
    }
    setSending(false);
  };

  const handleDigitChange = (index: number, value: string) => {
    if (!/^\d?$/.test(value)) return;
    const newDigits = [...digits];
    newDigits[index] = value;
    setDigits(newDigits);
    if (value && index < 5) inputRefs.current[index + 1]?.focus();
    if (value && index === 5 && newDigits.every((d) => d !== '')) {
      void submitCode(newDigits.join(''));
    }
  };

  const handleKeyDown = (index: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace' && !digits[index] && index > 0) {
      inputRefs.current[index - 1]?.focus();
    }
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    e.preventDefault();
    const pasted = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, 6);
    if (pasted.length > 0) {
      const newDigits = pasted.split('').concat(Array(6 - pasted.length).fill(''));
      setDigits(newDigits);
      if (pasted.length === 6) void submitCode(pasted);
      else inputRefs.current[pasted.length]?.focus();
    }
  };

  const submitCode = async (code: string) => {
    setVerifying(true);
    setError('');
    setInfo('');
    try {
      if (!await hasFreshAuthSession()) {
        setError('Your session has expired. Please sign in again.');
        setVerifying(false);
        return;
      }
      const res = await invokeWithRetry('verify-phone-otp', { code }, 3, () => setRetrying(true));
      setRetrying(false);
      const errMsg = await extractFnError(res);
      if (errMsg) {
        setError(errMsg);
        setDigits(['', '', '', '', '', '']);
        inputRefs.current[0]?.focus();
      } else {
        setVerified(true);
        setInfo('Phone verified.');
        await refreshVerification();
        setTimeout(() => onVerified(), 800);
      }
    } catch {
      setError('Could not verify code. Please try again.');
      setDigits(['', '', '', '', '', '']);
      inputRefs.current[0]?.focus();
    }
    setVerifying(false);
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const code = digits.join('');
    if (code.length !== 6) {
      setError('Please enter all 6 digits');
      return;
    }
    void submitCode(code);
  };

  const allFilled = digits.every((d) => d !== '');

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/70 p-4">
      <div className="w-full max-w-md bg-white rounded-2xl shadow-2xl p-6 sm:p-7">
        <div className="text-center mb-5">
          <div className="w-14 h-14 rounded-2xl flex items-center justify-center mx-auto mb-3 bg-emerald-50">
            {verified ? (
              <CheckCircle2 className="w-7 h-7 text-emerald-600" />
            ) : (
              <Smartphone className="w-7 h-7 text-emerald-600" />
            )}
          </div>
          <h2 className="text-xl font-bold text-slate-900">Verify your phone</h2>
          <p className="mt-1.5 text-sm text-slate-500 leading-relaxed">
            Enter the 6-digit SMS code we sent to{' '}
            <span className="font-semibold text-slate-700">{maskPhone(phone) || 'your number'}</span>.
          </p>
        </div>

        {error && (
          <div className="flex items-start gap-2.5 px-3 py-2.5 mb-3 bg-red-50 border border-red-200 rounded-xl text-sm text-red-700">
            <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        {info && !error && (
          <div className="flex items-start gap-2.5 px-3 py-2.5 mb-3 bg-emerald-50 border border-emerald-200 rounded-xl text-sm text-emerald-700">
            <CheckCircle2 className="w-4 h-4 flex-shrink-0 mt-0.5" />
            <span>{info}</span>
          </div>
        )}

        {sending && (
          <div className="flex items-center justify-center gap-2 px-3 py-2.5 mb-3 bg-slate-50 border border-slate-200 rounded-xl text-sm text-slate-600">
            <Loader2 className="w-4 h-4 animate-spin" />
            {retrying ? 'Connection issue — retrying…' : 'Sending code…'}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="flex justify-center gap-2" onPaste={handlePaste}>
            {digits.map((digit, i) => (
              <input
                key={i}
                ref={(el) => { inputRefs.current[i] = el; }}
                type="text"
                inputMode="numeric"
                maxLength={1}
                value={digit}
                onChange={(e) => handleDigitChange(i, e.target.value)}
                onKeyDown={(e) => handleKeyDown(i, e)}
                disabled={verifying || verified}
                aria-label={`Digit ${i + 1}`}
                className={`w-11 h-14 sm:w-12 sm:h-14 text-center text-xl font-bold rounded-xl border-2 outline-none transition-all ${
                  verified
                    ? 'border-emerald-500 bg-emerald-50 text-emerald-700'
                    : digit
                      ? 'border-emerald-500 bg-emerald-50/50 text-slate-900'
                      : 'border-slate-200 bg-slate-50 text-slate-900 focus:border-emerald-500 focus:bg-white'
                } disabled:opacity-70`}
              />
            ))}
          </div>

          <button
            type="submit"
            disabled={!allFilled || verifying || verified}
            className="w-full min-h-[44px] py-3 bg-gradient-to-r from-emerald-500 to-teal-500 text-white font-semibold rounded-xl hover:from-emerald-600 hover:to-teal-600 transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
          >
            {verifying ? (
              <><Loader2 className="w-5 h-5 animate-spin" /> {retrying ? 'Retrying…' : 'Verifying…'}</>
            ) : verified ? (
              <><CheckCircle2 className="w-5 h-5" /> Verified</>
            ) : (
              <>Verify phone</>
            )}
          </button>
        </form>

        <div className="mt-4 text-center space-y-2">
          <p className="text-sm text-slate-500">
            Didn&apos;t get a code?{' '}
            {resendCooldown > 0 ? (
              <span className="text-slate-400 font-medium">Resend in {resendCooldown}s</span>
            ) : (
              <button
                type="button"
                onClick={() => void sendCode()}
                disabled={sending || verifying || verified}
                className="text-emerald-600 font-semibold hover:text-emerald-700 disabled:opacity-50 inline-flex items-center gap-1.5"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                Resend code
              </button>
            )}
          </p>
          <button type="button" onClick={onBack} className="text-sm text-slate-400 hover:text-slate-600">
            Sign out
          </button>
        </div>
      </div>
    </div>
  );
}
