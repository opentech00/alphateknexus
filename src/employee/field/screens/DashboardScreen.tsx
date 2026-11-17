import { useEffect, useMemo, useState } from 'react';
import {
  ClipboardList, Clock, MapPin, AlertTriangle, ChevronRight,
  CheckCircle2, Calendar, TrendingUp, Zap, Briefcase, Play, Navigation, LogIn,
} from 'lucide-react';
import { useAuth } from '../../contexts/EmployeeAuthContext';
import { useFieldStaff } from '../FieldStaffContext';
import { STATUS_META } from '../types';
import { getCurrentPosition, haversineKm, formatDistance } from '../geo';
import { openExternalDirections } from '../../../lib/mapbox';
import { readCurrentLocation } from '../../lib/attendance';
import { supabase } from '../../lib/supabase';

export function DashboardScreen({
  onOpenJob,
  onReportIncident,
  onViewStats,
  onOpenOffers,
}: {
  onOpenJob: (id: string) => void;
  onReportIncident?: () => void;
  onViewStats?: () => void;
  onOpenOffers?: () => void;
}) {
  const { employee, hasCapability } = useAuth();
  const { assignments, todayAttendance, incidents, clockIn, updateAssignmentStatus, checkIn, logJobEvent } = useFieldStaff();
  const [clockBusy, setClockBusy] = useState(false);
  const [openOffers, setOpenOffers] = useState(0);
  const [here, setHere] = useState<{ lat: number; lng: number } | null>(null);

  const today = new Date().toISOString().split('T')[0];

  useEffect(() => {
    getCurrentPosition().then((pos) => { if (pos) setHere(pos); });
  }, []);

  useEffect(() => {
    if (!employee || !hasCapability('field.jobs')) return;
    let cancelled = false;
    (async () => {
      const { data } = await supabase
        .from('dispatch_offer_responses')
        .select('id, status, offer:dispatch_offers!inner(status, expires_at)')
        .eq('employee_id', employee.id)
        .eq('status', 'pending');
      if (cancelled) return;
      const now = Date.now();
      const count = (data || []).filter((row) => {
        const offer = row.offer as { status?: string; expires_at?: string } | { status?: string; expires_at?: string }[] | null;
        const item = Array.isArray(offer) ? offer[0] : offer;
        if (!item || (item.status && item.status !== 'open' && item.status !== 'pending')) return false;
        if (item.expires_at && new Date(item.expires_at).getTime() < now) return false;
        return true;
      }).length;
      setOpenOffers(count);
    })();
    return () => { cancelled = true; };
  }, [employee, hasCapability]);

  const stats = useMemo(() => {
    const active = assignments.filter(a =>
      a.status === 'assigned' || a.status === 'accepted' || a.status === 'in_progress' || a.status === 'paused'
    );
    const todayJobs = assignments.filter(a => a.scheduled_date === today);
    const completed = assignments.filter(a => a.status === 'approved' || a.status === 'pending_review');
    return { active: active.length, today: todayJobs.length, completed: completed.length };
  }, [assignments, today]);

  const nextJob = useMemo(() => {
    const live = assignments.find(a => a.status === 'in_progress' || a.status === 'paused' || a.status === 'accepted');
    if (live) return live;
    const todayQueue = assignments
      .filter(a => a.scheduled_date === today && (a.status === 'assigned' || a.status === 'accepted'))
      .sort((a, b) => (a.scheduled_time || '').localeCompare(b.scheduled_time || ''));
    return todayQueue[0] || assignments.find(a => a.status === 'assigned') || null;
  }, [assignments, today]);

  const todayJobs = useMemo(
    () => assignments.filter(a => a.scheduled_date === today && a.id !== nextJob?.id).sort((a, b) =>
      (a.scheduled_time || '').localeCompare(b.scheduled_time || '')
    ),
    [assignments, today, nextJob?.id],
  );

  const upcomingJobs = useMemo(
    () => assignments
      .filter(a => a.scheduled_date && a.scheduled_date > today && (a.status === 'assigned' || a.status === 'accepted'))
      .sort((a, b) => (a.scheduled_date || '').localeCompare(b.scheduled_date || ''))
      .slice(0, 3),
    [assignments, today],
  );

  const greeting = (() => {
    const h = new Date().getHours();
    if (h < 12) return 'Good morning';
    if (h < 17) return 'Good afternoon';
    return 'Good evening';
  })();

  const distanceLabel = nextJob && here && nextJob.latitude != null && nextJob.longitude != null
    ? formatDistance(haversineKm(here, { lat: nextJob.latitude, lng: nextJob.longitude }))
    : null;

  const handleClockIn = async () => {
    setClockBusy(true);
    try {
      const { lat, lng } = await readCurrentLocation();
      await clockIn(lat, lng);
    } catch {
      /* keep home usable */
    } finally {
      setClockBusy(false);
    }
  };

  const handleStart = () => {
    if (!nextJob) return;
    updateAssignmentStatus(nextJob.id, 'in_progress');
    if (navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        pos => {
          checkIn(nextJob.id, pos.coords.latitude, pos.coords.longitude);
          logJobEvent(nextJob.id, 'on_site', { lat: pos.coords.latitude, lng: pos.coords.longitude });
        },
        () => checkIn(nextJob.id, 0, 0),
      );
    } else {
      checkIn(nextJob.id, 0, 0);
    }
    onOpenJob(nextJob.id);
  };

  const handleNavigate = () => {
    if (!nextJob) return;
    if (nextJob.latitude != null && nextJob.longitude != null) {
      openExternalDirections(nextJob.latitude, nextJob.longitude);
      return;
    }
    if (nextJob.address) {
      window.open(`https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(nextJob.address)}`, '_blank');
    }
  };

  const canStart = nextJob && (nextJob.status === 'assigned' || nextJob.status === 'accepted' || nextJob.status === 'paused');
  const sm = nextJob ? STATUS_META[nextJob.status] : null;

  return (
    <div className="max-w-md mx-auto px-4 py-4 space-y-4">
      <div>
        <p className="text-sm text-slate-500">{greeting}, {employee?.full_name?.split(' ')[0]}</p>
        <p className="text-xs text-slate-400">{new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' })}</p>
      </div>

      {nextJob && sm ? (
        <section className="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-emerald-700">Next job</p>
          <h2 className="mt-1 text-lg font-bold text-slate-900 leading-tight">{nextJob.service_name}</h2>
          <p className="text-sm text-slate-500 truncate">{nextJob.customer_name}</p>
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500">
            {nextJob.scheduled_time && (
              <span className="inline-flex items-center gap-1"><Clock className="w-3.5 h-3.5" />{nextJob.scheduled_time}</span>
            )}
            {nextJob.address && (
              <span className="inline-flex items-center gap-1 truncate"><MapPin className="w-3.5 h-3.5 flex-shrink-0" />{nextJob.address}</span>
            )}
            {distanceLabel && <span>{distanceLabel} away</span>}
            <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium ${sm.bg} ${sm.color}`}>
              <span className={`w-1 h-1 rounded-full ${sm.dot}`} />
              {sm.label}
            </span>
          </div>
          {!todayAttendance?.clock_in && (
            <button
              type="button"
              onClick={handleClockIn}
              disabled={clockBusy}
              className="mt-3 w-full min-h-[44px] rounded-xl bg-slate-900 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 disabled:opacity-60"
            >
              <LogIn className="w-4 h-4" /> {clockBusy ? 'Clocking in…' : 'Clock in to start the day'}
            </button>
          )}
          <div className="mt-3 flex gap-2">
            <button
              type="button"
              onClick={handleNavigate}
              className="flex-1 min-h-[44px] rounded-xl border border-slate-200 text-sm font-semibold text-slate-700 inline-flex items-center justify-center gap-1.5"
            >
              <Navigation className="w-4 h-4" /> Navigate
            </button>
            {canStart ? (
              <button
                type="button"
                onClick={handleStart}
                className="flex-1 min-h-[44px] rounded-xl bg-emerald-600 text-white text-sm font-semibold inline-flex items-center justify-center gap-1.5"
              >
                <Play className="w-4 h-4" /> Start
              </button>
            ) : (
              <button
                type="button"
                onClick={() => onOpenJob(nextJob.id)}
                className="flex-1 min-h-[44px] rounded-xl bg-emerald-600 text-white text-sm font-semibold inline-flex items-center justify-center gap-1.5"
              >
                Open job
              </button>
            )}
          </div>
        </section>
      ) : (
        <section className="bg-white rounded-2xl border border-dashed border-slate-200 p-5 text-center">
          <Briefcase className="w-8 h-8 text-slate-300 mx-auto mb-2" />
          <p className="text-sm font-semibold text-slate-700">No job lined up</p>
          <p className="text-xs text-slate-400 mt-1">New dispatches will show here.</p>
          {!todayAttendance?.clock_in && (
            <button
              type="button"
              onClick={handleClockIn}
              disabled={clockBusy}
              className="mt-3 min-h-[44px] px-4 rounded-xl bg-slate-900 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 disabled:opacity-60"
            >
              <LogIn className="w-4 h-4" /> Clock in
            </button>
          )}
        </section>
      )}

      {openOffers > 0 && onOpenOffers && (
        <button
          type="button"
          onClick={onOpenOffers}
          className="w-full rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-left flex items-center gap-3"
        >
          <Zap className="w-4 h-4 text-amber-600 flex-shrink-0" />
          <span className="flex-1 text-sm font-semibold text-amber-900">{openOffers} open dispatch offer{openOffers === 1 ? '' : 's'}</span>
          <ChevronRight className="w-4 h-4 text-amber-500" />
        </button>
      )}

      <div className="grid grid-cols-3 gap-2">
        <StatTile icon={ClipboardList} label="Active" value={stats.active} color="text-blue-600" bg="bg-blue-50" />
        <StatTile icon={Calendar} label="Today" value={stats.today} color="text-amber-600" bg="bg-amber-50" />
        <StatTile icon={CheckCircle2} label="Completed" value={stats.completed} color="text-emerald-600" bg="bg-emerald-50" />
      </div>

      <div className="flex gap-2">
        {onReportIncident && (
          <button
            onClick={onReportIncident}
            className="flex-1 flex items-center justify-center gap-2 bg-white border border-red-200 rounded-xl py-3 text-sm font-semibold text-red-600"
          >
            <AlertTriangle className="w-4 h-4" /> Incident
          </button>
        )}
        <button
          onClick={() => onViewStats?.()}
          className="flex-1 flex items-center justify-center gap-2 bg-white border border-slate-200 rounded-xl py-3 text-sm font-semibold text-slate-700"
        >
          <TrendingUp className="w-4 h-4" /> My Stats
        </button>
      </div>

      {todayJobs.length > 0 && (
        <section>
          <h2 className="text-sm font-bold text-slate-900 mb-3">Also today</h2>
          <div className="space-y-2">
            {todayJobs.map(job => {
              const meta = STATUS_META[job.status];
              return (
                <button
                  key={job.id}
                  onClick={() => onOpenJob(job.id)}
                  className="w-full bg-white rounded-xl border border-slate-200 p-3.5 text-left flex items-center gap-3"
                >
                  <div className="flex-1 min-w-0">
                    <p className="font-semibold text-sm text-slate-900 truncate">{job.service_name}</p>
                    <p className="text-xs text-slate-400 truncate">{job.scheduled_time || job.address}</p>
                  </div>
                  <span className={`text-[10px] px-1.5 py-0.5 rounded ${meta.bg} ${meta.color}`}>{meta.label}</span>
                  <ChevronRight className="w-4 h-4 text-slate-300" />
                </button>
              );
            })}
          </div>
        </section>
      )}

      {upcomingJobs.length > 0 && (
        <section>
          <h2 className="text-sm font-bold text-slate-900 mb-3">Upcoming</h2>
          <div className="space-y-2">
            {upcomingJobs.map(job => (
              <button
                key={job.id}
                onClick={() => onOpenJob(job.id)}
                className="w-full bg-white rounded-xl border border-slate-200 p-3.5 flex items-center gap-3 text-left"
              >
                <Calendar className="w-4 h-4 text-slate-400 flex-shrink-0" />
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium text-slate-800 truncate">{job.service_name}</p>
                  <p className="text-xs text-slate-400">{job.scheduled_date} {job.scheduled_time && `· ${job.scheduled_time}`}</p>
                </div>
                <ChevronRight className="w-4 h-4 text-slate-300" />
              </button>
            ))}
          </div>
        </section>
      )}

      {incidents.length > 0 && (
        <section>
          <h2 className="text-sm font-bold text-slate-900 mb-3">Recent Incidents</h2>
          <div className="space-y-2">
            {incidents.slice(0, 2).map(inc => (
              <div key={inc.id} className="bg-white rounded-xl border border-slate-200 p-3.5 flex items-start gap-3">
                <AlertTriangle className="w-4 h-4 text-red-500 mt-0.5 flex-shrink-0" />
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium text-slate-800">{inc.incident_type}</p>
                  <p className="text-xs text-slate-400 truncate">{inc.description}</p>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

function StatTile({ icon: Icon, label, value, color, bg }: {
  icon: typeof ClipboardList; label: string; value: number; color: string; bg: string;
}) {
  return (
    <div className="bg-white rounded-xl border border-slate-200 p-3 text-center">
      <div className={`mx-auto mb-1.5 w-8 h-8 ${bg} rounded-lg flex items-center justify-center`}>
        <Icon className={`w-4 h-4 ${color}`} />
      </div>
      <p className="text-xl font-bold text-slate-900">{value}</p>
      <p className="text-[11px] text-slate-400">{label}</p>
    </div>
  );
}
