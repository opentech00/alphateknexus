import { useState, useEffect, useCallback, useRef, type ReactNode } from 'react';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import { ThemeProvider } from './contexts/ThemeContext';
import { Loader2, AlertTriangle, X, CheckCircle2, XCircle } from 'lucide-react';
import { StatusOrb } from './components/checkout/CheckoutUi';
import { LoginPage } from './pages/LoginPage';
import { RegisterPage } from './pages/RegisterPage';
import { ForgotPasswordPage } from './pages/ForgotPasswordPage';
import { ResetPasswordPage } from './pages/ResetPasswordPage';
import { TwoFactorPage } from './pages/TwoFactorPage';
import { EmailVerificationPage } from './pages/EmailVerificationPage';
import { PhoneOtpModal } from './components/auth/PhoneOtpModal';
import { ServicesPage } from './pages/ServicesPage';
import { DashboardPage } from './pages/DashboardPage';
import { BookingsPage } from './pages/BookingsPage';
import { AccountPage } from './pages/AccountPage';
import { CalendarPage } from './pages/CalendarPage';
import { BookingPage } from './pages/BookingPage';
import { SmartSortSubscriptionsPage } from './pages/SmartSortSubscriptionsPage';
import { BillingPage } from './pages/BillingPage';
import { QuotesPage } from './pages/QuotesPage';
import { ClientInboxPage } from './pages/ClientInboxPage';
import { PaymentsHub } from './components/client/PaymentsHub';
import { PaymentReturnPage } from './pages/PaymentReturnPage';
import { TopNav } from './components/TopNav';
import { parsePaymentReturnHref, parsePaymentReturnLocation, type PaymentReturnLink } from './lib/paymentReturn';
import { CHECKOUT_OPEN_EVENT, PAYMENT_RETURN_EVENT, emitCheckoutClose, notifyOpenerOfCheckoutReturn, openPaymentReturnInPlace } from './lib/checkoutBridge';
import { isClientPwaPage } from './lib/pwa';
import { MobileShell } from './components/mobile/MobileShell';
import { SplashScreen } from './components/mobile/SplashScreen';
import { ToastContainer } from './components/toast/ToastContainer';
import { registerToastNotificationOpener } from './components/toast/toast';
import { destinationForClientNotification } from './lib/notificationDestinations';
import {
  campaignIdFromNotification,
  openCampaignDestination,
  trackCampaignEvent,
  type CampaignChannel,
} from './lib/campaigns';
import { IdleWarningModal } from './components/IdleWarningModal';
import { PwaProvider } from './components/pwa/PwaProvider';
import { MonimeCheckoutHost } from './components/checkout/MonimeCheckoutHost';
import { ErrorBoundary } from './components/ErrorBoundary';
import { PortalMaintenanceScreen } from './components/PortalMaintenanceScreen';
import { PortalCautionStack } from './components/CautionBanner';
import { usePortalSettings } from './hooks/usePortalSettings';
import { useCompactViewport } from './hooks/useCompactViewport';
import { isCompactViewport } from './lib/viewport';
import { App as CapApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';


function FailedLoginBanner() {
  const { failedLoginAlert, dismissFailedLoginAlert } = useAuth();
  if (!failedLoginAlert) return null;

  const dateStr = new Date(failedLoginAlert.date).toLocaleDateString(undefined, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });

  return (
    <div className="fixed top-0 left-0 right-0 z-[9990] bg-amber-50 dark:bg-amber-950/80 border-b border-amber-200 px-4 py-3 shadow-sm">
      <div className="max-w-4xl mx-auto flex items-start gap-3">
        <AlertTriangle className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
        <div className="flex-1 min-w-0">
          <p className="text-sm font-semibold text-amber-900">Failed sign-in attempt detected</p>
          <p className="text-xs text-amber-700 mt-0.5">
            We blocked a sign-in attempt on {dateStr} from {failedLoginAlert.device}.
            If this was not you, please change your password immediately.
          </p>
        </div>
        <button
          onClick={dismissFailedLoginAlert}
          className="p-1 rounded-lg text-amber-500 hover:text-amber-700 hover:bg-amber-100 transition-colors flex-shrink-0"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
}

function IdleWarningWrapper() {
  const { idleWarningVisible, idleWarningSecondsLeft, dismissIdleWarning, signOut } = useAuth();
  return (
    <IdleWarningModal
      visible={idleWarningVisible}
      secondsLeft={idleWarningSecondsLeft}
      onStaySignedIn={dismissIdleWarning}
      onSignOut={signOut}
    />
  );
}

function ClientShell({
  page,
  onNavigate,
  mobileOverflow = 'auto',
  mobile,
  desktop,
}: {
  page: string;
  onNavigate: (p: string) => void;
  mobileOverflow?: 'auto' | 'hidden';
  mobile: ReactNode;
  desktop: ReactNode;
}) {
  const portal = usePortalSettings();
  const { isAdmin } = useAuth();
  const compact = useCompactViewport();
  const cautionProps = {
    announcementEnabled: portal.portal_announcement_enabled,
    announcement: portal.portal_announcement,
    portalClosed: !portal.portal_enabled && isAdmin,
  };
  if (compact) {
    return (
      <div
        className="app-viewport bg-slate-50 overflow-hidden"
      >
        <div className="flex-shrink-0 safe-area-pt">
          <PortalCautionStack {...cautionProps} />
        </div>
        <div className={`flex-1 min-h-0 relative ${mobileOverflow === 'hidden' ? 'overflow-hidden' : 'overflow-y-auto overscroll-y-contain mobile-scroll'}`}>{mobile}</div>
        <IdleWarningWrapper />
        <FailedLoginBanner />
      </div>
    );
  }
  return (
    <>
      <div className="min-h-screen bg-slate-50">
        <TopNav currentPage={page} onNavigate={onNavigate} devAdmin={false} onToggleDevAdmin={() => {}} />
        <main className="pt-16 min-h-screen">
          <PortalCautionStack {...cautionProps} />
          {desktop}
        </main>
      </div>
      <IdleWarningWrapper />
      <FailedLoginBanner />
    </>
  );
}

function FieldPaidScreen({ cancelled }: { cancelled: boolean }) {
  return (
    <div className="min-h-screen flex items-center justify-center bg-slate-50 px-4 py-10">
      <div className="max-w-sm w-full bg-white border border-slate-200 rounded-3xl p-8 text-center shadow-sm animate-slideUp">
        <StatusOrb tone={cancelled ? 'amber' : 'emerald'}>
          {cancelled ? <XCircle className="w-9 h-9" /> : <CheckCircle2 className="w-9 h-9" />}
        </StatusOrb>
        <h1 className="text-xl font-bold text-slate-900">{cancelled ? 'Payment cancelled' : 'Payment sent'}</h1>
        <p className="mt-3 text-sm text-slate-500 leading-relaxed">
          {cancelled
            ? 'No money was taken. Let the Alphatek crew know and they can show you a new code.'
            : 'Thank you. The Alphatek crew will see the confirmation on their device. You can close this page.'}
        </p>
      </div>
    </div>
  );
}

function PortalContent() {
  const { user, isAdmin, loading, needs2FA, needsEmailVerification, needsPhoneVerification, pending2FAEmail, pending2FAPassword, clear2FA, refreshVerification, signOut, profile } = useAuth();
  const portal = usePortalSettings();
  const [paymentReturn, setPaymentReturn] = useState(() => ({ link: parsePaymentReturnLocation(), revision: 0 }));
  const acceptedReturn = useRef(paymentReturn.link);
  const [page, setPage] = useState(() => {
    if (parsePaymentReturnLocation()?.kind === 'payment-return') return 'payment-return';
    const fromQuery = new URLSearchParams(window.location.search).get('page');
    return isClientPwaPage(fromQuery) ? fromQuery : 'home';
  });
  const [authView, setAuthView] = useState<'login' | 'register' | 'forgot' | 'reset'>('login');
  const [bookingService, setBookingService] = useState<any>(null);
  const [bookingMode, setBookingMode] = useState<'hire' | 'quote' | 'pickup' | 'subscribe'>('hire');
  const [rebookData, setRebookData] = useState<any>(null);

  const openCampaignFromNotice = (ctaPage: unknown) => {
    void openCampaignDestination(ctaPage, {
      onNavigate: setPage,
      onSelectService: (service) => {
        setBookingService(service);
        setBookingMode('hire');
        setPage('booking');
      },
    });
  };

  useEffect(() => {
    return registerToastNotificationOpener((n) => {
      const campaignId = campaignIdFromNotification(n);
      if (campaignId) {
        trackCampaignEvent(campaignId, 'click', 'notification');
        openCampaignFromNotice(n.metadata?.cta_page);
        return;
      }
      setPage(destinationForClientNotification(n));
    });
  }, []);

  useEffect(() => {
    const onNotificationTap = (event: Event) => {
      const detail = (event as CustomEvent<{
        screen?: string;
        campaignId?: string;
        ctaPage?: string;
      }>).detail || {};
      if (detail.campaignId) {
        trackCampaignEvent(detail.campaignId, 'click', 'push');
        openCampaignFromNotice(detail.ctaPage || detail.screen);
        return;
      }
      const next = detail.screen === 'booking' ? 'bookings' : detail.screen;
      if (next) setPage(next);
    };
    window.addEventListener('app-notification-tap', onNotificationTap);
    return () => window.removeEventListener('app-notification-tap', onNotificationTap);
  }, []);

  useEffect(() => {
    if (!user) return;
    const params = new URLSearchParams(window.location.search);
    const campaignId = params.get('campaign');
    const rawChannel = params.get('campaign_channel');
    const channel: CampaignChannel = rawChannel === 'email' || rawChannel === 'push' || rawChannel === 'share'
      ? rawChannel
      : 'notification';
    if (campaignId) trackCampaignEvent(campaignId, 'click', channel);
  }, [user]);

  useEffect(() => {
    const accept = (link: PaymentReturnLink) => {
      if (acceptedReturn.current?.ref === link.ref && acceptedReturn.current?.status === link.status) return;
      acceptedReturn.current = link;
      emitCheckoutClose();
      setPaymentReturn(previous => ({ link, revision: previous.revision + 1 }));
      setPage('payment-return');
    };
    const onReturn = (event: Event) => {
      const { ref, status } = (event as CustomEvent<Pick<PaymentReturnLink, 'ref' | 'status'>>).detail;
      accept({ kind: 'payment-return', ref, status });
    };
    const onLocation = () => {
      const link = parsePaymentReturnLocation();
      if (link?.kind === 'payment-return') accept(link);
      else {
        acceptedReturn.current = null;
        const fromQuery = new URLSearchParams(window.location.search).get('page');
        setPage(previous => previous === 'payment-return' ? (isClientPwaPage(fromQuery) ? fromQuery : 'payments') : previous);
      }
    };
    const onCheckoutOpen = () => { acceptedReturn.current = null; };
    window.addEventListener(CHECKOUT_OPEN_EVENT, onCheckoutOpen);
    window.addEventListener(PAYMENT_RETURN_EVENT, onReturn);
    window.addEventListener('popstate', onLocation);
    window.addEventListener('hashchange', onLocation);
    return () => {
      window.removeEventListener(CHECKOUT_OPEN_EVENT, onCheckoutOpen);
      window.removeEventListener(PAYMENT_RETURN_EVENT, onReturn);
      window.removeEventListener('popstate', onLocation);
      window.removeEventListener('hashchange', onLocation);
    };
  }, []);

  useEffect(() => {
    const link = paymentReturn.link;
    if (page !== 'payment-return' || !link?.status) return;
    // Let an existing checkout host verify in its own authenticated shell.
    return notifyOpenerOfCheckoutReturn(link.ref, link.status);
  }, [page, paymentReturn]);

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    let removed = false;
    let warmReturn = false;
    const handleUrl = (url: string) => {
      if (removed) return false;
      const link = parsePaymentReturnHref(url);
      if (link?.kind !== 'payment-return') return false;
      openPaymentReturnInPlace(link);
      return true;
    };
    const pending = CapApp.addListener('appUrlOpen', ({ url }) => {
      if (handleUrl(url)) warmReturn = true;
    });
    void CapApp.getLaunchUrl().then(launch => {
      if (!warmReturn && launch?.url) handleUrl(launch.url);
    }).catch(() => { /* no native launch link */ });
    return () => {
      removed = true;
      void pending.then(handle => handle.remove()).catch(() => { /* no native listener */ });
    };
  }, []);

  const isMobile = useCompactViewport();
  const leavePaymentReturn = useCallback((next: string) => {
    acceptedReturn.current = null;
    window.history.replaceState({}, '', next === 'payments' ? '/?page=payments' : '/');
    setPage(next);
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('reset') === 'true') {
      setAuthView('reset');
    }
    const link = parsePaymentReturnLocation();
    if (link?.kind === 'payment-return') {
      setPage('payment-return');
      return;
    }
    const fromQuery = params.get('page');
    if (isClientPwaPage(fromQuery)) setPage(fromQuery);
  }, []);

  const [fieldPaidStatus] = useState(() => {
    const link = parsePaymentReturnLocation();
    return link?.kind === 'field-paid' ? (link.status || 'success') : null;
  });

  const [showSplash, setShowSplash] = useState(() => {
    try {
      return isCompactViewport() && localStorage.getItem('atn-onboarded') !== '1';
    } catch { return false; }
  });
  const dismissSplash = () => {
    setShowSplash(false);
    try { localStorage.setItem('atn-onboarded', '1'); } catch {}
  };

  if (fieldPaidStatus) {
    return <FieldPaidScreen cancelled={fieldPaidStatus === 'cancel'} />;
  }

  if (showSplash && isMobile && !loading && !user && page !== 'payment-return') {
    return (
      <SplashScreen
        onGetStarted={dismissSplash}
        onLogin={() => { dismissSplash(); setAuthView('login'); }}
      />
    );
  }

  if (loading) {
    return (
      <div className="app-screen flex items-center justify-center bg-slate-50">
        <Loader2 className="w-7 h-7 animate-spin text-slate-400" />
      </div>
    );
  }

  if (portal.loaded && !portal.portal_enabled && !isAdmin && page !== 'payment-return') {
    return (
      <PortalMaintenanceScreen
        companyName={portal.portal_company_name}
        supportEmail={portal.portal_support_email || undefined}
        onSignOut={user ? () => { void signOut(); } : undefined}
      />
    );
  }

  if (!user) {
    if (needs2FA) {
      return (
        <TwoFactorPage
          email={pending2FAEmail}
          password={pending2FAPassword}
          onBack={() => { clear2FA(); setAuthView('login'); }}
          onSuccess={() => { clear2FA(); }}
        />
      );
    }

    if (authView === 'reset') {
      return <ResetPasswordPage onBack={() => setAuthView('login')} />;
    }

    if (authView === 'forgot') {
      return <ForgotPasswordPage onBack={() => setAuthView('login')} />;
    }

    return authView === 'login' || !portal.registration_enabled ? (
      <LoginPage
        onSwitch={() => setAuthView('register')}
        onForgot={() => setAuthView('forgot')}
        allowRegister={portal.registration_enabled}
        companyName={portal.portal_company_name}
        tagline={portal.portal_tagline}
      />
    ) : (
      <RegisterPage onNavigate={() => setAuthView('login')} companyName={portal.portal_company_name} />
    );
  }

  if (needsPhoneVerification && user && portal.require_phone_verification) {
    return (
      <PhoneOtpModal
        phone={profile?.phone_e164 || profile?.phone || (typeof user.user_metadata?.phone === 'string' ? user.user_metadata.phone : '')}
        onBack={() => { void signOut(); setAuthView('login'); }}
        onVerified={() => { void refreshVerification(); }}
      />
    );
  }

  if (needsEmailVerification && user && portal.require_email_verification) {
    return (
      <EmailVerificationPage
        email={user.email || ''}
        onBack={() => { signOut(); setAuthView('login'); }}
        onVerified={() => { refreshVerification(); }}
      />
    );
  }

  if (page === 'payment-return') {
    return (
      <PaymentReturnPage
        key={`${user.id}:${paymentReturn.revision}`}
        reference={paymentReturn.link?.ref ?? ''}
        userId={user.id}
        onNavigate={leavePaymentReturn}
      />
    );
  }

  const handleNavigate = (p: string) => {
    setPage(p);
  };

  const handleSelectService = (svc: any, mode: 'hire' | 'quote' | 'pickup' | 'subscribe' = 'hire') => {
    setBookingService(svc);
    setBookingMode(mode);
    setPage('booking');
  };

  const handleQuickBook = (serviceId: string, preset: any) => {
    setRebookData(preset);
    setPage('booking');
  };

  const handleRebook = (booking: any) => {
    setRebookData(booking);
    setPage('booking');
  };

  if (page === 'booking') {
    return (
      <ClientShell
        page={page}
        onNavigate={handleNavigate}
        mobile={<BookingPage service={bookingService} onNavigate={handleNavigate} rebookData={rebookData} mode={bookingMode} />}
        desktop={<BookingPage service={bookingService} onNavigate={handleNavigate} rebookData={rebookData} mode={bookingMode} />}
      />
    );
  }

  const receiptId = page === 'payments' ? new URLSearchParams(window.location.search).get('receipt') ?? undefined : undefined;
  const mobilePayTab = isMobile && (page === 'billing' || page === 'quotes' || page === 'payments');
  if (!mobilePayTab && (page === 'billing' || page === 'quotes' || page === 'support' || page === 'payments')) {
    const body = page === 'billing'
      ? <BillingPage onBack={() => setPage('home')} />
      : page === 'quotes'
        ? <QuotesPage onBack={() => setPage('home')} />
        : page === 'payments'
          ? (
            <div className="max-w-5xl mx-auto px-4 sm:px-6 py-5 sm:py-8">
              <PaymentsHub initialTab={receiptId ? 'receipts' : 'wallet'} initialReceiptId={receiptId} showTitle onNavigate={handleNavigate} />
            </div>
          )
          : <ClientInboxPage onBack={() => setPage('home')} />;
    return (
      <ClientShell
        page={page}
        onNavigate={handleNavigate}
        mobile={body}
        desktop={body}
      />
    );
  }

  if (page === 'smart-sort-subs') {
    return (
      <ClientShell
        page={page}
        onNavigate={handleNavigate}
        mobile={<SmartSortSubscriptionsPage onNavigate={handleNavigate} />}
        desktop={<SmartSortSubscriptionsPage onNavigate={handleNavigate} />}
      />
    );
  }

  return (
    <ClientShell
      page={page}
      onNavigate={handleNavigate}
      mobileOverflow="hidden"
      mobile={
        <MobileShell
          page={page}
          initialReceiptId={receiptId}
          onNavigate={handleNavigate}
          onSelectService={handleSelectService}
          onRebook={handleRebook}
          onQuickBook={handleQuickBook}
        />
      }
      desktop={
        <>
          {page === 'home'     && <DashboardPage onNavigate={handleNavigate} onSelectService={handleSelectService} onQuickBook={handleQuickBook} />}
          {page === 'services' && <ServicesPage onNavigate={handleNavigate} onSelectService={handleSelectService} />}
          {page === 'bookings' && <BookingsPage onNavigate={handleNavigate} onRebook={handleRebook} />}
          {page === 'account'  && <AccountPage onNavigate={handleNavigate} onQuickBook={handleQuickBook} />}
          {page === 'calendar' && <CalendarPage onNavigate={handleNavigate} />}
        </>
      }
    />
  );
}

export default function App() {
  return (
    <AuthProvider>
      <ThemeProvider>
        <PortalContent />
        <MonimeCheckoutHost />
        <ToastContainer />
        <ErrorBoundary fallback={null}>
          <PwaProvider />
        </ErrorBoundary>
      </ThemeProvider>
    </AuthProvider>
  );
}
