import { useState } from 'react';
import { FileText, Receipt, Smartphone, Wallet } from 'lucide-react';
import { WalletPanel } from '../WalletPanel';
import { ReceiptsPanel } from '../ReceiptsPanel';
import { MonimeActivity } from '../checkout/MonimeActivity';
import { BillingPage } from '../../pages/BillingPage';
import { QuotesPage } from '../../pages/QuotesPage';
import { useFeatureFlags } from '../../hooks/useFeatureFlags';
import { resolveWalletTab } from '../../lib/monimeOutcome';

export type PayTab = 'wallet' | 'bills' | 'receipts' | 'history' | 'quotes';

export function PaymentsHub({
  onNavigate,
  initialTab = 'wallet',
  tab: controlledTab,
  onTabChange,
  dueCount = 0,
  showTitle = false,
  initialReceiptId,
}: {
  onNavigate: (page: string) => void;
  initialTab?: PayTab;
  tab?: PayTab;
  onTabChange?: (tab: PayTab) => void;
  dueCount?: number;
  showTitle?: boolean;
  initialReceiptId?: string;
}) {
  const { wallet_enabled } = useFeatureFlags();
  const [internal, setInternal] = useState<PayTab>(initialTab);
  const requested = controlledTab ?? internal;
  const tab = resolveWalletTab(requested, wallet_enabled);
  const showingBills = tab === 'bills' || tab === 'receipts' || tab === 'history';
  const setTab = (next: PayTab) => {
    onTabChange?.(next);
    if (controlledTab === undefined) setInternal(next);
  };

  const primary: { id: PayTab; label: string; icon: typeof Wallet }[] = [
    ...(wallet_enabled ? [{ id: 'wallet' as const, label: 'Wallet', icon: Wallet }] : []),
    { id: 'bills', label: 'Bills', icon: Smartphone },
    { id: 'quotes', label: 'Quotes', icon: FileText },
  ];

  return (
    <div className="space-y-4">
      {showTitle && (
        <header>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">Payments</h1>
          <p className="mt-1 text-sm text-slate-500">Wallet, invoices, receipts, and quotes in one place.</p>
        </header>
      )}
      <div className="flex gap-1 bg-white border border-slate-200 rounded-2xl p-1.5 shadow-sm">
        {primary.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            aria-pressed={tab === id || (id === 'bills' && showingBills)}
            className={`relative flex-1 min-h-[48px] inline-flex items-center justify-center gap-1.5 rounded-xl text-sm font-semibold whitespace-nowrap transition-colors ${
              tab === id || (id === 'bills' && showingBills) ? 'bg-slate-900 text-white' : 'text-slate-500'
            }`}
          >
            <Icon className="w-4 h-4" />
            {label}
            {id === 'bills' && dueCount > 0 && (
              <span className={`absolute -top-1 -right-1 min-w-[18px] h-[18px] px-1 rounded-full text-[10px] font-bold leading-[18px] text-center ${
                showingBills ? 'bg-amber-400 text-slate-900' : 'bg-amber-500 text-white'
              }`}>
                {dueCount > 9 ? '9+' : dueCount}
              </span>
            )}
          </button>
        ))}
      </div>
      {showingBills && (
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => setTab('bills')}
            className={`flex-1 min-h-[40px] rounded-xl text-xs font-semibold ${tab === 'bills' ? 'bg-slate-100 text-slate-900' : 'text-slate-500'}`}
          >
            Invoices
          </button>
          <button
            type="button"
            onClick={() => setTab('receipts')}
            className={`flex-1 min-h-[40px] rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-1 ${tab === 'receipts' ? 'bg-slate-100 text-slate-900' : 'text-slate-500'}`}
          >
            <Receipt className="w-3.5 h-3.5" /> Receipts
          </button>
          <button type="button" onClick={() => setTab('history')}
            className={`flex-1 min-h-[40px] rounded-xl text-xs font-semibold ${tab === 'history' ? 'bg-slate-100 text-slate-900' : 'text-slate-500'}`}>
            History
          </button>
        </div>
      )}

      {tab === 'wallet' && wallet_enabled && (
        <>
          <WalletPanel />
          <button type="button" onClick={() => setTab('history')}
            className="min-h-11 w-full rounded-xl border border-slate-200 bg-white px-3 text-sm font-semibold text-slate-700">
            View Monime checkout history
          </button>
        </>
      )}
      {tab === 'bills' && <BillingPage bare onBack={() => onNavigate('home')} />}
      {tab === 'history' && <MonimeActivity />}
      {tab === 'receipts' && (
        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-4">
          <ReceiptsPanel initialReceiptId={initialReceiptId} />
        </div>
      )}
      {tab === 'quotes' && <QuotesPage bare onBack={() => onNavigate('home')} />}
    </div>
  );
}
