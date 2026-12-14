const RETURN_PATHS = new Set(['/payment-return', '/field-paid']);

export const config = {
  matcher: ['/payment-return', '/field-paid'],
};

/** Monime returns the browser with POST. Static hosting answers that with HTTP 405. */
export default function middleware(request: Request) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (request.method !== 'GET' && request.method !== 'HEAD' && RETURN_PATHS.has(path)) {
    return Response.redirect(url, 303);
  }
}
