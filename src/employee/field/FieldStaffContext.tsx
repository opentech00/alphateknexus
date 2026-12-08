import { createContext, useContext, useEffect, useState, useCallback, useRef, ReactNode } from 'react';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/EmployeeAuthContext';
import type {
  FieldAssignment, FieldAssignmentTask, FieldCheckIn,
  FieldEvidence, FieldIncident, FieldAttendance, ChecklistTemplate,
  SyncQueueItem, JobMessage, FieldJobNote, FieldLocationPing, FieldJobScore,
} from './types';
import { haversineKm, haversineMeters, isInsideGeofence, estimateEtaMinutes, getBatteryLevel, watchPosition, type Coords } from './geo';
import { isLateClockIn, localWorkDate } from '../lib/attendance';

// Job event types that map to field_job_events table
const JOB_EVENT_MAP: Record<string, string> = {
  accepted: 'accepted',
  declined: 'declined',
  in_progress: 'on_site',
  pending_review: 'completed',
  paused: 'paused',
  in_progress_from_paused: 'resumed',
};
import {
  enqueueSync, getQueue, updateQueueItem, removeQueueItem, getPendingCount,
  isSyncDue, MAX_SYNC_ATTEMPTS, storeQueuedPhoto, getQueuedPhoto, removeQueuedPhoto,
} from './syncQueue';
import { pushToast } from './components/Toast';

interface FieldStaffContextValue {
  assignments: FieldAssignment[];
  tasks: Record<string, FieldAssignmentTask[]>;
  checkIns: Record<string, FieldCheckIn | null>;
  evidence: Record<string, FieldEvidence[]>;
  incidents: FieldIncident[];
  attendance: FieldAttendance[];
  checklistTemplates: ChecklistTemplate[];
  messages: Record<string, JobMessage[]>;
  notes: Record<string, FieldJobNote[]>;
  jobScores: Record<string, FieldJobScore>;
  loading: boolean;
  error: string;
  online: boolean;
  pendingSync: number;
  refresh: () => Promise<void>;
  loadJobDetail: (assignmentId: string) => Promise<void>;
  updateAssignmentStatus: (id: string, status: FieldAssignment['status']) => Promise<void>;
  saveSignature: (assignmentId: string, signatureData: string) => Promise<void>;
  toggleTask: (taskId: string, completed: boolean) => Promise<void>;
  addTask: (assignmentId: string, text: string) => Promise<void>;
  checkIn: (assignmentId: string, lat: number, lng: number, photoUrl?: string) => Promise<void>;
  checkOut: (assignmentId: string, lat: number, lng: number) => Promise<void>;
  uploadEvidence: (assignmentId: string, photoUrl: string, photoType: 'before' | 'after') => Promise<void>;
  uploadEvidenceFile: (assignmentId: string, file: File, photoType: 'before' | 'after') => Promise<void>;
  deleteEvidence: (evidenceId: string) => Promise<void>;
  reportIncident: (incident: Omit<FieldIncident, 'id' | 'employee_id' | 'status' | 'created_at'>, photoFile?: File | null) => Promise<void>;
  clockIn: (lat?: number, lng?: number) => Promise<void>;
  clockOut: (lat?: number, lng?: number) => Promise<void>;
  todayAttendance: FieldAttendance | null;
  sendMessage: (assignmentId: string, body: string, options?: { toClient?: boolean }) => Promise<void>;
  addNote: (assignmentId: string, noteText: string, photoUrl?: string) => Promise<void>;
  pauseJob: (assignmentId: string, reason: string) => Promise<void>;
  resumeJob: (assignmentId: string) => Promise<void>;
  sendLocationPing: (assignmentId: string, lat: number, lng: number, batteryLevel?: number, heading?: number, speed?: number) => Promise<void>;
  logJobEvent: (assignmentId: string, eventType: string, extra?: { lat?: number; lng?: number; etaMinutes?: number; note?: string }) => Promise<void>;
}

const FieldStaffContext = createContext<FieldStaffContextValue | undefined>(undefined);

export function FieldStaffProvider({ children }: { children: ReactNode }) {
  const { employee, user } = useAuth();
  const [assignments, setAssignments] = useState<FieldAssignment[]>([]);
  const [tasks, setTasks] = useState<Record<string, FieldAssignmentTask[]>>({});
  const [checkIns, setCheckIns] = useState<Record<string, FieldCheckIn | null>>({});
  const [evidence, setEvidence] = useState<Record<string, FieldEvidence[]>>({});
  const [incidents, setIncidents] = useState<FieldIncident[]>([]);
  const [attendance, setAttendance] = useState<FieldAttendance[]>([]);
  const [checklistTemplates, setChecklistTemplates] = useState<ChecklistTemplate[]>([]);
  const [messages, setMessages] = useState<Record<string, JobMessage[]>>({});
  const [notes, setNotes] = useState<Record<string, FieldJobNote[]>>({});
  const [jobScores, setJobScores] = useState<Record<string, FieldJobScore>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [todayAttendance, setTodayAttendance] = useState<FieldAttendance | null>(null);
  const [online, setOnline] = useState(navigator.onLine);
  const [pendingSync, setPendingSync] = useState(getPendingCount());
  const assignmentStatusRef = useRef<Record<string, string>>({});
  const syncingRef = useRef(false);

  useEffect(() => {
    const on = () => { setOnline(true); processSyncQueue(); };
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
  }, []);

  const refresh = useCallback(async () => {
    if (!employee) return;
    setLoading(true);
    setError('');
    try {
      const today = localWorkDate();
      const windowEnd = (() => {
        const d = new Date(`${today}T12:00:00`);
        d.setDate(d.getDate() + 2);
        return d.toISOString().split('T')[0];
      })();
      const [
        { data: aData, error: aErr },
        { data: incData, error: incErr },
        { data: attData, error: attErr },
        { data: tplData },
      ] = await Promise.all([
        supabase.from('field_assignments')
          .select('*')
          .eq('employee_id', employee.id)
          .or(`and(scheduled_date.gte.${today},scheduled_date.lte.${windowEnd}),status.in.(assigned,accepted,in_progress,paused,pending_review)`)
          .order('scheduled_date', { ascending: true }),
        supabase.from('field_incidents').select('*').eq('employee_id', employee.id).order('created_at', { ascending: false }).limit(10),
        supabase.from('field_attendance').select('*').eq('employee_id', employee.id).order('work_date', { ascending: false }).limit(30),
        supabase.from('field_checklist_templates').select('*').order('service_slug, sort_order'),
      ]);

      if (aErr) throw aErr;
      if (incErr) throw incErr;
      if (attErr) throw attErr;

      const assignmentsList = (aData || []) as FieldAssignment[];
      const ids = assignmentsList.map(a => a.id);

      const [
        { data: tData, error: tErr },
        { data: ciData, error: ciErr },
      ] = await Promise.all([
        ids.length > 0
          ? supabase.from('field_assignment_tasks').select('*').in('assignment_id', ids)
          : Promise.resolve({ data: [], error: null } as any),
        ids.length > 0
          ? supabase.from('field_check_ins').select('*').in('assignment_id', ids)
          : Promise.resolve({ data: [], error: null } as any),
      ]);
      if (tErr) throw tErr;
      if (ciErr) throw ciErr;

      setAssignments(assignmentsList);

      const statusMap: Record<string, string> = {};
      assignmentsList.forEach((a) => { statusMap[a.id] = a.status; });
      assignmentStatusRef.current = statusMap;

      const taskMap: Record<string, FieldAssignmentTask[]> = {};
      (tData || []).forEach((t: any) => {
        if (!taskMap[t.assignment_id]) taskMap[t.assignment_id] = [];
        taskMap[t.assignment_id].push(t as FieldAssignmentTask);
      });
      setTasks(taskMap);

      const ciMap: Record<string, FieldCheckIn | null> = {};
      (ciData || []).forEach((ci: any) => { ciMap[ci.assignment_id] = ci as FieldCheckIn; });
      setCheckIns(ciMap);

      setIncidents((incData || []) as FieldIncident[]);
      setAttendance((attData || []) as FieldAttendance[]);
      setChecklistTemplates((tplData || []) as ChecklistTemplate[]);
      setTodayAttendance((attData || []).find((a: any) => a.work_date === today) as FieldAttendance | null || null);
    } catch (err: any) {
      setError(err.message || 'Failed to load field staff data');
    } finally {
      setLoading(false);
    }
  }, [employee]);

  const loadJobDetail = useCallback(async (assignmentId: string) => {
    const [
      { data: aRow },
      { data: tData },
      { data: ciData },
      { data: eData },
      { data: msgData },
      { data: noteData },
      { data: scoreData },
    ] = await Promise.all([
      supabase.from('field_assignments').select('*').eq('id', assignmentId).maybeSingle(),
      supabase.from('field_assignment_tasks').select('*').eq('assignment_id', assignmentId),
      supabase.from('field_check_ins').select('*').eq('assignment_id', assignmentId).maybeSingle(),
      supabase.from('field_evidence').select('*').eq('assignment_id', assignmentId),
      supabase.from('field_job_messages').select('*').eq('assignment_id', assignmentId).order('created_at', { ascending: true }),
      supabase.from('field_job_notes').select('*').eq('assignment_id', assignmentId).order('created_at', { ascending: true }),
      supabase.from('field_job_scores').select('*').eq('assignment_id', assignmentId).maybeSingle(),
    ]);

    if (aRow) {
      const row = aRow as FieldAssignment;
      assignmentStatusRef.current[row.id] = row.status;
      setAssignments(prev => prev.some(a => a.id === row.id) ? prev.map(a => a.id === row.id ? row : a) : [row, ...prev]);
    }
    if (tData) setTasks(prev => ({ ...prev, [assignmentId]: tData as FieldAssignmentTask[] }));
    if (ciData) setCheckIns(prev => ({ ...prev, [assignmentId]: ciData as FieldCheckIn }));
    if (eData) setEvidence(prev => ({ ...prev, [assignmentId]: eData as FieldEvidence[] }));
    if (msgData) setMessages(prev => ({ ...prev, [assignmentId]: msgData as JobMessage[] }));
    if (noteData) setNotes(prev => ({ ...prev, [assignmentId]: noteData as FieldJobNote[] }));
    if (scoreData) setJobScores(prev => ({ ...prev, [assignmentId]: scoreData as FieldJobScore }));
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  // Realtime subscriptions
  useEffect(() => {
    if (!employee) return;
    const channel = supabase
      .channel('field_assignments_changes')
      .on('postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'field_assignments', filter: `employee_id=eq.${employee.id}` },
        (payload: any) => {
          const updated = payload.new as FieldAssignment;
          const oldStatus = assignmentStatusRef.current[updated.id];
          if (oldStatus && oldStatus !== updated.status) {
            if (updated.status === 'approved') {
              pushToast({ type: 'approval', title: 'Job Approved', body: `${updated.service_name} has been approved` });
            } else if (updated.status === 'rejected') {
              pushToast({ type: 'rejection', title: 'Job Rejected', body: `${updated.service_name} needs attention` });
            } else if (updated.status === 'assigned' && !oldStatus) {
              pushToast({ type: 'job', title: 'New Job Assigned', body: `${updated.service_name} for ${updated.customer_name}` });
            }
          }
          assignmentStatusRef.current[updated.id] = updated.status;
          setAssignments(prev => prev.map(a => a.id === updated.id ? updated : a));
        },
      )
      .on('postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'field_assignments', filter: `employee_id=eq.${employee.id}` },
        (payload: any) => {
          const newRow = payload.new as FieldAssignment;
          assignmentStatusRef.current[newRow.id] = newRow.status;
          pushToast({ type: 'job', title: 'New Job Assigned', body: `${newRow.service_name} for ${newRow.customer_name}` });
          setAssignments(prev => [newRow, ...prev.filter(a => a.id !== newRow.id)]);
        },
      )
      .on('postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'field_job_messages' },
        (payload: any) => {
          const msg = payload.new as JobMessage;
          setMessages(prev => ({
            ...prev,
            [msg.assignment_id]: [...(prev[msg.assignment_id] || []), msg],
          }));
          if (msg.sender !== 'worker') {
            pushToast({ type: 'info', title: 'New Message', body: msg.body.slice(0, 80) });
          }
        },
      )
      .on('postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'field_job_notes' },
        (payload: any) => {
          const note = payload.new as FieldJobNote;
          if (note.employee_id === employee.id) {
            setNotes(prev => ({
              ...prev,
              [note.assignment_id]: [...(prev[note.assignment_id] || []), note],
            }));
          }
        },
      )
      .subscribe();

    return () => { supabase.removeChannel(channel); };
  }, [employee]);

  const processSyncQueue = useCallback(async () => {
    if (syncingRef.current) return;
    syncingRef.current = true;
    try {
      const queue = getQueue().filter(i =>
        (i.status === 'pending' || i.status === 'failed') && isSyncDue(i)
      );
      for (const item of queue) {
        if (item.attempts >= MAX_SYNC_ATTEMPTS) continue;
        updateQueueItem(item.id, {
          status: 'syncing',
          attempts: item.attempts + 1,
          lastAttemptAt: new Date().toISOString(),
        });
        try {
          const payload = { ...item.payload };
          if (item.photoBlobId) {
            const photo = await getQueuedPhoto(item.photoBlobId);
            if (!photo) throw new Error('Photo not found locally');
            const path = item.photoStoragePath || `field-sync/${item.id}`;
            const { data: uploadData, error: uploadErr } = await supabase.storage
              .from('employee-photos')
              .upload(path, photo.blob, { upsert: true, contentType: photo.type });
            if (uploadErr) throw uploadErr;
            const { data: urlData } = supabase.storage.from('employee-photos').getPublicUrl(uploadData.path);
            if (item.table === 'field_check_ins') payload.checkin_photo_url = urlData.publicUrl;
            else payload.photo_url = urlData.publicUrl;
          }
          let res;
          if (item.operation === 'update') {
            res = await supabase.from(item.table).update(payload).eq('id', item.recordId);
          } else {
            res = await supabase.from(item.table).insert(payload);
          }
          if (res.error) throw res.error;
          if (item.photoBlobId) await removeQueuedPhoto(item.photoBlobId);
          removeQueueItem(item.id);
        } catch {
          updateQueueItem(item.id, { status: 'failed' });
        }
      }
      setPendingSync(getPendingCount());
    } finally {
      syncingRef.current = false;
    }
  }, []);

  useEffect(() => {
    if (!online) return;
    void processSyncQueue();
    const timer = window.setInterval(() => { void processSyncQueue(); }, 5000);
    return () => window.clearInterval(timer);
  }, [online, processSyncQueue]);

  const queueOrWarn = useCallback((item: Parameters<typeof enqueueSync>[0]) => {
    const queued = enqueueSync(item);
    if (!queued) {
      pushToast({ type: 'rejection', title: 'Not saved', body: 'Could not store this change on the device.' });
      return false;
    }
    setPendingSync(getPendingCount());
    return true;
  }, []);

  const writeOrQueue = useCallback(async (
    table: string, operation: 'update' | 'insert', recordId: string, payload: Record<string, unknown>,
  ) => {
    if (!navigator.onLine) {
      if (!queueOrWarn({ table, operation, recordId, payload })) {
        throw new Error('Not saved');
      }
      return;
    }
    try {
      if (operation === 'update') {
        await supabase.from(table).update(payload).eq('id', recordId);
      } else {
        await supabase.from(table).insert(payload);
      }
    } catch {
      if (!queueOrWarn({ table, operation, recordId, payload })) {
        throw new Error('Not saved');
      }
    }
  }, [queueOrWarn]);

  const logJobEvent = useCallback(async (
    assignmentId: string,
    eventType: string,
    extra?: { lat?: number; lng?: number; etaMinutes?: number; note?: string },
  ) => {
    if (!employee) return;
    const payload = {
      assignment_id: assignmentId,
      employee_id: employee.id,
      event_type: eventType,
      latitude: extra?.lat ?? null,
      longitude: extra?.lng ?? null,
      eta_minutes: extra?.etaMinutes ?? null,
      note: extra?.note ?? null,
    };
    if (!navigator.onLine) {
      queueOrWarn({ table: 'field_job_events', operation: 'insert', recordId: `temp_${Date.now()}`, payload });
      return;
    }
    try { await supabase.from('field_job_events').insert(payload); } catch { /* best-effort */ }
  }, [employee, queueOrWarn]);

  const updateAssignmentStatus = useCallback(async (id: string, status: FieldAssignment['status']) => {
    setAssignments(prev => prev.map(a => a.id === id ? { ...a, status } : a));
    await writeOrQueue('field_assignments', 'update', id, { status, updated_at: new Date().toISOString() });
    const eventType = JOB_EVENT_MAP[status];
    if (eventType) await logJobEvent(id, eventType);
  }, [writeOrQueue, logJobEvent]);

  const saveSignature = useCallback(async (assignmentId: string, signatureData: string) => {
    setAssignments(prev => prev.map(a => a.id === assignmentId ? {
      ...a, customer_signature: signatureData, signature_captured_at: new Date().toISOString(),
    } : a));
    await writeOrQueue('field_assignments', 'update', assignmentId, {
      customer_signature: signatureData,
      signature_captured_at: new Date().toISOString(),
    });
  }, [writeOrQueue]);

  const toggleTask = useCallback(async (taskId: string, completed: boolean) => {
    setTasks(prev => {
      const next = { ...prev };
      for (const key in next) {
        next[key] = next[key].map(t => t.id === taskId ? { ...t, completed } : t);
      }
      return next;
    });
    await writeOrQueue('field_assignment_tasks', 'update', taskId, { completed });
  }, [writeOrQueue]);

  const addTask = useCallback(async (assignmentId: string, text: string) => {
    if (!employee) return;
    const tempId = `temp_${Date.now()}`;
    const newTask: FieldAssignmentTask = {
      id: tempId, assignment_id: assignmentId, task_text: text,
      completed: false, sort_order: 999, created_at: new Date().toISOString(),
    };
    setTasks(prev => ({ ...prev, [assignmentId]: [...(prev[assignmentId] || []), newTask] }));

    if (!navigator.onLine) {
      if (!queueOrWarn({
        table: 'field_assignment_tasks', operation: 'insert', recordId: tempId,
        payload: { assignment_id: assignmentId, task_text: text, sort_order: 999 },
      })) {
        setTasks(prev => ({ ...prev, [assignmentId]: (prev[assignmentId] || []).filter(t => t.id !== tempId) }));
      }
      return;
    }
    try {
      const { data } = await supabase.from('field_assignment_tasks').insert({
        assignment_id: assignmentId, task_text: text, sort_order: 999,
      }).select('*').single();
      if (data) {
        setTasks(prev => ({
          ...prev,
          [assignmentId]: (prev[assignmentId] || []).map(t => t.id === tempId ? data as FieldAssignmentTask : t),
        }));
      }
    } catch { /* optimistic — will reconcile on next refresh */ }
  }, [employee, queueOrWarn]);

  const checkIn = useCallback(async (assignmentId: string, lat: number, lng: number, photoUrl?: string) => {
    if (!employee) return;
    const payload = {
      assignment_id: assignmentId, employee_id: employee.id,
      checkin_time: new Date().toISOString(), latitude: lat, longitude: lng,
      checkin_photo_url: photoUrl || null,
    };
    if (!navigator.onLine) {
      if (!queueOrWarn({ table: 'field_check_ins', operation: 'insert', recordId: 'temp', payload })) return;
      const tempCi: FieldCheckIn = {
        id: 'temp', assignment_id: assignmentId, employee_id: employee.id,
        checkin_time: payload.checkin_time, checkout_time: null,
        latitude: lat, longitude: lng, checkin_photo_url: photoUrl || null, created_at: payload.checkin_time,
      };
      setCheckIns(prev => ({ ...prev, [assignmentId]: tempCi }));
      return;
    }
    try {
      const { data } = await supabase.from('field_check_ins').insert(payload).select('*').single();
      if (data) setCheckIns(prev => ({ ...prev, [assignmentId]: data as FieldCheckIn }));
    } catch { /* ignore */ }
  }, [employee, queueOrWarn]);

  const checkOut = useCallback(async (assignmentId: string, lat: number, lng: number) => {
    const ci = checkIns[assignmentId];
    if (!ci) return;
    setCheckIns(prev => ({ ...prev, [assignmentId]: { ...ci, checkout_time: new Date().toISOString() } }));
    if (!navigator.onLine) {
      queueOrWarn({
        table: 'field_check_ins', operation: 'update', recordId: ci.id,
        payload: { checkout_time: new Date().toISOString(), latitude: lat, longitude: lng },
      });
      return;
    }
    try {
      await supabase.from('field_check_ins').update({
        checkout_time: new Date().toISOString(), latitude: lat, longitude: lng,
      }).eq('id', ci.id);
    } catch { /* ignore */ }
  }, [checkIns, queueOrWarn]);

  const uploadEvidence = useCallback(async (assignmentId: string, photoUrl: string, photoType: 'before' | 'after') => {
    if (!employee) return;
    const tempId = `temp_${Date.now()}`;
    const tempEv: FieldEvidence = {
      id: tempId, assignment_id: assignmentId, employee_id: employee.id,
      photo_url: photoUrl, photo_type: photoType, created_at: new Date().toISOString(),
    };
    setEvidence(prev => ({ ...prev, [assignmentId]: [...(prev[assignmentId] || []), tempEv] }));

    const payload = {
      assignment_id: assignmentId, employee_id: employee.id,
      photo_url: photoUrl, photo_type: photoType,
    };
    if (!navigator.onLine) {
      if (!queueOrWarn({ table: 'field_evidence', operation: 'insert', recordId: tempId, payload })) {
        setEvidence(prev => ({
          ...prev,
          [assignmentId]: (prev[assignmentId] || []).filter(e => e.id !== tempId),
        }));
      }
      return;
    }
    try {
      const { data } = await supabase.from('field_evidence').insert(payload).select('*').single();
      if (data) {
        setEvidence(prev => ({
          ...prev,
          [assignmentId]: (prev[assignmentId] || []).map(e => e.id === tempId ? data as FieldEvidence : e),
        }));
      }
    } catch { /* ignore */ }
  }, [employee, queueOrWarn]);

  const uploadEvidenceFile = useCallback(async (assignmentId: string, file: File, photoType: 'before' | 'after') => {
    if (!employee) return;
    const tempId = `temp_${Date.now()}`;
    const preview = URL.createObjectURL(file);
    const tempEv: FieldEvidence = {
      id: tempId, assignment_id: assignmentId, employee_id: employee.id,
      photo_url: preview, photo_type: photoType, created_at: new Date().toISOString(),
    };
    setEvidence(prev => ({ ...prev, [assignmentId]: [...(prev[assignmentId] || []), tempEv] }));

    const ext = file.name.split('.').pop() || 'jpg';
    const path = `field-evidence/${assignmentId}/${photoType}/${Date.now()}.${ext}`;

    const queueLocal = async () => {
      const blobId = await storeQueuedPhoto(file, file.name);
      const queued = queueOrWarn({
        table: 'field_evidence',
        operation: 'insert',
        recordId: tempId,
        payload: { assignment_id: assignmentId, employee_id: employee.id, photo_type: photoType },
        photoBlobId: blobId,
        photoStoragePath: path,
      });
      if (!queued) {
        await removeQueuedPhoto(blobId);
        setEvidence(prev => ({
          ...prev,
          [assignmentId]: (prev[assignmentId] || []).filter(e => e.id !== tempId),
        }));
        throw new Error('Not saved');
      }
    };

    if (!navigator.onLine) {
      await queueLocal();
      return;
    }
    try {
      const { data: uploadData, error: uploadErr } = await supabase.storage
        .from('employee-photos')
        .upload(path, file, { upsert: true });
      if (uploadErr) throw uploadErr;
      const { data: urlData } = supabase.storage.from('employee-photos').getPublicUrl(uploadData.path);
      const payload = {
        assignment_id: assignmentId, employee_id: employee.id,
        photo_url: urlData.publicUrl, photo_type: photoType,
      };
      const { data } = await supabase.from('field_evidence').insert(payload).select('*').single();
      if (data) {
        setEvidence(prev => ({
          ...prev,
          [assignmentId]: (prev[assignmentId] || []).map(e => e.id === tempId ? data as FieldEvidence : e),
        }));
      }
    } catch {
      await queueLocal();
    }
  }, [employee, queueOrWarn]);

  const deleteEvidence = useCallback(async (evidenceId: string) => {
    setEvidence(prev => {
      const next: Record<string, FieldEvidence[]> = {};
      for (const key in prev) next[key] = prev[key].filter(e => e.id !== evidenceId);
      return next;
    });
    await supabase.from('field_evidence').delete().eq('id', evidenceId);
  }, []);

  const reportIncident = useCallback(async (
    incident: Omit<FieldIncident, 'id' | 'employee_id' | 'status' | 'created_at'>,
    photoFile?: File | null,
  ) => {
    if (!employee) return;
    const tempId = `temp_${Date.now()}`;
    const preview = photoFile ? URL.createObjectURL(photoFile) : incident.photo_url;
    const tempInc: FieldIncident = {
      ...incident, photo_url: preview, id: tempId, employee_id: employee.id, status: 'open', created_at: new Date().toISOString(),
    };
    setIncidents(prev => [tempInc, ...prev]);

    const payload = { ...incident, employee_id: employee.id, status: 'open' as const, photo_url: photoFile ? null : incident.photo_url };
    const queueLocal = async () => {
      let photoBlobId: string | undefined;
      let photoStoragePath: string | undefined;
      if (photoFile) {
        photoBlobId = await storeQueuedPhoto(photoFile, photoFile.name);
        const ext = photoFile.name.split('.').pop() || 'jpg';
        photoStoragePath = `field-incidents/${Date.now()}.${ext}`;
      }
      const queued = queueOrWarn({
        table: 'field_incidents', operation: 'insert', recordId: tempId, payload,
        photoBlobId, photoStoragePath,
      });
      if (!queued) {
        if (photoBlobId) await removeQueuedPhoto(photoBlobId);
        setIncidents(prev => prev.filter(i => i.id !== tempId));
        throw new Error('Not saved');
      }
    };

    if (!navigator.onLine) {
      await queueLocal();
      return;
    }
    try {
      if (photoFile) {
        const ext = photoFile.name.split('.').pop() || 'jpg';
        const path = `field-incidents/${Date.now()}.${ext}`;
        const { data: uploadData, error: uploadErr } = await supabase.storage
          .from('employee-photos')
          .upload(path, photoFile, { upsert: true });
        if (uploadErr) throw uploadErr;
        const { data: urlData } = supabase.storage.from('employee-photos').getPublicUrl(uploadData.path);
        payload.photo_url = urlData.publicUrl;
      }
      const { data } = await supabase.from('field_incidents').insert(payload).select('*').single();
      if (data) {
        setIncidents(prev => [data as FieldIncident, ...prev.filter(i => i.id !== tempId)]);
      }
    } catch {
      await queueLocal();
    }
  }, [employee, queueOrWarn]);

  const clockIn = useCallback(async (lat?: number, lng?: number) => {
    if (!employee) return;
    const today = localWorkDate();
    const now = new Date();
    const nowIso = now.toISOString();
    const status = isLateClockIn(now) ? 'late' : 'present';
    const tempAtt: FieldAttendance = {
      id: 'temp', employee_id: employee.id, work_date: today, clock_in: nowIso,
      clock_out: null, latitude: lat || null, longitude: lng || null, status, created_at: nowIso,
    };
    setTodayAttendance(tempAtt);

    const payload = {
      employee_id: employee.id, work_date: today, clock_in: nowIso,
      latitude: lat || null, longitude: lng || null, status: status as FieldAttendance['status'],
    };
    if (!navigator.onLine) {
      if (!queueOrWarn({ table: 'field_attendance', operation: 'insert', recordId: 'temp', payload })) {
        setTodayAttendance(null);
        throw new Error('Not saved');
      }
      return;
    }
    const { data, error } = await supabase.from('field_attendance').upsert(payload, { onConflict: 'employee_id,work_date' }).select('*').single();
    if (error) {
      setTodayAttendance(null);
      throw new Error(error.message);
    }
    if (data) setTodayAttendance(data as FieldAttendance);
  }, [employee, queueOrWarn]);

  const clockOut = useCallback(async (lat?: number, lng?: number) => {
    if (!employee || !todayAttendance) return;
    const nowIso = new Date().toISOString();
    setTodayAttendance(prev => prev ? { ...prev, clock_out: nowIso } : null);

    if (!navigator.onLine) {
      queueOrWarn({
        table: 'field_attendance', operation: 'update', recordId: todayAttendance.id,
        payload: { clock_out: nowIso, latitude: lat || null, longitude: lng || null },
      });
      return;
    }
    try {
      await supabase.from('field_attendance').update({
        clock_out: nowIso, latitude: lat || null, longitude: lng || null,
      }).eq('id', todayAttendance.id);
    } catch { /* ignore */ }
  }, [employee, todayAttendance, queueOrWarn]);

  // === NEW: Job messaging ===
  const sendMessage = useCallback(async (assignmentId: string, body: string, options?: { toClient?: boolean }) => {
    if (!employee) return;
    const tempId = `temp_${Date.now()}`;
    const tempMsg: JobMessage = {
      id: tempId, assignment_id: assignmentId, sender: 'worker',
      sender_name: employee.full_name, body, created_at: new Date().toISOString(),
    };
    setMessages(prev => ({
      ...prev,
      [assignmentId]: [...(prev[assignmentId] || []), tempMsg],
    }));

    const payload = {
      assignment_id: assignmentId, sender: 'worker',
      sender_name: employee.full_name, body,
    };
    if (!navigator.onLine) {
      if (!queueOrWarn({ table: 'field_job_messages', operation: 'insert', recordId: tempId, payload })) {
        setMessages(prev => ({
          ...prev,
          [assignmentId]: (prev[assignmentId] || []).filter(m => m.id !== tempId),
        }));
      }
      return;
    }
    try {
      const assignment = assignments.find((row) => row.id === assignmentId);
      if (options?.toClient && assignment?.booking_id && user) {
        await supabase.from('messages').insert({
          booking_id: assignment.booking_id,
          sender_id: user.id,
          sender_name: employee.full_name || 'Field team',
          content: body,
          is_admin: false,
          category: 'booking',
          priority: 'normal',
        });
      }
      const { data } = await supabase.from('field_job_messages').insert(payload).select('*').single();
      if (data) {
        setMessages(prev => ({
          ...prev,
          [assignmentId]: (prev[assignmentId] || []).map(m => m.id === tempId ? data as JobMessage : m),
        }));
      }
    } catch { /* ignore */ }
  }, [employee, user, assignments, queueOrWarn]);

  // === NEW: Job notes ===
  const addNote = useCallback(async (assignmentId: string, noteText: string, photoUrl?: string) => {
    if (!employee) return;
    const tempId = `temp_${Date.now()}`;
    const tempNote: FieldJobNote = {
      id: tempId, assignment_id: assignmentId, employee_id: employee.id,
      note_text: noteText, photo_url: photoUrl || null, created_at: new Date().toISOString(),
    };
    setNotes(prev => ({
      ...prev,
      [assignmentId]: [...(prev[assignmentId] || []), tempNote],
    }));

    const payload = {
      assignment_id: assignmentId, employee_id: employee.id,
      note_text: noteText, photo_url: photoUrl || null,
    };
    if (!navigator.onLine) {
      if (!queueOrWarn({ table: 'field_job_notes', operation: 'insert', recordId: tempId, payload })) {
        setNotes(prev => ({
          ...prev,
          [assignmentId]: (prev[assignmentId] || []).filter(n => n.id !== tempId),
        }));
      }
      return;
    }
    try {
      const { data } = await supabase.from('field_job_notes').insert(payload).select('*').single();
      if (data) {
        setNotes(prev => ({
          ...prev,
          [assignmentId]: (prev[assignmentId] || []).map(n => n.id === tempId ? data as FieldJobNote : n),
        }));
      }
    } catch { /* ignore */ }
  }, [employee, queueOrWarn]);

  // === NEW: Pause / Resume job ===
  const pauseJob = useCallback(async (assignmentId: string, reason: string) => {
    setAssignments(prev => prev.map(a => a.id === assignmentId ? {
      ...a, status: 'paused', paused_at: new Date().toISOString(), paused_reason: reason,
    } : a));
    await writeOrQueue('field_assignments', 'update', assignmentId, {
      status: 'paused', paused_at: new Date().toISOString(), paused_reason: reason,
      updated_at: new Date().toISOString(),
    });
    await logJobEvent(assignmentId, 'paused', { note: reason });
  }, [writeOrQueue, logJobEvent]);

  const resumeJob = useCallback(async (assignmentId: string) => {
    setAssignments(prev => prev.map(a => a.id === assignmentId ? {
      ...a, status: 'in_progress', paused_at: null, paused_reason: null,
    } : a));
    await writeOrQueue('field_assignments', 'update', assignmentId, {
      status: 'in_progress', paused_at: null, paused_reason: null,
      updated_at: new Date().toISOString(),
    });
    await logJobEvent(assignmentId, 'resumed');
  }, [writeOrQueue, logJobEvent]);

  // === Location pings ===
  const sendLocationPing = useCallback(async (
    assignmentId: string, lat: number, lng: number,
    batteryLevel?: number, heading?: number, speed?: number,
  ) => {
    if (!employee) return;
    const payload = {
      assignment_id: assignmentId, employee_id: employee.id,
      latitude: lat, longitude: lng, battery_level: batteryLevel || null,
      heading: heading ?? null, speed: speed ?? null,
    };
    if (!navigator.onLine) return;
    try {
      await supabase.from('field_location_pings').insert(payload);
    } catch { /* ignore */ }
  }, [employee]);

  // === Geofence auto-status + ETA tracking ===
  const geofenceStateRef = useRef<Record<string, boolean>>({});
  const lastPingTimeRef = useRef<Record<string, number>>({});
  const lastPingCoordsRef = useRef<Record<string, Coords>>({});
  const lastEtaRef = useRef<Record<string, number>>({});

  useEffect(() => {
    if (!employee) return;
    const trackableJobs = assignments.filter(a =>
      ['assigned', 'accepted'].includes(a.status) &&
      a.latitude != null && a.longitude != null
    );
    if (trackableJobs.length === 0) return;

    const stopWatch = watchPosition(async (coords: Coords) => {
      const battery = getBatteryLevel();
      const now = Date.now();

      for (const job of trackableJobs) {
        const target: Coords = { lat: job.latitude!, lng: job.longitude! };
        const radius = job.geofence_radius || 100;
        const inside = isInsideGeofence(coords, target, radius);
        const wasInside = geofenceStateRef.current[job.id] ?? false;
        const distMeters = haversineMeters(coords, target);

        const lastPing = lastPingTimeRef.current[job.id] ?? 0;
        const lastCoords = lastPingCoordsRef.current[job.id];
        const moved = !lastCoords || haversineMeters(lastCoords, coords) >= 50;
        const stale = now - lastPing >= 60000;
        if (moved || stale) {
          lastPingTimeRef.current[job.id] = now;
          lastPingCoordsRef.current[job.id] = coords;
          await sendLocationPing(job.id, coords.lat, coords.lng, battery, coords.heading, coords.speed);
        }

        // Geofence ENTER detected
        if (inside && !wasInside) {
          geofenceStateRef.current[job.id] = true;
          await logJobEvent(job.id, 'geofence_entered', {
            lat: coords.lat, lng: coords.lng,
            note: `Arrived at job site (${Math.round(distMeters)}m from center)`,
          });
          try {
            await supabase.from('field_geofence_events').insert({
              assignment_id: job.id, employee_id: employee.id,
              event_type: 'enter', latitude: coords.lat, longitude: coords.lng,
              distance_meters: Math.round(distMeters), eta_minutes: 0,
            });
          } catch { /* best-effort */ }
          pushToast({ type: 'info', title: 'Arrived at Job Site', body: `${job.service_name} — geofence entered` });
        }

        // Geofence EXIT detected (only if job not completed)
        if (!inside && wasInside) {
          geofenceStateRef.current[job.id] = false;
          await logJobEvent(job.id, 'geofence_exited', {
            lat: coords.lat, lng: coords.lng,
            note: `Left job site (${Math.round(distMeters)}m from center)`,
          });
          try {
            await supabase.from('field_geofence_events').insert({
              assignment_id: job.id, employee_id: employee.id,
              event_type: 'exit', latitude: coords.lat, longitude: coords.lng,
              distance_meters: Math.round(distMeters), eta_minutes: null,
            });
          } catch { /* best-effort */ }
        }

        // ETA updates when outside geofence (every 2 minutes or if ETA changed by 5+ min)
        if (!inside) {
          const distKm = haversineKm(coords, target);
          const eta = estimateEtaMinutes(distKm);
          const lastEta = lastEtaRef.current[job.id] ?? 0;
          if (Math.abs(eta - lastEta) >= 5 || lastEta === 0) {
            lastEtaRef.current[job.id] = eta;
            await logJobEvent(job.id, 'eta_updated', {
              lat: coords.lat, lng: coords.lng, etaMinutes: eta,
              note: `${Math.round(distKm * 1000)}m away, ETA ~${eta} min`,
            });
          }
        }
      }
    }, undefined, { enableHighAccuracy: false });

    return () => { stopWatch?.(); };
  }, [employee, assignments, sendLocationPing, logJobEvent]);

  return (
    <FieldStaffContext.Provider value={{
      assignments, tasks, checkIns, evidence, incidents, attendance,
      checklistTemplates, messages, notes, jobScores,
      loading, error, online, pendingSync, refresh, loadJobDetail,
      updateAssignmentStatus, saveSignature, toggleTask, addTask,
      checkIn, checkOut, uploadEvidence, uploadEvidenceFile, deleteEvidence,
      reportIncident, clockIn, clockOut, todayAttendance,
      sendMessage, addNote, pauseJob, resumeJob, sendLocationPing, logJobEvent,
    }}>
      {children}
    </FieldStaffContext.Provider>
  );
}

export function useFieldStaff() {
  const ctx = useContext(FieldStaffContext);
  if (!ctx) throw new Error('useFieldStaff must be used within FieldStaffProvider');
  return ctx;
}
