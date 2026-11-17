import { Receipt } from 'lucide-react';
import { moneySLE } from '../../lib/money';
import { useDueInvoices } from '../../hooks/useDueInvoices';

export function DueInvoicesBanner({ onOpen }: { onOpen: () => void }) {
  const { count, due } = useDueInvoices();

  if (count === 0) return null;

  return (
    <div className="mb-1 motion-safe:animate-[fadeInUp_0.35s_ease]">
      <div className="flex flex-col sm:flex-row sm:items-center gap-3 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3">
        <Receipt className="w-5 h-5 text-amber-700 flex-shrink-0" aria-hidden="true" />
        <p className="flex-1 text-sm text-amber-950">
          <span className="font-semibold">{count} invoice{count === 1 ? '' : 's'} due</span>
          <span className="text-amber-800"> · {moneySLE(due)} outstanding</span>
        </p>
        <button
          type="button"
          onClick={onOpen}
          className="min-h-[44px] rounded-xl bg-amber-900 px-4 text-sm font-semibold text-white hover:bg-amber-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-700"
        >
          Review and pay
        </button>
      </div>
    </div>
  );
}
