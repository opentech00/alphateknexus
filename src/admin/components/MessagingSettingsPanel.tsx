import { useEffect, useState } from 'react';
import { AlertTriangle, Check, Loader2, Mail, MessageSquare, Shield } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { refreshPortalSettingsCache } from '../../hooks/usePortalSettings';

type EmailProvider = 'resend' | 'ses' | 'sendgrid';
type SmsProvider = 'twilio' | 'africas_talking' | 'termii';

interface LastSend {
  ok: boolean;
  error: string | null;
  created_at: string;
  to_hint: string | null;
}

interface MessagingStatus {
  require_email_verification: boolean;
  require_phone_verification: boolean;
  email_provider: EmailProvider;
  sms_provider: SmsProvider;
  email_from_address: string;
  email_from_name: string;
  sms_sender_id: string;
  email_configured: boolean;
  sms_configured: boolean;
  email_source: 'dashboard' | 'env' | 'none';
  sms_source: 'dashboard' | 'env' | 'none';
  email_key_hint: string | null;
  sms_key_hint: string | null;
  email_secret_provider: EmailProvider | null;
  sms_secret_provider: SmsProvider | null;
  last_email: LastSend | null;
  last_sms: LastSend | null;
}

const EMAIL_PROVIDERS: { id: EmailProvider; name: string; blurb: string }[] = [
  { id: 'resend', name: 'Resend', blurb: 'Simple HTTP API. Already used in this app.' },
  { id: 'ses', name: 'Amazon SES', blurb: 'Low cost at volume. Needs IAM access key + region.' },
  { id: 'sendgrid', name: 'SendGrid', blurb: 'Templates and a single API key.' },
];

const SMS_PROVIDERS: { id: SmsProvider; name: string; blurb: string }[] = [
  { id: 'twilio', name: 'Twilio', blurb: 'Account SID, Auth Token, and a From number.' },
  { id: 'africas_talking', name: "Africa's Talking", blurb: 'Username, API key, and sender ID. Strong in West Africa.' },
  { id: 'termii', name: 'Termii', blurb: 'API key and sender ID. Common for OTP in West Africa.' },
];

const empty: MessagingStatus = {
  require_email_verification: true,
  require_phone_verification: true,
  email_provider: 'resend',
  sms_provider: 'twilio',
  email_from_address: 'noreply@alphateknexus.com',
  email_from_name: 'AlphaTek Nexus',
  sms_sender_id: '',
  email_configured: false,
  sms_configured: false,
  email_source: 'none',
  sms_source: 'none',
  email_key_hint: null,
  sms_key_hint: null,
  email_secret_provider: null,
  sms_secret_provider: null,
  last_email: null,
  last_sms: null,
};

async function invokeMessaging(body: Record<string, unknown>) {
  const res = await supabase.functions.invoke('manage-messaging', { body });
  const err = res.error as { message?: string; context?: Response } | null;
  if (err?.context) {
    try {
      const parsed = await err.context.clone().json();
      if (parsed?.error) throw new Error(parsed.error);
    } catch (e) {
      if (e instanceof Error && e.message && !e.message.includes('json')) throw e;
    }
  }
  if (res.data && typeof res.data === 'object' && 'error' in (res.data as object) && (res.data as { error?: string }).error) {
    throw new Error((res.data as { error: string }).error);
  }
  if (err) throw new Error(err.message || 'Request failed');
  return res.data as MessagingStatus & { success?: boolean; sent_to?: string };
}

function lastLine(channel: string, row: LastSend | null): string {
  if (!row) return `${channel}: no sends yet`;
  const when = new Date(row.created_at).toLocaleString();
  if (row.ok) return `${channel} OK ${when}${row.to_hint ? ` (${row.to_hint})` : ''}`;
  return `${channel} failed ${when}: ${row.error || 'delivery failed'}`;
}

export function MessagingSettingsPanel() {
  const [status, setStatus] = useState<MessagingStatus>(empty);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  const [emailKey, setEmailKey] = useState('');
  const [sesAccessKeyId, setSesAccessKeyId] = useState('');
  const [sesRegion, setSesRegion] = useState('us-east-1');
  const [smsKey, setSmsKey] = useState('');
  const [twilioSid, setTwilioSid] = useState('');
  const [atUsername, setAtUsername] = useState('');
  const [testSmsTo, setTestSmsTo] = useState('');
  const [testing, setTesting] = useState<'email' | 'sms' | null>(null);

  const applyStatus = (data: MessagingStatus) => {
    setStatus({ ...empty, ...data });
    refreshPortalSettingsCache();
  };

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      const data = await invokeMessaging({ action: 'get' });
      applyStatus(data);
    } catch (e) {
      setError((e as Error).message || 'Could not load messaging settings. Deploy manage-messaging and apply the latest migration.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const flash = (msg: string) => {
    setSuccess(msg);
    setTimeout(() => setSuccess(''), 4000);
  };

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      const emailExtra: Record<string, string> = {};
      if (status.email_provider === 'ses') {
        emailExtra.accessKeyId = sesAccessKeyId;
        emailExtra.region = sesRegion;
      }
      const smsExtra: Record<string, string> = {};
      if (status.sms_provider === 'twilio') smsExtra.accountSid = twilioSid;
      if (status.sms_provider === 'africas_talking') smsExtra.username = atUsername;
      const data = await invokeMessaging({
        action: 'save',
        require_email_verification: status.require_email_verification,
        require_phone_verification: status.require_phone_verification,
        email_provider: status.email_provider,
        sms_provider: status.sms_provider,
        email_from_address: status.email_from_address,
        email_from_name: status.email_from_name,
        sms_sender_id: status.sms_sender_id,
        email_api_key: emailKey.trim() || undefined,
        email_extra: emailKey.trim() ? emailExtra : undefined,
        sms_api_key: smsKey.trim() || undefined,
        sms_extra: smsKey.trim() ? smsExtra : undefined,
      });
      applyStatus(data);
      setEmailKey('');
      setSesAccessKeyId('');
      setSmsKey('');
      setTwilioSid('');
      setAtUsername('');
      flash('Messaging settings saved.');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const clearChannel = async (channel: 'email' | 'sms') => {
    const label = channel === 'email' ? 'email key' : 'SMS credentials';
    if (!window.confirm(`Clear saved ${label}? Verification must be off unless an Edge Function secret still covers this channel.`)) return;
    setSaving(true);
    setError('');
    try {
      const data = await invokeMessaging({ action: channel === 'email' ? 'clear_email' : 'clear_sms' });
      applyStatus(data);
      flash(`${label.charAt(0).toUpperCase() + label.slice(1)} cleared.`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const testEmail = async () => {
    setTesting('email');
    setError('');
    try {
      const data = await invokeMessaging({ action: 'test_email' });
      applyStatus(data);
      flash(`Test verification email sent to ${data.sent_to || 'your admin email'}. That code cannot sign anyone in.`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setTesting(null);
    }
  };

  const testSms = async () => {
    setTesting('sms');
    setError('');
    try {
      const data = await invokeMessaging({ action: 'test_sms', to: testSmsTo.trim() });
      applyStatus(data);
      flash(`Test OTP SMS sent to ${data.sent_to}. That code cannot sign anyone in.`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setTesting(null);
    }
  };

  if (loading) {
    return <div className="flex justify-center py-10"><Loader2 className="w-5 h-5 animate-spin text-slate-400" /></div>;
  }

  const emailMismatch = Boolean(
    status.email_secret_provider && status.email_secret_provider !== status.email_provider && !emailKey.trim(),
  );
  const smsMismatch = Boolean(
    status.sms_secret_provider && status.sms_secret_provider !== status.sms_provider && !smsKey.trim(),
  );

  return (
    <div className="bg-white rounded-xl border border-slate-200 p-5 space-y-6">
      {error && (
        <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 border border-red-200 rounded-xl px-3 py-2">
          <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" /> {error}
        </div>
      )}
      {success && (
        <div className="flex items-start gap-2 text-sm text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-xl px-3 py-2">
          <Check className="w-4 h-4 mt-0.5 flex-shrink-0" /> {success}
        </div>
      )}

      <p className="text-xs text-slate-500">
        API keys are encrypted on the server. They never go into Vercel or the frontend bundle. Signup OTP, receipts, invoices, and campaigns use these providers.
      </p>
      <p className="text-xs text-slate-500">
        {lastLine('Last email', status.last_email)} · {lastLine('Last SMS', status.last_sms)}
      </p>

      <section>
        <h4 className="text-sm font-semibold text-slate-800 flex items-center gap-2">
          <Shield className="w-4 h-4 text-emerald-600" /> Signup verification
        </h4>
        <div className="mt-3 space-y-3">
          <ToggleRow
            title="Email verification"
            description="New clients enter a 6-digit code from email before using bookings and wallet."
            enabled={status.require_email_verification}
            warning={!status.email_configured ? 'Save an email provider before turning this on.' : undefined}
            lockedOn={!status.email_configured}
            onToggle={() => {
              if (!status.require_email_verification && !status.email_configured) return;
              setStatus((s) => ({ ...s, require_email_verification: !s.require_email_verification }));
            }}
          />
          <ToggleRow
            title="SMS OTP"
            description="New clients confirm their unique phone with an SMS code. Three codes per number per day."
            enabled={status.require_phone_verification}
            warning={!status.sms_configured ? 'Save an SMS provider before turning this on.' : undefined}
            lockedOn={!status.sms_configured}
            onToggle={() => {
              if (!status.require_phone_verification && !status.sms_configured) return;
              setStatus((s) => ({ ...s, require_phone_verification: !s.require_phone_verification }));
            }}
          />
        </div>
      </section>

      <section className="border-t border-slate-100 pt-5 space-y-4">
        <h4 className="text-sm font-semibold text-slate-800 flex items-center gap-2">
          <Mail className="w-4 h-4 text-blue-600" /> Email delivery
        </h4>
        <p className="text-xs text-slate-500">
          Status: {status.email_configured ? `Configured (${status.email_source === 'env' ? 'Edge Function secret' : status.email_key_hint || 'saved'})` : 'Not configured'}
        </p>
        {emailMismatch && (
          <p className="text-xs text-amber-700">Saved key is for {status.email_secret_provider}. Paste a {status.email_provider} key before saving.</p>
        )}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          {EMAIL_PROVIDERS.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => setStatus((s) => ({ ...s, email_provider: p.id }))}
              className={`text-left rounded-xl border px-3 py-3 ${
                status.email_provider === p.id ? 'border-emerald-500 bg-emerald-50' : 'border-slate-200'
              }`}
            >
              <p className="text-sm font-semibold text-slate-900">{p.name}</p>
              <p className="text-[11px] text-slate-500 mt-1">{p.blurb}</p>
            </button>
          ))}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="block">
            <span className="text-xs font-semibold text-slate-500 uppercase tracking-wide">From name</span>
            <input
              value={status.email_from_name}
              onChange={(e) => setStatus((s) => ({ ...s, email_from_name: e.target.value }))}
              className="mt-1.5 w-full px-3 py-2.5 rounded-xl border border-slate-200 text-sm"
            />
          </label>
          <label className="block">
            <span className="text-xs font-semibold text-slate-500 uppercase tracking-wide">From email</span>
            <input
              value={status.email_from_address}
              onChange={(e) => setStatus((s) => ({ ...s, email_from_address: e.target.value }))}
              className="mt-1.5 w-full px-3 py-2.5 rounded-xl border border-slate-200 text-sm"
            />
          </label>
        </div>
        {status.email_provider === 'ses' && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block">
              <span className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Access Key ID</span>
              <input
                value={sesAccessKeyId}
                onChange={(e) => setSesAccessKeyId(e.target.value)}
                autoComplete="off"
                className="mt-1.5 w-full px-3 py-2.5 rounded-xl border border-slate-200 text-sm"
              />
            </label>
            <label className="block">
              <span className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Region</span>
              <input
                value={sesRegion}
                onChange={(e) => setSesRegion(e.target.value)}
                placeholder="us-east-1"
                className="mt-1.5 w-full px-3 py-2.5 rounded-xl border border-slate-200 text-sm"
              />
            </label>
          </div>
        )}
        <label className="block">
          <span className="text-xs font-semibold text-slate-500 uppercase tracking-wide">
            {status.email_provider === 'ses' ? 'Secret access key' : 'API key'}
          </span>
          <input
            type="password"
            value={emailKey}
            onChange={(e) => setEmailKey(e.target.value)}
            autoComplete="new-password"
            placeholder={status.email_key_hint ? `Saved ${status.email_key_hint}` : 'Paste key — it will not be shown again'}
            className="mt-1.5 w-full px-3 py-2.5 rounded-xl border border-slate-200 text-sm"
          />
        </label>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => void testEmail()} disabled={testing !== null || !status.email_configured} className="px-4 py-2.5 border border-slate-200 text-sm font-semibold rounded-xl disabled:opacity-50">
            {testing === 'email' ? 'Sending…' : 'Send test to me'}
          </button>
          <button type="button" onClick={() => void clearChannel('email')} disabled={saving || !status.email_key_hint || status.email_source === 'env'} className="px-4 py-2.5 border border-slate-200 text-sm font-semibold rounded-xl disabled:opacity-50">
            Clear email key
          </button>
        </div>
      </section>

      <section className="border-t border-slate-100 pt-5 space-y-4">
        <h4 className="text-sm font-semibold text-slate-800 flex items-center gap-2">
          <MessageSquare className="w-4 h-4 text-amber-600" /> SMS OTP
        </h4>
        <p className="text-xs text-slate-500">
          Status: {status.sms_configured ? `Configured (${status.sms_source === 'env' ? 'Edge Function secret' : status.sms_key_hint || 'saved'})` : 'Not configured'}
        </p>
        {smsMismatch && (
          <p className="text-xs text-amber-700">Saved key is for {status.sms_secret_provider}. Paste a {status.sms_provider} key before saving.</p>
        )}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          {SMS_PROVIDERS.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => setStatus((s) => ({ ...s, sms_provider: p.id }))}
              className={`text-left rounded-xl border px-3 py-3 ${
                status.sms_provider === p.id ? 'border-emerald-500 bg-emerald-50' : 'border-slate-200'
              }`}
            >
              <p className="text-sm font-semibold text-slate-900">{p.name}</p>
              <p className="text-[11px] text-slate-500 mt-1">{p.blurb}</p>
            </button>
          ))}
        </div>
        {status.sms_provider === 'twilio' && (
          <label className="block">
            <span className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Account SID</span>
            <input
              value={twilioSid}
              onChange={(e) => setTwilioSid(e.target.value)}
              autoComplete="off"
              className="mt-1.5 w-full px-3 py-2.5 rounded-xl border border-slate-200 text-sm"
            />
          </label>
        )}
        {status.sms_provider === 'africas_talking' && (
          <label className="block">
            <span className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Username</span>
            <input
              value={atUsername}
              onChange={(e) => setAtUsername(e.target.value)}
              autoComplete="off"
              className="mt-1.5 w-full px-3 py-2.5 rounded-xl border border-slate-200 text-sm"
            />
          </label>
        )}
        <label className="block">
          <span className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Sender ID / From number</span>
          <input
            value={status.sms_sender_id}
            onChange={(e) => setStatus((s) => ({ ...s, sms_sender_id: e.target.value }))}
            placeholder={status.sms_provider === 'twilio' ? '+232… or short code' : 'ALPHATEK'}
            className="mt-1.5 w-full px-3 py-2.5 rounded-xl border border-slate-200 text-sm"
          />
        </label>
        <label className="block">
          <span className="text-xs font-semibold text-slate-500 uppercase tracking-wide">
            {status.sms_provider === 'twilio' ? 'Auth token' : 'API key'}
          </span>
          <input
            type="password"
            value={smsKey}
            onChange={(e) => setSmsKey(e.target.value)}
            autoComplete="new-password"
            placeholder={status.sms_key_hint ? `Saved ${status.sms_key_hint}` : 'Paste secret — it will not be shown again'}
            className="mt-1.5 w-full px-3 py-2.5 rounded-xl border border-slate-200 text-sm"
          />
        </label>
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            value={testSmsTo}
            onChange={(e) => setTestSmsTo(e.target.value)}
            placeholder="+23276123456"
            className="flex-1 px-3 py-2.5 rounded-xl border border-slate-200 text-sm"
          />
          <button type="button" onClick={() => void testSms()} disabled={testing !== null || !status.sms_configured} className="px-4 py-2.5 border border-slate-200 text-sm font-semibold rounded-xl disabled:opacity-50">
            {testing === 'sms' ? 'Sending…' : 'Send test SMS'}
          </button>
          <button type="button" onClick={() => void clearChannel('sms')} disabled={saving || !status.sms_key_hint || status.sms_source === 'env'} className="px-4 py-2.5 border border-slate-200 text-sm font-semibold rounded-xl disabled:opacity-50">
            Clear SMS key
          </button>
        </div>
      </section>

      <div className="flex justify-end border-t border-slate-100 pt-4">
        <button
          type="button"
          onClick={() => void save()}
          disabled={saving}
          className="inline-flex items-center gap-2 px-4 py-2.5 bg-emerald-600 text-white text-sm font-semibold rounded-xl hover:bg-emerald-700 disabled:opacity-50"
        >
          {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
          Save
        </button>
      </div>
    </div>
  );
}

function ToggleRow({
  title,
  description,
  enabled,
  warning,
  lockedOn,
  onToggle,
}: {
  title: string;
  description: string;
  enabled: boolean;
  warning?: string;
  lockedOn?: boolean;
  onToggle: () => void;
}) {
  const blocked = lockedOn && !enabled;
  return (
    <div className="rounded-xl border border-slate-200 px-3 py-3">
      <div className="flex items-center gap-3">
        <div className="flex-1 min-w-0">
          <p className="text-sm font-semibold text-slate-800">{title}</p>
          <p className="text-xs text-slate-500 mt-0.5">{description}</p>
          {warning && <p className="text-xs text-amber-700 mt-1">{warning}</p>}
        </div>
        <button
          type="button"
          onClick={onToggle}
          disabled={blocked}
          className={`relative inline-flex items-center h-7 w-12 rounded-full flex-shrink-0 disabled:opacity-50 ${enabled ? 'bg-emerald-500' : 'bg-slate-300'}`}
        >
          <span className={`inline-block w-5 h-5 bg-white rounded-full shadow-sm ${enabled ? 'translate-x-6' : 'translate-x-1'}`} />
        </button>
      </div>
    </div>
  );
}
