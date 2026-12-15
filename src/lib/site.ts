/** Canonical production origin. Monime returns and iOS A2HS require public HTTPS. */
export const PRODUCTION_HTTPS_ORIGIN = 'https://www.alphateknexus.com';

/** Hosts that serve this production app. The Vercel hostname remains during the domain move. */
export const PRODUCTION_ORIGINS = [
  'https://www.alphateknexus.com',
  'https://alphateknexus.com',
  'https://alphateknexus.vercel.app',
] as const;

export function isProductionOrigin(origin: string): boolean {
  try {
    return (PRODUCTION_ORIGINS as readonly string[]).includes(new URL(origin).origin);
  } catch {
    return false;
  }
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local');
}

export function isPublicHttpsOrigin(origin = typeof window !== 'undefined' ? window.location.origin : ''): boolean {
  try {
    const url = new URL(origin);
    return url.protocol === 'https:' && !isLoopbackHost(url.hostname);
  } catch {
    return false;
  }
}
