import { useEffect, useRef } from 'react';
import { supabase } from '../../lib/supabase';
import { showBrowserNotification } from '../../lib/pushNotifications';
import { setSkipIncomingMessageToasts, toast } from '../../components/toast/toast';

const SOUND_KEY = 'admin-message-chime';

let audioContext: AudioContext | null = null;
let activeConversationId: string | null = null;
let focusHandler: ((bookingId: string) => void) | null = null;

export function adminMessageSoundEnabled() {
  return localStorage.getItem(SOUND_KEY) !== '0';
}

export function setAdminMessageSoundEnabled(enabled: boolean) {
  localStorage.setItem(SOUND_KEY, enabled ? '1' : '0');
}

export function setActiveAdminConversation(bookingId: string | null) {
  activeConversationId = bookingId;
}

export function registerAdminMessageFocus(handler: ((bookingId: string) => void) | null) {
  focusHandler = handler;
  return () => {
    if (focusHandler === handler) focusHandler = null;
  };
}

export function openAdminMessage(bookingId: string) {
  focusHandler?.(bookingId);
}

export function playAdminMessageChime() {
  if (!adminMessageSoundEnabled()) return;
  try {
    if (!audioContext) {
      const AudioCtx = window.AudioContext || (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      audioContext = new AudioCtx();
    }
    if (audioContext.state === 'suspended') void audioContext.resume();
    const now = audioContext.currentTime;
    [880, 1320].forEach((freq, i) => {
      const osc = audioContext!.createOscillator();
      const gain = audioContext!.createGain();
      osc.connect(gain);
      gain.connect(audioContext!.destination);
      osc.frequency.value = freq;
      osc.type = 'sine';
      const start = now + i * 0.12;
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(0.15, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, start + 0.25);
      osc.start(start);
      osc.stop(start + 0.3);
    });
  } catch {
    // Audio is optional.
  }
}

type IncomingMessage = {
  id?: string;
  booking_id?: string;
  sender_id?: string;
  sender_name?: string;
  content?: string | null;
  is_admin?: boolean;
};

export function useAdminMessageAlerts(enabled: boolean) {
  const seen = useRef(new Set<string>());

  useEffect(() => setSkipIncomingMessageToasts(enabled), [enabled]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let channel: ReturnType<typeof supabase.channel> | null = null;

    void (async () => {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user || cancelled) return;

      channel = supabase
        .channel(`admin-message-alerts-${user.id}-${Math.random().toString(36).slice(2)}`)
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages' }, (payload) => {
          const row = payload.new as IncomingMessage;
          if (!row.id || row.is_admin || row.sender_id === user.id) return;
          if (seen.current.has(row.id)) return;
          seen.current.add(row.id);
          if (!row.booking_id) return;
          if (activeConversationId === row.booking_id) return;

          const name = row.sender_name?.trim() || 'A client';
          const preview = (row.content || 'Sent an attachment').trim().slice(0, 140);
          const bookingId = row.booking_id;
          playAdminMessageChime();
          toast.info({
            id: `admin_message_${row.id}`,
            title: `New message from ${name}`,
            body: preview,
            duration: 8000,
            action: {
              label: 'Open conversation',
              onClick: () => openAdminMessage(bookingId),
            },
          });
          showBrowserNotification(`New message from ${name}`, preview, {
            screen: 'admin-messages',
            booking_id: bookingId,
          });
        })
        .subscribe();
    })();

    return () => {
      cancelled = true;
      if (channel) supabase.removeChannel(channel);
    };
  }, [enabled]);
}
