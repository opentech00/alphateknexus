import type { SyncQueueItem } from './types';

const STORAGE_KEY = 'field_staff_sync_queue';
const PHOTO_DB = 'alphatek_field_photos';
const PHOTO_STORE = 'blobs';

export const MAX_SYNC_ATTEMPTS = 8;

export function backoffMs(attempts: number): number {
  return Math.min(30_000, 2_000 * 2 ** Math.max(0, attempts - 1));
}

export function isSyncDue(item: SyncQueueItem, now = Date.now()): boolean {
  if (item.attempts >= MAX_SYNC_ATTEMPTS) return false;
  if (!item.lastAttemptAt) return true;
  return now - new Date(item.lastAttemptAt).getTime() >= backoffMs(item.attempts);
}

function readQueue(): SyncQueueItem[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) as SyncQueueItem[] : [];
  } catch {
    return [];
  }
}

function writeQueue(items: SyncQueueItem[]): boolean {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
    return true;
  } catch {
    return false;
  }
}

function isDataUrl(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith('data:');
}

function stripPhotoDataUrls(payload: Record<string, unknown>): Record<string, unknown> {
  const next = { ...payload };
  for (const key of Object.keys(next)) {
    if (isDataUrl(next[key])) next[key] = null;
  }
  return next;
}

export function enqueueSync(item: Omit<SyncQueueItem, 'id' | 'createdAt' | 'attempts' | 'status'>): SyncQueueItem | null {
  const full: SyncQueueItem = {
    ...item,
    payload: stripPhotoDataUrls(item.payload),
    id: `sync_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    createdAt: new Date().toISOString(),
    attempts: 0,
    status: 'pending',
  };
  const q = readQueue();
  q.push(full);
  if (!writeQueue(q)) return null;
  return full;
}

export function getQueue(): SyncQueueItem[] {
  return readQueue();
}

export function updateQueueItem(id: string, patch: Partial<SyncQueueItem>): void {
  const q = readQueue().map(item => item.id === id ? { ...item, ...patch } : item);
  writeQueue(q);
}

export function removeQueueItem(id: string): void {
  writeQueue(readQueue().filter(item => item.id !== id));
}

export function clearQueue(): void {
  writeQueue([]);
}

export function getPendingCount(): number {
  return readQueue().filter(i =>
    (i.status === 'pending' || i.status === 'failed') && i.attempts < MAX_SYNC_ATTEMPTS
  ).length;
}

function openPhotoDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(PHOTO_DB, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(PHOTO_STORE)) {
        req.result.createObjectStore(PHOTO_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function storeQueuedPhoto(file: Blob, name = 'photo.jpg'): Promise<string> {
  const id = `photo_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const db = await openPhotoDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(PHOTO_STORE, 'readwrite');
    tx.objectStore(PHOTO_STORE).put({ blob: file, name, type: file.type || 'image/jpeg' }, id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
  return id;
}

export async function getQueuedPhoto(id: string): Promise<{ blob: Blob; name: string; type: string } | null> {
  const db = await openPhotoDb();
  const row = await new Promise<{ blob: Blob; name: string; type: string } | undefined>((resolve, reject) => {
    const tx = db.transaction(PHOTO_STORE, 'readonly');
    const req = tx.objectStore(PHOTO_STORE).get(id);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return row || null;
}

export async function removeQueuedPhoto(id: string): Promise<void> {
  const db = await openPhotoDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(PHOTO_STORE, 'readwrite');
    tx.objectStore(PHOTO_STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}
