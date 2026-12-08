import { useEffect, useState } from 'react';
import { useAuth } from '../../contexts/AuthContext';
import { openPaymentReturnInPlace } from '../../lib/checkoutBridge';
import { paymentPurposeLabel, type PaymentPurpose } from '../../lib/monimeOutcome';
import { moneySLE } from '../../lib/money';
import { receiptHref } from '../../lib/paymentReturn';
import { supabase } from '../../lib/supabase';

type Activity = {
  id: string;
  reference: string;
  purpose: PaymentPurpose;
  kind: string;
  amount_sle: number;
  created_at: string;
  attempt_no: number | null;
  status: string;
  ledger_verified_at: string | null;
  provider_completed_at: string | null;
  settled_receipt_id: string | null;
};

function activityStatus(row: Activity) {
  if (row.ledger_verified_at) return 'Applied';
  if (row.provider_completed_at || row.status === 'completed') return 'Processing';
  if (row.status === 'failed' || row.status === 'cancelled') return 'Not completed';
  return 'Awaiting confirmation';
}

export function MonimeActivity() {
  const { user } = useAuth();
  const userId = user?.id;
  const [rows, setRows] = useState<Activity[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    if (!userId) return;
    let active = true;
    const load = async () => {
      setLoading(true);
      setError(false);
      const { data, error: resultError } = await supabase.from('monime_payments').select(
        'id,reference,purpose,kind,amount_sle,created_at,attempt_no,status,ledger_verified_at,provider_completed_at,settled_receipt_id',
      ).eq('user_id', userId).order('created_at', { ascending: false }).limit(25);
      if (!active) return;
      setRows((data || []) as Activity[]);
      setError(!!resultError);
      setLoading(false);
    };
    void load();
    return () => { active = false; };
  }, [userId, version]);

  return (
    <section className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4" aria-labelledby="monime-history-heading">
      <div className="flex items-center justify-between gap-2">
        <h2 id="monime-history-heading" className="text-sm font-bold text-slate-900">Monime checkout activity</h2>
        <button type="button" className="min-h-11 px-2 text-sm font-semibold text-emerald-800 disabled:opacity-50"
          disabled={loading} onClick={() => setVersion(n => n + 1)}>Refresh</button>
      </div>
      {loading ? <p role="status" className="text-sm text-slate-500">Loading checkout activity…</p>
        : error ? <p role="alert" className="text-sm text-red-700">Could not load checkout activity. Try refreshing.</p>
        : !rows.length ? <p className="text-sm text-slate-500">No recent Monime checkouts.</p>
        : (
          <ul className="divide-y divide-slate-100">
            {rows.map(row => (
              <li key={row.id} className="space-y-1 py-3">
                <div className="flex flex-wrap justify-between gap-1 text-sm font-semibold text-slate-900">
                  <span>{paymentPurposeLabel(row.purpose, row.kind)}</span>
                  <span>{moneySLE(Number(row.amount_sle))}</span>
                </div>
                <p className="text-xs text-slate-600">
                  {activityStatus(row)} · {new Date(row.created_at).toLocaleDateString('en-GB')}
                  {row.attempt_no ? ` · Attempt ${row.attempt_no} of 3` : ''}
                </p>
                <p className="break-all font-mono text-xs text-slate-600">Reference: {row.reference}</p>
                <div className="flex flex-wrap gap-3">
                  <button type="button" className="min-h-11 text-sm font-semibold text-emerald-800"
                    onClick={() => openPaymentReturnInPlace({ ref: row.reference, status: '' })}>View payment status</button>
                  {row.ledger_verified_at && row.settled_receipt_id && (
                    <a className="inline-flex min-h-11 items-center text-sm font-semibold text-emerald-800"
                      href={receiptHref(row.settled_receipt_id)}>View receipt</a>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
    </section>
  );
}
