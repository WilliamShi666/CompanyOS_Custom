import type { Context, Next } from 'hono';

const NO_TRANSFORM_RE = /(?:^|,)\s*no-transform(?=\s*(?:$|,))/i;

/** Credential-bearing and cookie-setting responses must never enter a shared cache. */
export async function protectResponseCache(c: Context, next: Next): Promise<void> {
  await next();

  if (
    !c.req.header('Authorization') &&
    !c.req.header('Cookie') &&
    !c.req.header('X-Kortix-Token') &&
    !c.get('authType') &&
    !c.res.headers.has('set-cookie')
  ) return;

  const existingCacheControl = c.res.headers.get('cache-control') ?? '';
  const contentType = (c.res.headers.get('content-type') ?? '').trim().toLowerCase();
  const preserveNoTransform =
    contentType.startsWith('text/event-stream') || NO_TRANSFORM_RE.test(existingCacheControl);

  // CDN-specific directives can override Cache-Control at the edge.
  // Preserve `no-transform` for SSE streams and responses that explicitly opt
  // out of proxy compression/buffering (e.g. Next.js `compress: true`).
  for (const name of [
    'Cache-Control',
    'CDN-Cache-Control',
    'Cloudflare-CDN-Cache-Control',
    'Surrogate-Control',
  ]) {
    const existingHeader = c.res.headers.get(name) ?? '';
    const directive =
      preserveNoTransform || NO_TRANSFORM_RE.test(existingHeader)
        ? 'private, no-store, no-transform'
        : 'private, no-store';
    c.header(name, directive);
  }
}
