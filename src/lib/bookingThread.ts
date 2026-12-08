import { supabase } from './supabase';

export async function markBookingMessagesRead(bookingId: string) {
  await supabase.rpc('mark_booking_messages_read', { p_booking_id: bookingId });
}

export async function unreadMessageCount(): Promise<number> {
  const { data, error } = await supabase.rpc('my_unread_message_count');
  if (error || typeof data !== 'number') return 0;
  return data;
}

export async function openSupportTicketFromBooking(bookingId: string, subject: string) {
  const { data, error } = await supabase.rpc('open_support_ticket_from_booking', {
    p_booking_id: bookingId,
    p_subject: subject,
  });
  if (error) throw new Error(error.message);
  return data as string;
}

export async function uploadBookingImage(userId: string, bookingId: string, file: File) {
  if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(file.type)) {
    throw new Error('Only JPG, PNG, WebP, and GIF images are supported.');
  }
  if (file.size > 5 * 1024 * 1024) throw new Error('Image must be under 5MB.');
  const path = `${userId}/${bookingId}/${Date.now()}-${file.name.replace(/\s+/g, '-')}`;
  const { error } = await supabase.storage.from('documents').upload(path, file, { cacheControl: '3600', upsert: false });
  if (error) throw new Error('We could not upload that image.');
  const { data } = supabase.storage.from('documents').getPublicUrl(path);
  return { url: data.publicUrl, name: file.name };
}
