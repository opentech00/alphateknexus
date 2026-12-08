import { useState, useEffect, type ReactNode } from 'react';
import {
  Home, ClipboardList, Clock, Bell, BarChart3, WifiOff, RefreshCw, Zap,
  ShieldAlert, Loader2, ArrowLeft, LogOut, User, X,
} from 'lucide-react';
import { useAuth } from '../contexts/EmployeeAuthContext';
import { LoginPage } from '../pages/LoginPage';
import { ChangePasswordPage } from '../pages/ChangePasswordPage';
import { IdleWarningModal } from '../../components/IdleWarningModal';
import { FieldStaffProvider, useFieldStaff } from './FieldStaffContext';
import { ToastContainer } from '../../components/toast/ToastContainer';
import { registerToastNotificationOpener } from '../../components/toast/toast';
import { FieldClockInPrompt } from '../components/FieldClockInPrompt';
import { initPushNotifications } from '../../lib/pushNotifications';
import { useAppLogo } from '../../lib/media';
import { BrandLogo } from '../../components/BrandLogo';
import { FIELD_OPS_CHANNEL, usePresence } from '../../lib/presence';
import { transformedMediaUrl } from '../../lib/storageUrls';
import { DashboardScreen } from './screens/DashboardScreen';
import { JobsScreen } from './screens/JobsScreen';
import { JobDetailScreen } from './screens/JobDetailScreen';
import { AttendanceScreen } from './screens/AttendanceScreen';
import { InboxScreen } from './screens/InboxScreen';
import { unreadMessageCount } from '../../lib/bookingThread';
import { PerformanceScreen } from './screens/PerformanceScreen';
import { IncidentReportScreen } from './screens/IncidentReportScreen';
import { DispatchOffersScreen } from './screens/DispatchOffersScreen';

type Tab = 'dashboard' | 'jobs' | 'inbox';
type Overlay = 'offers' | 'attendance' | 'performance' | null;

function OverlayShell({ title, onBack, children }: { title: string; onBack: () => void; children: ReactNode }) {
  return (
    <div className="app-viewport bg-slate-50 overflow-hidden">
      <header className="shell-safe-header bg-white border-b border-slate-200 px-3 py-1.5 flex items-center gap-2 sticky top-0 z-20">
        <button type="button" onClick={onBack} className="p-2 rounded-lg text-slate-600" aria-label="Back">
          <ArrowLeft className="w-5 h-5" />
        </button>
        <p className="font-bold text-slate-900 text-sm">{title}</p>
      </header>
      <main className="flex-1 overflow-y-auto min-h-0">{children}</main>
    </div>
  );
}

function FieldStaffContent() {
  const { employee, signOut, hasCapability } = useAuth();
  const { url: logoUrl } = useAppLogo();
  const { loading, error, online, pendingSync, refresh, assignments, incidents } = useFieldStaff();
  const [tab, setTab] = useState<Tab>('dashboard');
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [lastJobId, setLastJobId] = useState<string | null>(null);
  const [showIncident, setShowIncident] = useState(false);
  const [overlay, setOverlay] = useState<Overlay>(null);
  const [showProfile, setShowProfile] = useState(false);
  const activeJob = assignments.find((a) => ['accepted', 'in_progress', 'paused'].includes(a.status));
  const livePeers = usePresence({
    channel: FIELD_OPS_CHANNEL,
    key: employee ? `field:${employee.id}` : null,
    meta: employee ? {
      employeeId: employee.id,
      name: employee.full_name,
      role: 'field',
      photoUrl: employee.photo_url,
      jobId: activeJob?.id || null,
      onlineAt: new Date().toISOString(),
    } : null,
    track: online,
  });
  const liveCount = livePeers.filter((p) => p.role === 'field').length;

  useEffect(() => {
    return registerToastNotificationOpener(() => {
      setOverlay(null);
      setSelectedJobId(null);
      setShowIncident(false);
      setTab('inbox');
    });
  }, []);

  useEffect(() => {
    if (employee) {
      initPushNotifications('field').catch(() => {});
    }
  }, [employee]);

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50">
        <div className="flex flex-col items-center gap-3">
          <BrandLogo src={logoUrl} alt="Alphatek Nexus" className="w-12 h-12" />
          <div className="w-8 h-8 border-3 border-emerald-500 border-t-transparent rounded-full animate-spin" />
          <p className="text-sm text-slate-400">Loading your workspace…</p>
        </div>
      </div>
    );
  }

  const openJob = (id: string) => {
    setSelectedJobId(id);
    setLastJobId(id);
    setTab('jobs');
    setOverlay(null);
    setShowIncident(false);
  };

  const selectedJob = assignments.find((a) => a.id === selectedJobId);
  const jobsBadge = assignments.filter((a) =>
    ['assigned', 'accepted', 'in_progress', 'paused'].includes(a.status)
  ).length;
  const [unreadMessages, setUnreadMessages] = useState(0);
  useEffect(() => { void unreadMessageCount().then(setUnreadMessages); }, [assignments.length]);
  const inboxBadge = assignments.filter((a) =>
    ['assigned', 'pending_review', 'rejected'].includes(a.status)
  ).length + incidents.length + unreadMessages;

  const handleTab = (next: Tab) => {
    if (next === 'jobs') {
      if (tab === 'jobs' && selectedJobId) {
        setSelectedJobId(null);
      } else if (tab !== 'jobs' && lastJobId && assignments.some((a) => a.id === lastJobId)) {
        setSelectedJobId(lastJobId);
      }
    } else {
      setSelectedJobId(null);
    }
    setTab(next);
  };

  let body: ReactNode;
  if (showIncident) {
    body = <IncidentReportScreen onBack={() => setShowIncident(false)} />;
  } else if (overlay === 'offers') {
    body = (
      <OverlayShell title="Offers" onBack={() => setOverlay(null)}>
        <DispatchOffersScreen />
      </OverlayShell>
    );
  } else if (overlay === 'attendance') {
    body = (
      <OverlayShell title="Attendance" onBack={() => setOverlay(null)}>
        <AttendanceScreen />
      </OverlayShell>
    );
  } else if (overlay === 'performance') {
    body = (
      <OverlayShell title="Performance" onBack={() => setOverlay(null)}>
        <PerformanceScreen />
      </OverlayShell>
    );
  } else {
    const navItems: { key: Tab; label: string; icon: typeof Home; badge?: number }[] = [
      { key: 'dashboard', label: 'Home', icon: Home },
      ...(hasCapability('field.jobs') ? [{ key: 'jobs' as Tab, label: 'Jobs', icon: ClipboardList, badge: jobsBadge }] : []),
      { key: 'inbox', label: 'Inbox', icon: Bell, badge: inboxBadge },
    ];

    body = (
    <div className="app-viewport bg-slate-50 overflow-hidden">

      <header className="shell-safe-header bg-white border-b border-slate-200 px-3 py-1.5 flex items-center justify-between sticky top-0 z-20">
        <div className="flex items-center gap-2 min-w-0">
          {selectedJobId ? (
            <>
              <button type="button" onClick={() => setSelectedJobId(null)} className="p-1.5 rounded-lg text-slate-600" aria-label="Back">
                <ArrowLeft className="w-5 h-5" />
              </button>
              <p className="font-bold text-slate-900 text-sm leading-tight truncate">
                {selectedJob?.service_name || 'Job'}
              </p>
            </>
          ) : (
            <>
              <BrandLogo src={logoUrl} alt="Alphatek Nexus" className="w-8 h-8 rounded-lg p-0.5 flex-shrink-0 home-brand-logo" />
              <p className="font-bold text-slate-900 text-sm leading-tight truncate">
                Field
                {online && (
                  <span className="ml-1.5 inline-flex items-center gap-1 normal-case font-semibold tracking-normal text-[10px] text-emerald-700 bg-emerald-50 px-1.5 py-0.5 rounded-full align-middle">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                    Live{liveCount > 1 ? ` · ${liveCount}` : ''}
                  </span>
                )}
              </p>
            </>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {!online ? (
            <span className="flex items-center gap-1 text-[11px] font-medium text-amber-600 bg-amber-50 px-2 py-1 rounded-lg">
              <WifiOff className="w-3.5 h-3.5" /> Offline
            </span>
          ) : pendingSync > 0 ? (
            <button
              onClick={() => refresh()}
              className="flex items-center gap-1 text-[11px] font-medium text-blue-600 bg-blue-50 px-2 py-1 rounded-lg"
            >
              <RefreshCw className="w-3.5 h-3.5 animate-spin" /> {pendingSync}
            </button>
          ) : null}
          <button type="button" onClick={() => setShowProfile(true)} className="p-0.5" aria-label="Profile">
            {employee?.photo_url ? (
              <img src={transformedMediaUrl(employee.photo_url, 64)} alt="" className="w-8 h-8 rounded-full object-cover" />
            ) : (
              <div className="w-8 h-8 bg-slate-200 rounded-full flex items-center justify-center">
                <span className="text-xs font-semibold text-slate-600">{employee?.full_name?.[0]?.toUpperCase()}</span>
              </div>
            )}
          </button>
        </div>
      </header>

      {error && (
        <div className="bg-red-50 border-b border-red-200 px-4 py-2 text-sm text-red-600 text-center">
          {error}
        </div>
      )}

      <main className="flex-1 overflow-hidden min-h-0">
        {selectedJobId ? (
          <JobDetailScreen
            assignmentId={selectedJobId}
            onBack={() => setSelectedJobId(null)}
            embedded
          />
        ) : (
          <div className="h-full overflow-y-auto">
            {tab === 'dashboard' && (
              <DashboardScreen
                onOpenJob={openJob}
                onReportIncident={hasCapability('field.incidents') ? () => setShowIncident(true) : undefined}
                onViewStats={() => setOverlay('performance')}
                onOpenOffers={hasCapability('field.jobs') ? () => setOverlay('offers') : undefined}
              />
            )}
            {tab === 'jobs' && <JobsScreen onOpenJob={openJob} />}
            {tab === 'inbox' && <InboxScreen onOpenJob={openJob} />}
          </div>
        )}
      </main>

      <nav className="flex-shrink-0 w-full bg-white border-t border-slate-200 z-20 mobile-nav-pb">
        <div className="flex items-stretch justify-around h-14 px-1 w-full">
          {navItems.map(item => {
            const Icon = item.icon;
            const active = tab === item.key;
            return (
              <button
                key={item.key}
                onClick={() => handleTab(item.key)}
                className={`flex flex-1 flex-col items-center justify-center gap-0.5 min-w-0 px-0.5 rounded-lg transition-colors ${
                  active ? 'text-emerald-600' : 'text-slate-600'
                }`}
              >
                <span className="relative">
                  <Icon className="w-6 h-6 shrink-0 overflow-visible" strokeWidth={active ? 2.5 : 2} />
                  {item.badge && item.badge > 0 ? (
                    <span className="absolute -top-1 -right-2 min-w-[16px] h-4 px-1 rounded-full bg-amber-500 text-white text-[9px] font-bold leading-4 text-center">
                      {item.badge > 9 ? '9+' : item.badge}
                    </span>
                  ) : null}
                </span>
                <span className={`text-[10px] leading-none truncate w-full text-center ${active ? 'font-semibold' : 'font-medium'}`}>
                  {item.label}
                </span>
              </button>
            );
          })}
        </div>
      </nav>

      {showProfile && (
        <div className="fixed inset-0 z-40 bg-black/40" onClick={() => setShowProfile(false)}>
          <div
            className="absolute bottom-0 left-0 right-0 bg-white rounded-t-2xl p-4 pb-8"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2 min-w-0">
                <User className="w-4 h-4 text-slate-400" />
                <p className="font-semibold text-sm text-slate-900 truncate">{employee?.full_name}</p>
              </div>
              <button type="button" onClick={() => setShowProfile(false)} className="p-2" aria-label="Close">
                <X className="w-4 h-4 text-slate-400" />
              </button>
            </div>
            {hasCapability('field.jobs') && (
              <button
                type="button"
                onClick={() => { setShowProfile(false); setOverlay('offers'); }}
                className="w-full min-h-[44px] flex items-center gap-3 px-2 rounded-xl text-sm font-medium text-slate-800"
              >
                <Zap className="w-4 h-4 text-amber-500" /> Offers
              </button>
            )}
            {hasCapability('field.attendance') && (
              <button
                type="button"
                onClick={() => { setShowProfile(false); setOverlay('attendance'); }}
                className="w-full min-h-[44px] flex items-center gap-3 px-2 rounded-xl text-sm font-medium text-slate-800"
              >
                <Clock className="w-4 h-4 text-slate-500" /> Attendance
              </button>
            )}
            <button
              type="button"
              onClick={() => { setShowProfile(false); setOverlay('performance'); }}
              className="w-full min-h-[44px] flex items-center gap-3 px-2 rounded-xl text-sm font-medium text-slate-800"
            >
              <BarChart3 className="w-4 h-4 text-slate-500" /> Performance
            </button>
            <button
              type="button"
              onClick={() => { setShowProfile(false); void signOut(); }}
              className="w-full min-h-[44px] flex items-center gap-3 px-2 rounded-xl text-sm font-medium text-red-600"
            >
              <LogOut className="w-4 h-4" /> Exit
            </button>
          </div>
        </div>
      )}
    </div>
    );
  }

  return (
    <>
      {body}
      <ToastContainer position="top-center" />
      <FieldClockInPrompt />
    </>
  );
}

function FieldIdleWarning() {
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

function FieldAccessDenied({ message }: { message: string }) {
  const { signOut } = useAuth();
  return (
    <div className="min-h-screen flex items-center justify-center bg-slate-50 px-4">
      <div className="text-center max-w-sm">
        <div className="w-14 h-14 bg-red-50 rounded-2xl flex items-center justify-center mx-auto mb-4">
          <ShieldAlert className="w-7 h-7 text-red-500" />
        </div>
        <h1 className="text-xl font-bold text-slate-900 mb-2">Access Denied</h1>
        <p className="text-sm text-slate-500 mb-6">{message}</p>
        <button
          onClick={() => { void signOut(); }}
          className="inline-flex items-center gap-2 px-5 py-2.5 bg-slate-800 text-white font-medium rounded-xl hover:bg-slate-900 transition-colors text-sm"
        >
          Sign out
        </button>
      </div>
    </div>
  );
}

function FieldStaffAuthGate({ children }: { children: ReactNode }) {
  const { user, employee, appAccess, loading } = useAuth();

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50">
        <Loader2 className="w-7 h-7 animate-spin text-slate-400" />
      </div>
    );
  }

  if (!user) return <LoginPage portal="field" />;

  if (employee?.must_change_password) return <ChangePasswordPage />;

  if (!employee) {
    return <FieldAccessDenied message="This account is not registered as staff. Sign out and use a field staff Employee ID." />;
  }

  if (appAccess?.app_type !== 'field' || !appAccess.is_active) {
    return <FieldAccessDenied message="Your account does not have access to the field staff app." />;
  }

  return (
    <>
      {children}
      <FieldIdleWarning />
    </>
  );
}

export function FieldStaffApp() {
  return (
    <FieldStaffAuthGate>
      <FieldStaffProvider>
        <FieldStaffContent />
      </FieldStaffProvider>
    </FieldStaffAuthGate>
  );
}
