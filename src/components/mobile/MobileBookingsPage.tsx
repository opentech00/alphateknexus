import { useCallback, useEffect, useState } from 'react';
import {
  Calendar, MapPin, AlertCircle, Plus,
  MessageSquare, Paperclip, Star, RotateCcw,
  Truck, Wallet, Search, Recycle, Trash2, RefreshCw, ChevronDown, ExternalLink,
} from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { MessageThread } from '../MessageThread';
import { DocumentUpload } from '../DocumentUpload';
import { ReviewModal } from '../ReviewModal';
import { BookingTracker } from '../BookingTracker';
import { CrewTrackMap } from '../map/CrewTrackMap';
import { shareLocationForTracking } from '../../lib/shareTrackingLocation';
import { SubscriptionLifecycle } from '../SubscriptionLifecycle';
import { startMonimePayment } from '../../lib/monime';
import { toast } from '../toast/toast';
import { CancelDeleteBookingModal } from '../CancelDeleteBookingModal';
import { BookingPayNowModal } from '../BookingPayNowModal';
import { FailedPaymentNote } from '../FailedPaymentNote';
import { loadLatestFailedMonime, type FailedPaymentAttempt } from '../../lib/paymentAttempts';
import { bookingDepositAmount, bookingDueAmount, bookingNeedsPayment, bookingTotalSle } from '../../lib/bookingPay';
import { moneySLE } from '../../lib/money';
import { useFeatureFlags } from '../../hooks/useFeatureFlags';
import { useHaptics } from '../../hooks/useHaptics';
import { usePullToRefresh } from '../../hooks/usePullToRefresh';
import { useServiceBrandingImages, fallbackServiceImage } from '../../lib/media';
import { BookingCardSkeleton } from './Skeleton';
import { SwipeableBookingCard } from './SwipeableBookingCard';
import { JobProgress } from '../client/JobProgress';

interface Booking {
  id: string;
  status: string;
  scheduled_date: string;
  scheduled_time: string | null;
  location: string | null;
  contact_name: string;
  contact_phone: string;
  contact_email: string | null;
  notes: string | null;
  created_at: string;
  service_id: string;
  details: Record<string, any> | null;
  deleted_at: string | null;
  cancellation_reason: string | null;
  payment_status?: string | null;
  payment_method?: string | null;
  amount_paid_sle?: number | null;
  services: { name: string; icon: string; slug: string };
}

interface Subscription {
  id: string;
  waste_type: string;
  bin_size_liters: number;
  frequency: string;
  time_slot: string;
  address: string;
  landmark: string | null;
  contact_phone: string;
  plan_name: string | null;
  plan_price_sle: number | null;
  status: string;
  created_at: string;
}

interface Props {
  onNavigate: (page: string) => void;
  onRebook?: (booking: Booking) => void;
  initialExpandId?: string | null;
  focusBookingId?: string | null;
}

const statusConfig: Record<string, { label: string; badge: string; dot: string }> = {
  pending: { label: 'Pending', badge: 'text-amber-700 bg-amber-50 border-amber-200', dot: 'bg-amber-500' },
  pending_review: { label: 'In Review', badge: 'text-orange-700 bg-orange-50 border-orange-200', dot: 'bg-orange-500' },
  approved: { label: 'Approved', badge: 'text-cyan-700 bg-cyan-50 border-cyan-200', dot: 'bg-cyan-500' },
  confirmed: { label: 'Confirmed', badge: 'text-emerald-700 bg-emerald-50 border-emerald-200', dot: 'bg-emerald-500' },
  in_progress: { label: 'Upcoming', badge: 'text-blue-700 bg-blue-50 border-blue-200', dot: 'bg-blue-500' },
  completed: { label: 'Completed', badge: 'text-teal-700 bg-teal-50 border-teal-200', dot: 'bg-teal-500' },
  cancelled: { label: 'Cancelled', badge: 'text-violet-700 bg-violet-50 border-violet-200', dot: 'bg-violet-500' },
};

type Tab = 'all' | 'active' | 'subscriptions' | 'completed';
const ACTIVE_STATUSES = ['pending', 'pending_review', 'approved', 'confirmed', 'in_progress'];

function bookingDisplayLocation(booking: Booking): string {
  const d = booking.details || {};
  const raw = [
    booking.location,
    typeof d.site_address === 'string' ? d.site_address : '',
    typeof d.delivery_address === 'string' ? d.delivery_address : '',
    typeof d.address === 'string' ? d.address : '',
    typeof d.destination === 'string' ? d.destination : '',
    [d.city, d.country].filter((x) => typeof x === 'string' && x.trim()).join(', '),
    typeof d.landmark === 'string' ? d.landmark : '',
    typeof d.port_of_entry === 'string' ? d.port_of_entry : '',
  ]
    .map((v) => (v || '').trim())
    .filter(Boolean);

  const unique: string[] = [];
  for (const part of raw) {
    const key = part.toLowerCase();
    if (unique.some((u) => u.toLowerCase() === key)) continue;
    const containedIdx = unique.findIndex((u) => key.includes(u.toLowerCase()) && key !== u.toLowerCase());
    if (containedIdx >= 0) {
      unique[containedIdx] = part;
      continue;
    }
    if (unique.some((u) => u.toLowerCase().includes(key))) continue;
    unique.push(part);
  }
  return unique.join(' · ');
}

function mapsSearchHref(location: string) {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(location)}`;
}

function mobileBookingPrice(booking: Booking) {
  const total = bookingTotalSle(booking.details);
  const paid = ['paid', 'verified'].includes(booking.payment_status || '');
  if (total == null) {
    return { amount: 'Quote pending', caption: 'Price to confirm', pending: true };
  }
  if (paid || booking.status === 'completed') {
    return { amount: moneySLE(total), caption: 'Paid', pending: false };
  }
  if (booking.payment_status === 'deposit_paid') {
    const due = bookingDueAmount(booking, 0);
    return {
      amount: moneySLE(due > 0 ? due : total),
      caption: due > 0 ? 'Balance due' : 'Deposit paid',
      pending: false,
    };
  }
  if (bookingNeedsPayment(booking)) {
    const due = bookingDueAmount(booking, 0);
    return { amount: moneySLE(due > 0 ? due : total), caption: 'Amount due', pending: false };
  }
  return { amount: moneySLE(total), caption: 'Total', pending: false };
}

export function MobileBookingsPage({ onNavigate, onRebook, initialExpandId, focusBookingId }: Props) {
  const { wallet_enabled } = useFeatureFlags();
  const { vibrate } = useHaptics();
  const { images: serviceImages } = useServiceBrandingImages();
  const [bookings, setBookings] = useState<Booking[]>([]);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<Tab>('all');
  const [search, setSearch] = useState('');
  const [expandedBooking, setExpandedBooking] = useState<string | null>(focusBookingId ?? initialExpandId ?? null);
  const [activeSubTab, setActiveSubTab] = useState<'tracker' | 'messages' | 'documents'>('tracker');
  const [reviewModal, setReviewModal] = useState<{ bookingId: string; serviceId: string; serviceName: string } | null>(null);
  const [reviewedBookings, setReviewedBookings] = useState<Set<string>>(new Set());
  const [walletBalance, setWalletBalance] = useState(0);
  const [subscriptions, setSubscriptions] = useState<Subscription[]>([]);
  const [subPickups, setSubPickups] = useState<{ subscription_id: string; scheduled_date: string; time_slot: string; status: string }[]>([]);
  const [subInvoices, setSubInvoices] = useState<{ id: string; subscription_id: string; invoice_number: string; amount_sle: number; amount_paid_sle: number; status: string }[]>([]);
  const [payingSubId, setPayingSubId] = useState<string | null>(null);
  const [fetchError, setFetchError] = useState('');
  const [cancelDeleteModal, setCancelDeleteModal] = useState<{ bookingId: string; status: string; serviceName: string } | null>(null);
  const [payBooking, setPayBooking] = useState<Booking | null>(null);
  const [paymentFailures, setPaymentFailures] = useState<Map<string, FailedPaymentAttempt>>(new Map());

  const fetchBookings = useCallback(async () => {
    const { data, error } = await supabase
      .from('bookings')
      .select('id, status, scheduled_date, scheduled_time, location, contact_name, contact_phone, contact_email, notes, created_at, service_id, details, deleted_at, cancellation_reason, payment_status, payment_method, amount_paid_sle, services(name, icon, slug)')
      .is('deleted_at', null)
      .order('created_at', { ascending: false })
      .limit(50);
    if (error) {
      setFetchError('Failed to load bookings. Pull down to retry.');
      setLoading(false);
      return;
    }
    setBookings((data as unknown as Booking[]) || []);
    const { data: { user } } = await supabase.auth.getUser();
    if (user) setPaymentFailures(await loadLatestFailedMonime(user.id, 'booking'));
    setLoading(false);
  }, []);

  const fetchReviews = useCallback(async () => {
    const { data } = await supabase.from('reviews').select('booking_id');
    if (data) setReviewedBookings(new Set(data.map((r) => r.booking_id)));
  }, []);

  const fetchWallet = useCallback(async () => {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return;
    const { data } = await supabase
      .from('wallet_transactions')
      .select('amount_sle')
      .eq('user_id', user.id)
      .eq('status', 'completed');
    const bal = (data || []).reduce((s, t: any) => s + Number(t.amount_sle), 0);
    setWalletBalance(bal);
  }, []);

  const paySubscription = async (subscriptionId: string) => {
    const invoice = subInvoices.find((row) => row.subscription_id === subscriptionId);
    if (!invoice) return;
    const balance = Math.max(0, Number(invoice.amount_sle) - Number(invoice.amount_paid_sle));
    if (balance <= 0) return;
    setPayingSubId(subscriptionId);
    try {
      await startMonimePayment(balance, 'invoice', invoice.id, invoice.invoice_number, { nextPage: 'smart-sort-subs', invoiceSource: 'smart_sort' });
    } catch {
      toast.info('We couldn’t confirm checkout opened. Check your Payments history before starting another payment.');
    } finally {
      setPayingSubId(null);
    }
  };

  const fetchSubscriptions = useCallback(async () => {
    const { data } = await supabase
      .from('smart_sort_subscriptions')
      .select('id, waste_type, bin_size_liters, frequency, time_slot, address, landmark, contact_phone, plan_name, plan_price_sle, status, created_at')
      .order('created_at', { ascending: false })
      .limit(20);
    setSubscriptions((data as Subscription[]) || []);
    const today = new Date().toISOString().slice(0, 10);
    const [pickupsRes, invoicesRes] = await Promise.all([
      supabase
        .from('smart_sort_pickups')
        .select('subscription_id, scheduled_date, time_slot, status')
        .gte('scheduled_date', today)
        .in('status', ['scheduled', 'assigned'])
        .order('scheduled_date', { ascending: true }),
      supabase
        .from('smart_sort_invoices')
        .select('id, subscription_id, invoice_number, amount_sle, amount_paid_sle, status')
        .in('status', ['pending', 'partial', 'overdue']),
    ]);
    setSubPickups(pickupsRes.data || []);
    setSubInvoices(invoicesRes.data || []);
  }, []);

  useEffect(() => {
    fetchBookings();
    fetchReviews();
    if (wallet_enabled) fetchWallet();
    fetchSubscriptions();
  }, [fetchBookings, fetchReviews, fetchWallet, fetchSubscriptions, wallet_enabled]);

  useEffect(() => {
    if (!focusBookingId) return;
    setExpandedBooking(focusBookingId);
    setActiveSubTab('tracker');
    setTab('all');
    setSearch('');
  }, [focusBookingId]);

  const filteredBookings = bookings.filter((b) => {
    if (focusBookingId) return b.id === focusBookingId;
    if (tab === 'active' && !ACTIVE_STATUSES.includes(b.status)) return false;
    if (tab === 'completed' && b.status !== 'completed') return false;
    if (tab === 'subscriptions') return false;
    if (search) {
      const q = search.toLowerCase();
      return (
        b.services?.name.toLowerCase().includes(q) ||
        (b.location || '').toLowerCase().includes(q) ||
        (b.contact_name || '').toLowerCase().includes(q)
      );
    }
    return true;
  });

  const WASTE_LABELS: Record<string, string> = {
    general: 'General Waste',
    recyclables: 'Recyclables',
    organic: 'Organic / Green',
    construction: 'Construction',
    ewaste: 'E-Waste',
    bulk: 'Bulk Items',
  };

  const filteredSubs = subscriptions.filter((s) => {
    if (search) {
      const q = search.toLowerCase();
      return (s.address || '').toLowerCase().includes(q) ||
        (s.plan_name || '').toLowerCase().includes(q) ||
        (WASTE_LABELS[s.waste_type] || '').toLowerCase().includes(q);
    }
    return true;
  });

  const handleRefresh = useCallback(async () => {
    vibrate('light');
    await Promise.all([
      fetchBookings(),
      fetchReviews(),
      fetchSubscriptions(),
      wallet_enabled ? fetchWallet() : Promise.resolve(),
    ]);
  }, [fetchBookings, fetchReviews, fetchSubscriptions, fetchWallet, wallet_enabled, vibrate]);

  const { ref: scrollRef, pulling, progress, refreshing } = usePullToRefresh({
    onRefresh: handleRefresh,
  });

  const toggleExpand = (id: string) => {
    vibrate('light');
    const opening = expandedBooking !== id;
    setExpandedBooking(opening ? id : null);
    setActiveSubTab('tracker');
    if (opening) void shareLocationForTracking().catch(() => undefined);
  };

  const activeCount = bookings.filter((b) => ACTIVE_STATUSES.includes(b.status)).length;
  const completedCount = bookings.filter((b) => b.status === 'completed').length;
  const subCount = subscriptions.filter((s) => s.status !== 'cancelled').length;

  const tabs: { id: Tab; label: string; count: number }[] = [
    { id: 'all', label: 'All Bookings', count: bookings.length },
    { id: 'active', label: 'Upcoming', count: activeCount },
    { id: 'subscriptions', label: 'Subscriptions', count: subCount },
    { id: 'completed', label: 'Completed', count: completedCount },
  ];

  if (loading) {
    return (
      <div className="flex flex-col min-h-full">
        <div className="px-4 pt-4 pb-2">
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">{focusBookingId ? 'Booking' : 'My Bookings'}</h1>
          <p className="text-xs text-slate-400 dark:text-slate-500 mt-0.5">Loading...</p>
        </div>
        <div className="px-4 pb-6 space-y-3">
          {Array.from({ length: 3 }).map((_, i) => (
            <BookingCardSkeleton key={i} />
          ))}
        </div>
      </div>
    );
  }

  if (fetchError && bookings.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center h-64 px-6 text-center">
        <AlertCircle className="w-8 h-8 text-red-400 mb-3" />
        <p className="text-sm text-slate-600 dark:text-slate-300">{fetchError}</p>
        <button
          onClick={() => { setFetchError(''); setLoading(true); fetchBookings(); }}
          className="mt-4 px-4 py-2 text-xs font-semibold text-blue-600 bg-blue-50 rounded-lg active:scale-95 transition-transform"
        >
          Retry
        </button>
      </div>
    );
  }

  const pullIndicatorHeight = refreshing ? 40 : pulling ? Math.round(progress * 40) : 0;

  return (
    <div ref={scrollRef} className="flex flex-col min-h-full bg-[#f5f8ff] dark:bg-slate-950 pb-6">
      <div
        className="flex items-center justify-center overflow-hidden transition-all duration-200"
        style={{ height: `${pullIndicatorHeight}px` }}
      >
        <RefreshCw
          className={`w-5 h-5 text-blue-500 transition-transform ${refreshing ? 'animate-spin' : ''}`}
          style={{ transform: `rotate(${progress * 180}deg)`, opacity: refreshing ? 1 : progress }}
        />
      </div>

      {!focusBookingId && (
      <div className="px-4 pt-3 pb-2 motion-safe:animate-[fadeInUp_0.35s_ease]">
        <div className="flex items-center justify-between gap-3">
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100 tracking-tight min-w-0 truncate">
            My Bookings
          </h1>
          <button
            onClick={() => onNavigate('services')}
            className="inline-flex items-center gap-1 px-3 py-2 rounded-full bg-slate-900 dark:bg-blue-600 text-white text-xs font-semibold shadow-sm active:scale-95 transition-transform flex-shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            Book
          </button>
        </div>
        <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
          Track, pay, and manage your services
        </p>
      </div>
      )}

      {!focusBookingId && (
      <div className="px-4 pb-2">
        <div className="relative">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 pointer-events-none" />
          <input
            type="text"
            inputMode="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search bookings..."
            className="w-full pl-9 pr-4 py-2.5 bg-white dark:bg-slate-800 dark:border-slate-700 border border-slate-200 rounded-xl text-sm focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none no-tap-highlight transition-all"
          />
        </div>
      </div>
      )}

      {!focusBookingId && wallet_enabled && (
        <div className="px-4 pb-2">
          <div className="flex items-center gap-2.5 bg-white dark:bg-slate-800 border border-slate-100 dark:border-slate-700 rounded-xl px-3.5 py-2.5 shadow-sm">
            <div className="w-7 h-7 bg-slate-900 dark:bg-slate-700 rounded-lg flex items-center justify-center flex-shrink-0">
              <Wallet className="w-3.5 h-3.5 text-white" />
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                Wallet: SLE {walletBalance.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 })}
              </p>
            </div>
            <button
              onClick={() => onNavigate('account')}
              className="text-xs font-medium text-blue-600 flex items-center gap-1 flex-shrink-0 active:scale-95 transition-transform"
            >
              Top up <Plus className="w-3 h-3" />
            </button>
          </div>
        </div>
      )}

      {!focusBookingId && (
      <div className="sticky top-0 z-20 bg-[#f5f8ff]/95 dark:bg-slate-950/95 backdrop-blur px-4 pb-3 pt-1">
        <div className="flex gap-2 overflow-x-auto mobile-scroll" style={{ scrollbarWidth: 'none' }}>
          {tabs.map((t) => (
            <button
              key={t.id}
              onClick={() => { vibrate('light'); setTab(t.id); }}
              className={`flex items-center gap-1.5 px-3.5 py-2 rounded-full text-xs font-semibold whitespace-nowrap transition-all active:scale-95 ${
                tab === t.id
                  ? 'bg-blue-600 text-white shadow-sm'
                  : 'bg-white dark:bg-slate-800 text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-slate-700'
              }`}
            >
              {t.label}
              <span className={`text-[10px] px-1.5 py-0.5 rounded-full ${
                tab === t.id ? 'bg-white/20 text-white' : 'bg-slate-100 dark:bg-slate-700'
              }`}
              >
                {t.count}
              </span>
            </button>
          ))}
        </div>
      </div>
      )}

      {!focusBookingId && tab === 'subscriptions' && (
        <div className="flex items-center justify-between gap-2 px-4 pb-2">
          <p className="text-xs text-slate-500 dark:text-slate-400 min-w-0">Recurring pickups</p>
          <button
            onClick={() => onNavigate('subscriptions')}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-300 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg active:scale-95 transition-transform flex-shrink-0"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Manage
          </button>
        </div>
      )}

      <div className={`flex-1 px-4 pb-6 ${focusBookingId ? 'pt-3' : ''}`}>
        {tab === 'subscriptions' ? (
          filteredSubs.length === 0 ? (
            <EmptyState
              icon={<Recycle className="w-6 h-6 text-slate-400" />}
              title={search ? 'No results found' : 'No subscriptions yet'}
              subtitle={search ? 'Try a different search term.' : 'Subscribe to a Smart Sort plan for regular scheduled waste collection.'}
              actionLabel={!search ? 'Browse Plans' : undefined}
              onAction={() => onNavigate('services')}
            />
          ) : (
            <div className="space-y-3">
              {filteredSubs.map((sub, i) => (
                <div
                  key={sub.id}
                  className="animate-slide-in-from-bottom"
                  style={{ animationDelay: `${i * 0.05}s` }}
                >
                  <SubscriptionLifecycle
                    subscription={sub as any}
                    onUpdated={fetchSubscriptions}
                    onNavigate={onNavigate}
                    nextPickup={subPickups.find((pickup) => pickup.subscription_id === sub.id) || null}
                    balanceSle={subInvoices
                      .filter((invoice) => invoice.subscription_id === sub.id)
                      .reduce((sum, invoice) => sum + Math.max(0, Number(invoice.amount_sle) - Number(invoice.amount_paid_sle)), 0)}
                    paying={payingSubId === sub.id}
                    onPay={() => { void paySubscription(sub.id); }}
                  />
                </div>
              ))}
            </div>
          )
        ) : filteredBookings.length === 0 ? (
          <EmptyState
            icon={<AlertCircle className="w-6 h-6 text-slate-400" />}
            title={focusBookingId ? 'Booking not found' : search ? 'No results found' : tab === 'all' ? 'No bookings yet' : `No ${tab} bookings`}
            subtitle={focusBookingId ? 'This booking is no longer on your account.' : search ? 'Try a different search term.' : tab === 'all' ? 'Browse our services and place your first booking to get started.' : 'Try switching to a different tab to see more results.'}
            actionLabel={!focusBookingId && tab === 'all' && !search ? 'Browse Services' : undefined}
            onAction={() => onNavigate('services')}
          />
        ) : (
          <div className="space-y-3">
            {filteredBookings.map((booking, i) => {
              const sc = statusConfig[booking.status] || statusConfig.pending;
              const isCompleted = booking.status === 'completed';
              const hasReview = reviewedBookings.has(booking.id);
              const isExpanded = focusBookingId === booking.id || expandedBooking === booking.id;
              const serviceImage = serviceImages[booking.services?.slug] || fallbackServiceImage(booking.services?.slug || 'smart-sort');
              const canRebook = isCompleted || booking.status === 'cancelled';
              const canCancel = !isCompleted && booking.status !== 'cancelled';
              const price = mobileBookingPrice(booking);
              const loc = bookingDisplayLocation(booking);

              return (
                <SwipeableBookingCard
                  key={booking.id}
                  onRebook={() => onRebook?.(booking)}
                  onCancel={() => setCancelDeleteModal({ bookingId: booking.id, status: booking.status, serviceName: booking.services.name })}
                  showRebook={canRebook}
                  showCancel={canCancel}
                >
                  <div
                    className="bg-white dark:bg-slate-800 rounded-2xl border border-slate-100 dark:border-slate-700 shadow-sm p-3 overflow-hidden motion-safe:animate-[fadeInUp_0.4s_ease-out_both] active:scale-[0.99] transition-transform"
                    style={{ animationDelay: `${Math.min(i, 8) * 0.05}s` }}
                  >
                    <div className="flex gap-3">
                      <img
                        src={serviceImage}
                        alt={booking.services.name}
                        className="w-16 h-16 rounded-xl object-cover flex-shrink-0"
                        loading="lazy"
                        onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }}
                      />

                      <div className="flex-1 min-w-0">
                        <div className="flex items-start justify-between gap-2">
                          <h3 className="text-[15px] font-bold text-slate-900 dark:text-slate-100 leading-snug break-words">
                            {booking.services.name}
                          </h3>
                          <span className={`inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-semibold rounded-full border flex-shrink-0 whitespace-nowrap ${sc.badge}`}>
                            <span className={`w-1.5 h-1.5 rounded-full ${sc.dot}`} />
                            {sc.label}
                          </span>
                        </div>

                        <span className="mt-1 flex items-center gap-1 text-[11px] text-slate-500">
                          <Calendar className="w-3 h-3 flex-shrink-0" />
                          <span className="min-w-0 break-words">
                            {new Date(booking.scheduled_date).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}
                            {booking.scheduled_time ? ` · ${booking.scheduled_time}` : ''}
                          </span>
                        </span>
                      </div>
                    </div>

                    {loc ? (
                      <a
                        href={mapsSearchHref(loc)}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={(e) => e.stopPropagation()}
                        className="mt-2.5 flex items-start gap-2 rounded-xl bg-slate-50 dark:bg-slate-900/60 px-3 py-2 active:scale-[0.99] transition-transform"
                      >
                        <MapPin className="w-3.5 h-3.5 text-blue-600 mt-0.5 flex-shrink-0" />
                        <span className="flex-1 min-w-0 text-[12px] leading-snug text-slate-700 dark:text-slate-200 break-words">
                          {loc}
                        </span>
                        <ExternalLink className="w-3 h-3 text-slate-400 mt-0.5 flex-shrink-0" />
                      </a>
                    ) : (
                      <div className="mt-2.5 flex items-start gap-2 rounded-xl bg-slate-50 dark:bg-slate-900/60 px-3 py-2">
                        <MapPin className="w-3.5 h-3.5 text-slate-400 mt-0.5 flex-shrink-0" />
                        <span className="text-[12px] text-slate-400">Location not set</span>
                      </div>
                    )}

                    {booking.status !== 'cancelled' && (
                      <div className="mt-2.5 px-1">
                        <JobProgress status={booking.status} compact />
                      </div>
                    )}

                    <div className="mt-2.5 flex items-center justify-between gap-3 rounded-xl bg-slate-50 dark:bg-slate-900/60 px-3 py-2">
                      <div className="min-w-0">
                        <p className={`text-[15px] font-bold leading-tight tabular-nums truncate ${
                          price.pending ? 'text-slate-500 dark:text-slate-400' : 'text-slate-900 dark:text-slate-100'
                        }`}>
                          {price.amount}
                        </p>
                        <p className="text-[11px] text-slate-500 truncate">{price.caption}</p>
                      </div>
                    </div>
                    {bookingNeedsPayment(booking) && !price.pending && (
                      <button
                        type="button"
                        onClick={() => setPayBooking(booking)}
                        className="mt-2 w-full min-h-[44px] rounded-xl text-sm font-semibold text-white bg-emerald-600 active:scale-[0.98] transition-transform"
                      >
                        {booking.payment_status === 'deposit_paid' ? 'Pay balance' : 'Pay'}
                      </button>
                    )}

                    <div className="mt-2 grid grid-cols-2 gap-2">
                      <button
                        onClick={() => toggleExpand(booking.id)}
                        className="h-9 rounded-lg text-[11px] font-semibold text-blue-700 bg-blue-50 border border-blue-100 active:scale-95 transition-transform inline-flex items-center justify-center gap-1 px-2"
                      >
                        <span className="truncate">{isExpanded ? 'Hide details' : 'Details'}</span>
                        <ChevronDown className={`w-3.5 h-3.5 flex-shrink-0 transition-transform duration-200 ${isExpanded ? 'rotate-180' : ''}`} />
                      </button>
                      <button
                        onClick={() => {
                          if (canRebook) onRebook?.(booking);
                          else if (booking.status === 'pending' || booking.status === 'pending_review') {
                            setCancelDeleteModal({ bookingId: booking.id, status: booking.status, serviceName: booking.services.name });
                          } else {
                            toggleExpand(booking.id);
                          }
                        }}
                        className={`h-9 rounded-lg text-[11px] font-semibold active:scale-95 transition-transform px-2 truncate ${
                          canRebook
                            ? 'text-blue-700 bg-white border border-blue-200'
                            : booking.status === 'pending' || booking.status === 'pending_review'
                              ? 'text-red-600 bg-white border border-red-200'
                              : 'text-blue-700 bg-white border border-blue-200'
                        }`}
                      >
                        {canRebook ? 'Book again' : booking.status === 'pending' || booking.status === 'pending_review' ? 'Cancel' : 'Manage'}
                      </button>
                    </div>

                    {isExpanded && (
                      <div className="mt-2 border-t border-slate-100 dark:border-slate-700 booking-expand">
                        <div className="flex">
                          {(['tracker', 'messages', 'documents'] as const).map((t) => (
                            <button
                              key={t}
                              onClick={() => { vibrate('light'); setActiveSubTab(t); }}
                              className={`flex-1 min-w-0 py-2.5 text-[11px] font-medium capitalize transition-colors ${
                                activeSubTab === t
                                  ? 'text-blue-700 border-b-2 border-blue-500 bg-blue-50/50 dark:bg-blue-900/20 dark:text-blue-400'
                                  : 'text-slate-500 dark:text-slate-400'
                              }`}
                            >
                              {t === 'tracker' && <Truck className="w-3 h-3 inline mr-1" />}
                              {t === 'messages' && <MessageSquare className="w-3 h-3 inline mr-1" />}
                              {t === 'documents' && <Paperclip className="w-3 h-3 inline mr-1" />}
                              <span className="truncate">{t}</span>
                            </button>
                          ))}
                        </div>
                        <div className="p-4 bg-slate-50/50 dark:bg-slate-900/50">
                          {activeSubTab === 'tracker' ? (
                            <div className="space-y-3">
                              {(booking.status === 'confirmed' || booking.status === 'in_progress') && (
                                <CrewTrackMap bookingId={booking.id} />
                              )}
                              <BookingTracker bookingId={booking.id} currentStatus={booking.status} />
                            </div>
                          ) : activeSubTab === 'messages' ? (
                            <MessageThread bookingId={booking.id} />
                          ) : (
                            <DocumentUpload bookingId={booking.id} serviceSlug={booking.services?.slug} />
                          )}
                        </div>

                        <div className="px-4 pb-3 flex flex-col gap-2">
                          {bookingNeedsPayment(booking) && paymentFailures.get(booking.id) && (
                            <FailedPaymentNote attempt={paymentFailures.get(booking.id)} />
                          )}
                          {bookingNeedsPayment(booking) && !price.pending && (
                            <button
                              type="button"
                              onClick={() => setPayBooking(booking)}
                              className="w-full min-h-[44px] rounded-xl text-sm font-semibold text-white bg-emerald-600 active:scale-[0.98] transition-transform"
                            >
                              {booking.payment_status === 'deposit_paid' ? 'Pay balance' : 'Pay now'}
                            </button>
                          )}
                          {(isCompleted || booking.status === 'cancelled') && (
                            <button
                              onClick={() => setCancelDeleteModal({ bookingId: booking.id, status: booking.status, serviceName: booking.services.name })}
                              className="h-8 px-3 rounded-lg text-[11px] font-semibold text-red-700 bg-red-50 border border-red-200 active:scale-95 transition-transform dark:bg-red-900/30 dark:border-red-800 dark:text-red-400"
                            >
                              <span className="inline-flex items-center gap-1">
                                <Trash2 className="w-3 h-3" />
                                Delete
                              </span>
                            </button>
                          )}
                          {isCompleted && !hasReview && (
                            <button
                              onClick={() => setReviewModal({
                                bookingId: booking.id,
                                serviceId: booking.service_id,
                                serviceName: booking.services.name,
                              })}
                              className="h-8 px-3 rounded-lg text-[11px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 active:scale-95 transition-transform dark:bg-amber-900/30 dark:border-amber-800 dark:text-amber-400"
                            >
                              <span className="inline-flex items-center gap-1">
                                <Star className="w-3 h-3" />
                                Review
                              </span>
                            </button>
                          )}
                          {isCompleted && hasReview && (
                            <span className="inline-flex items-center gap-1 h-8 px-3 text-[11px] text-emerald-600 bg-emerald-50 rounded-lg dark:bg-emerald-900/30 dark:text-emerald-400">
                              <Star className="w-3 h-3 fill-emerald-500" /> Reviewed
                            </span>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                </SwipeableBookingCard>
              );
            })}
          </div>
        )}
      </div>

      <button
        onClick={() => onNavigate('services')}
        className="fixed bottom-24 right-5 w-14 h-14 bg-slate-900 dark:bg-blue-600 text-white rounded-2xl shadow-xl flex items-center justify-center active:scale-90 transition-transform z-30"
      >
        <Plus className="w-6 h-6" />
      </button>

      {reviewModal && (
        <ReviewModal
          bookingId={reviewModal.bookingId}
          serviceId={reviewModal.serviceId}
          serviceName={reviewModal.serviceName}
          onClose={() => setReviewModal(null)}
          onSuccess={() => {
            setReviewModal(null);
            fetchReviews();
          }}
        />
      )}

      {payBooking && (
        <BookingPayNowModal
          bookingId={payBooking.id}
          amount={bookingDueAmount(payBooking)}
          depositAmount={bookingDepositAmount(payBooking)}
          serviceName={payBooking.services.name}
          serviceSlug={payBooking.services.slug}
          onClose={() => setPayBooking(null)}
          onPaid={() => { setPayBooking(null); fetchBookings(); }}
        />
      )}

      {cancelDeleteModal && (
        <CancelDeleteBookingModal
          bookingId={cancelDeleteModal.bookingId}
          bookingStatus={cancelDeleteModal.status}
          serviceName={cancelDeleteModal.serviceName}
          onClose={() => setCancelDeleteModal(null)}
          onSuccess={() => {
            setCancelDeleteModal(null);
            fetchBookings();
          }}
        />
      )}
    </div>
  );
}

function EmptyState({
  icon, title, subtitle, actionLabel, onAction,
}: {
  icon: React.ReactNode;
  title: string;
  subtitle: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <div className="bg-white dark:bg-slate-800 rounded-2xl border border-slate-100 dark:border-slate-700 p-10 text-center">
      <div className="inline-flex items-center justify-center w-14 h-14 bg-slate-100 dark:bg-slate-700 rounded-full mb-4">
        {icon}
      </div>
      <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">{title}</h3>
      <p className="mt-2 text-slate-500 dark:text-slate-400 text-sm">{subtitle}</p>
      {actionLabel && (
        <button
          onClick={onAction}
          className="mt-5 inline-flex items-center gap-2 px-4 py-2.5 bg-slate-900 dark:bg-blue-600 text-white font-semibold rounded-xl active:scale-95 transition-transform text-sm"
        >
          <Plus className="w-4 h-4" />
          {actionLabel}
        </button>
      )}
    </div>
  );
}
