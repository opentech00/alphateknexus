import { useEffect, useRef, useState } from 'react';
import {
  Home, CalendarDays, Wallet, UserCircle, ChevronLeft,
} from 'lucide-react';
import { useAppLogo } from '../../lib/media';
import { BrandLogo } from '../BrandLogo';
import { NotificationsPanel } from '../NotificationsPanel';
import { MobileHome } from './MobileHome';
import { MobileBookingsPage } from './MobileBookingsPage';
import { PaymentsHub, type PayTab } from '../client/PaymentsHub';
import { MobileProfilePage } from './MobileProfilePage';
import { MobileServicesPage } from './MobileServicesPage';
import { useHaptics } from '../../hooks/useHaptics';
import { useAuth } from '../../contexts/AuthContext';
import { useDueInvoices } from '../../hooks/useDueInvoices';
import { supabase } from '../../lib/supabase';

type MobilePage = 'home' | 'bookings' | 'wallet' | 'profile' | 'services';

interface Props {
  page?: string;
  initialReceiptId?: string;
  onNavigate: (page: string) => void;
  onSelectService: (svc: any, mode?: 'hire' | 'quote' | 'pickup' | 'subscribe') => void;
  onRebook: (booking: any) => void;
  onQuickBook: (serviceId: string, preset: any) => void;
}

export function shellTabForPage(page: string): MobilePage {
  if (page === 'bookings') return 'bookings';
  if (page === 'services') return 'services';
  if (page === 'profile' || page === 'account') return 'profile';
  if (page === 'payments' || page === 'billing' || page === 'quotes' || page === 'wallet') return 'wallet';
  return 'home';
}

export function payTabForPage(page: string, receiptId?: string): PayTab {
  if (page === 'billing') return 'bills';
  if (page === 'quotes') return 'quotes';
  if (page === 'payments' && receiptId) return 'receipts';
  return 'wallet';
}

const ALL_NAV_ITEMS: { id: MobilePage; label: string; icon: typeof Home }[] = [
  { id: 'home',     label: 'Home',     icon: Home },
  { id: 'bookings', label: 'Bookings', icon: CalendarDays },
  { id: 'wallet',   label: 'Pay',      icon: Wallet },
  { id: 'profile',  label: 'Profile',  icon: UserCircle },
];

const PAGE_TITLE: Record<MobilePage, string> = {
  home: 'Home',
  bookings: 'My Bookings',
  wallet: 'Payments',
  profile: 'Account',
  services: 'All Services',
};

function TabBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span className="absolute -top-0.5 -right-1 min-w-[16px] h-4 px-1 rounded-full bg-amber-500 text-white text-[9px] font-bold leading-4 text-center">
      {count > 9 ? '9+' : count}
    </span>
  );
}

export function MobileShell({ page = 'home', initialReceiptId, onNavigate, onSelectService, onRebook, onQuickBook }: Props) {
  const { url: logoUrl } = useAppLogo();
  const { profile, user } = useAuth();
  const { vibrate } = useHaptics();
  const { count: dueCount } = useDueInvoices();
  const [mobilePage, setMobilePage] = useState<MobilePage>(() => shellTabForPage(page));
  const [payTab, setPayTab] = useState<PayTab>(() => payTabForPage(page, initialReceiptId));
  const [openedBookingId, setOpenedBookingId] = useState<string | null>(null);
  const [lastBookingId, setLastBookingId] = useState<string | null>(null);
  const [visited, setVisited] = useState<Record<MobilePage, boolean>>({
    home: true,
    bookings: false,
    wallet: false,
    profile: false,
    services: false,
  });
  const [activeBookingCount, setActiveBookingCount] = useState(0);
  const skipPageSync = useRef(true);

  useEffect(() => {
    setVisited((v) => (v[mobilePage] ? v : { ...v, [mobilePage]: true }));
  }, [mobilePage]);

  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    (async () => {
      const { count } = await supabase
        .from('bookings')
        .select('id', { count: 'exact', head: true })
        .is('deleted_at', null)
        .in('status', ['pending', 'confirmed', 'in_progress']);
      if (!cancelled) setActiveBookingCount(count || 0);
    })();
    return () => { cancelled = true; };
  }, [user, mobilePage]);

  useEffect(() => {
    if (skipPageSync.current) {
      skipPageSync.current = false;
      return;
    }
    const next = shellTabForPage(page);
    setMobilePage(next);
    if (next === 'wallet') setPayTab(payTabForPage(page, initialReceiptId));
  }, [page, initialReceiptId]);

  const touchStartX = useRef(0);
  const touchStartY = useRef(0);

  const handleTouchStart = (e: React.TouchEvent) => {
    touchStartX.current = e.touches[0].clientX;
    touchStartY.current = e.touches[0].clientY;
  };

  const handleTouchEnd = (e: React.TouchEvent) => {
    const touchEndX = e.changedTouches[0].clientX;
    const touchEndY = e.changedTouches[0].clientY;
    const deltaX = touchEndX - touchStartX.current;
    const deltaY = Math.abs(touchEndY - touchStartY.current);

    if (touchStartX.current <= 30 && deltaX > 80 && deltaY < 50) {
      if (openedBookingId) {
        vibrate('medium');
        setOpenedBookingId(null);
        return;
      }
      if (mobilePage !== 'home') {
        vibrate('medium');
        handleSetPage('home');
      }
    }
  };

  const handleSetPage = (p: MobilePage) => {
    vibrate('selection');
    if (p === 'bookings') {
      if (mobilePage === 'bookings' && openedBookingId) {
        setOpenedBookingId(null);
      } else if (mobilePage !== 'bookings' && lastBookingId) {
        setOpenedBookingId(lastBookingId);
      }
    }
    setMobilePage(p);
  };

  const handleOpenBooking = (bookingId: string) => {
    vibrate('selection');
    setOpenedBookingId(bookingId);
    setLastBookingId(bookingId);
    setMobilePage('bookings');
  };

  const goPay = (next: PayTab) => {
    setPayTab(next);
    setMobilePage('wallet');
  };

  const focusingBooking = mobilePage === 'bookings' && !!openedBookingId;
  const isSubPage = mobilePage === 'services' || focusingBooking;
  const showTopBar = mobilePage !== 'home';
  const profileInitial = (profile?.full_name || profile?.email || 'U').trim().charAt(0).toUpperCase();

  const badges: Partial<Record<MobilePage, number>> = {
    bookings: activeBookingCount,
    wallet: dueCount,
  };

  return (
    <div
      onTouchStart={handleTouchStart}
      onTouchEnd={handleTouchEnd}
      className="h-full min-h-0 w-full flex flex-col overflow-hidden bg-[#f5f8ff] dark:bg-slate-950 black:bg-black no-tap-highlight z-20"
    >
      {showTopBar && (
      <header className="native-topbar flex-shrink-0 z-30 bg-white/95 dark:bg-slate-900/95 black:bg-black backdrop-blur-md border-b border-slate-100 dark:border-slate-800 no-select">
        <div className="relative flex items-center justify-between px-3 pb-1.5 shell-safe-header min-h-0">
          {isSubPage ? (
            <button
              onClick={() => {
                if (focusingBooking) setOpenedBookingId(null);
                else handleSetPage('home');
              }}
              className="flex items-center justify-center w-9 h-9 -ml-1 rounded-full text-slate-800 dark:text-slate-100 active:bg-slate-100 dark:active:bg-slate-800 transition-colors no-select"
              aria-label="Back"
            >
              <ChevronLeft className="w-6 h-6" strokeWidth={2.4} />
            </button>
          ) : (
            <button onClick={() => handleSetPage('home')} className="active:scale-95 transition-transform no-select">
              <BrandLogo src={logoUrl} alt="Alphatek Nexus" className="h-6 w-auto" />
            </button>
          )}

          <h1 className="absolute left-1/2 -translate-x-1/2 text-sm font-semibold text-slate-900 dark:text-slate-100 pointer-events-none truncate max-w-[46%]">
            {focusingBooking ? 'Booking' : PAGE_TITLE[mobilePage]}
          </h1>

          <div className="flex items-center gap-2">
            <NotificationsPanel />
            <button
              onClick={() => handleSetPage('profile')}
              className="h-8 w-8 rounded-full border border-slate-200 bg-white inline-flex items-center justify-center active:scale-95 transition-transform"
              aria-label="Open profile"
            >
              {profile?.avatar_url ? (
                <img src={profile.avatar_url} alt="Profile" className="w-6 h-6 rounded-full object-cover" />
              ) : (
                <span className="w-7 h-7 rounded-full bg-slate-100 text-slate-600 text-[11px] font-semibold inline-flex items-center justify-center">
                  {profileInitial}
                </span>
              )}
            </button>
          </div>
        </div>
      </header>
      )}

      <main className="flex-1 overflow-y-auto overscroll-y-contain mobile-scroll min-h-0 w-full relative z-10">
        <div className={mobilePage === 'home' ? '' : 'hidden'}>
          <MobileHome
            onNavigate={(next) => {
              if (next === 'services') handleSetPage('services');
              else if (next === 'bookings') handleSetPage('bookings');
              else if (next === 'account') handleSetPage('profile');
              else if (next === 'payments' || next === 'wallet') goPay('wallet');
              else if (next === 'billing') goPay('bills');
              else if (next === 'quotes') goPay('quotes');
              else onNavigate(next);
            }}
            onSelectService={onSelectService}
            onOpenBooking={handleOpenBooking}
          />
        </div>

        {visited.bookings && (
          <div className={mobilePage === 'bookings' ? '' : 'hidden'}>
            <MobileBookingsPage
              onNavigate={(next) => {
                if (next === 'account') handleSetPage('profile');
                else if (next === 'subscriptions') onNavigate('smart-sort-subs');
                else if (next === 'services') handleSetPage('services');
                else onNavigate(next);
              }}
              onRebook={onRebook}
              focusBookingId={openedBookingId}
            />
          </div>
        )}

        {visited.wallet && (
          <div className={mobilePage === 'wallet' ? 'p-4' : 'hidden'}>
            <PaymentsHub
              tab={payTab}
              initialReceiptId={initialReceiptId}
              onTabChange={setPayTab}
              dueCount={dueCount}
              onNavigate={(next) => {
                if (next === 'services') handleSetPage('services');
                else if (next === 'home') handleSetPage('home');
                else onNavigate(next);
              }}
            />
          </div>
        )}

        {visited.profile && (
          <div className={mobilePage === 'profile' ? '' : 'hidden'}>
            <MobileProfilePage
              onMobileNav={handleSetPage}
              onNavigate={onNavigate}
              onQuickBook={onQuickBook}
              onRebook={onRebook}
            />
          </div>
        )}

        {visited.services && (
          <div className={mobilePage === 'services' ? '' : 'hidden'}>
            <MobileServicesPage
              onSelectService={onSelectService}
              onNavigate={(next) => {
                if (next === 'payments' || next === 'wallet') goPay('wallet');
                else if (next === 'billing') goPay('bills');
                else if (next === 'quotes') goPay('quotes');
                else onNavigate(next);
              }}
            />
          </div>
        )}
      </main>

      <nav className="native-tabbar flex-shrink-0 z-40 bg-white/95 dark:bg-slate-900 black:bg-black border-t border-slate-200/80 dark:border-slate-700 no-select w-full mobile-nav-pb backdrop-blur" aria-label="App">
        <div className="flex items-end justify-around px-2 pt-1 max-w-lg mx-auto w-full">
          {ALL_NAV_ITEMS.map(item => {
            const Icon = item.icon;
            const active = mobilePage === item.id;
            return (
              <button
                key={item.id}
                onClick={() => handleSetPage(item.id)}
                aria-current={active ? 'page' : undefined}
                className={`flex flex-1 flex-col items-center justify-end gap-1 min-w-0 min-h-[48px] pb-1 transition-transform duration-200 active:scale-95 no-select ${
                  active ? 'text-[#173362] dark:text-blue-300' : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                <span className={`relative inline-flex items-center justify-center h-8 min-w-14 px-4 rounded-full transition-colors duration-200 ${
                  active ? 'bg-[#173362] text-white dark:bg-blue-500' : 'bg-transparent'
                }`}>
                  <Icon className="w-5 h-5" strokeWidth={active ? 2.4 : 2} />
                  <TabBadge count={badges[item.id] || 0} />
                </span>
                <span className={`text-[10px] leading-none ${active ? 'font-semibold' : 'font-medium'}`}>
                  {item.label}
                </span>
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
