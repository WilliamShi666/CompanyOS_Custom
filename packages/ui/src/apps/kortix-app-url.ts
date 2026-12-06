/**
 * Kortix Apps already provide their own signed edge, lifecycle page, access
 * exchange, and iframe policy. Keep these URLs on their direct origin. Routing
 * them through a session's generic web forward proxy breaks host-only access
 * cookies and adds one avoidable network hop.
 */
function normalizeAppsBaseDomain(raw: string | undefined): string {
  if (!raw) return '';
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .split('/')[0]!
    .split(':')[0]!
    .replace(/^\.+/, '')
    .replace(/\.+$/, '');
}

export function isKortixAppUrl(candidate: string, baseDomain?: string): boolean {
  try {
    const url = new URL(candidate);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (
      host === 'apps.kortix.com' ||
      host.endsWith('.apps.kortix.com') ||
      host.endsWith('.apps.localhost')
    ) {
      return true;
    }
    const configuredBase = normalizeAppsBaseDomain(
      baseDomain ??
        (typeof process !== 'undefined'
          ? process.env.KORTIX_APPS_BASE_DOMAIN || process.env.NEXT_PUBLIC_KORTIX_APPS_BASE_DOMAIN
          : undefined),
    );
    if (!configuredBase) return false;
    return host === configuredBase || host.endsWith(`.${configuredBase}`);
  } catch {
    return false;
  }
}
