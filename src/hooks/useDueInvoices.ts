import { useEffect, useState } from 'react';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';

export function useDueInvoices() {
  const { user } = useAuth();
  const [count, setCount] = useState(0);
  const [due, setDue] = useState(0);

  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    (async () => {
      const [finance, smart] = await Promise.all([
        supabase.from('invoices').select('status, total, amount_paid').eq('user_id', user.id).in('status', ['sent', 'overdue']),
        supabase.from('smart_sort_invoices').select('status, amount_sle, amount_paid_sle').eq('user_id', user.id).in('status', ['pending', 'partial', 'overdue']),
      ]);
      if (cancelled) return;
      const rows = [
        ...(finance.data || []).map((r) => Number(r.total) - Number(r.amount_paid || 0)),
        ...(smart.data || []).map((r) => Number(r.amount_sle) - Number(r.amount_paid_sle || 0)),
      ].filter((n) => n > 0);
      setCount(rows.length);
      setDue(rows.reduce((s, n) => s + n, 0));
    })();
    return () => { cancelled = true; };
  }, [user]);

  return { count, due };
}
