// Kortix instance rules for the desktop shell — pure, no Electron, no files.
//
// What the instance chooser (instance-chooser.js) decides: how a typed URL
// becomes the URL the app loads, whether that URL answers, how a network error
// reads, and how the default option is labelled. Files live in
// instance-store.js.

const { createTranslator } = require('./i18n');

const PROBE_TIMEOUT_MS = 8_000;

const LOOPBACK_HOST = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$|\.localhost$/;

/** @typedef {{ kind: 'default' } | { kind: 'custom', url: string }} InstanceChoice */

/**
 * Turn what the user typed into the URL the window loads.
 *
 * @param {unknown} raw
 * @returns {{ ok: true, url: string } | { ok: false, error: string }}
 */
function normalizeInstanceUrl(raw, locale = 'en') {
  const t = createTranslator(locale);
  const input = typeof raw === 'string' ? raw.trim() : '';
  if (!input) return { ok: false, error: t('instance.urlEmpty') };

  // `localhost:3000` parses as the scheme `localhost:`. A host:port prefix is a
  // bare host, not a scheme.
  const isHostPort = /^[^\s/:]+:\d+(?:[/?#]|$)/.test(input);
  const hasScheme = !isHostPort && /^[a-z][a-z0-9+.-]*:/i.test(input);
  let candidate = input;
  if (!hasScheme) {
    const bareHost = input.startsWith('[')
      ? input.slice(0, input.indexOf(']') + 1)
      : input.split(/[/:?#]/)[0];
    candidate = `${LOOPBACK_HOST.test(bareHost.toLowerCase()) ? 'http' : 'https'}://${input}`;
  }

  let url;
  try {
    url = new URL(candidate);
  } catch {
    return { ok: false, error: t('instance.urlInvalid') };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, error: t('instance.urlScheme') };
  }
  if (url.username || url.password) {
    return { ok: false, error: t('instance.urlCredentials') };
  }
  if (!url.hostname) return { ok: false, error: t('instance.urlInvalid') };

  url.search = '';
  url.hash = '';
  // Same landing path as the Production / Dev / Local presets.
  if (url.pathname === '/') url.pathname = '/workspaces';
  return { ok: true, url: url.toString() };
}

/** Label for the "use the default" option. */
function describeDefaultInstance(defaultUrl, locale = 'en') {
  const t = createTranslator(locale);
  let parsed;
  try {
    parsed = new URL(defaultUrl);
  } catch {
    return { title: t('instance.defaultNeutral'), host: String(defaultUrl) };
  }
  const isCloud = parsed.hostname === 'kortix.com' || parsed.hostname.endsWith('.kortix.com');
  return { title: isCloud ? t('instance.defaultCloud') : t('instance.defaultNeutral'), host: parsed.host };
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return String(url);
  }
}

/**
 * One sentence for a Chromium network error. `raw` is a did-fail-load
 * description (`ERR_NAME_NOT_RESOLVED`) or a net.fetch message
 * (`net::ERR_NAME_NOT_RESOLVED`).
 */
function explainNetError(host, raw, locale = 'en') {
  const t = createTranslator(locale);
  const code = /ERR_[A-Z0-9_]+/.exec(String(raw || ''))?.[0];
  if (!code) return t('instance.net.generic', { host });
  if (code.startsWith('ERR_CERT_')) return t('instance.net.cert', { host });
  switch (code) {
    case 'ERR_NAME_NOT_RESOLVED':
    case 'ERR_NAME_RESOLUTION_FAILED':
      return t('instance.net.notFound', { host });
    case 'ERR_CONNECTION_REFUSED':
      return t('instance.net.refused', { host });
    case 'ERR_INTERNET_DISCONNECTED':
      return t('instance.net.offline');
    case 'ERR_CONNECTION_TIMED_OUT':
    case 'ERR_TIMED_OUT':
      return t('instance.net.timedOut', { host });
    case 'ERR_ADDRESS_UNREACHABLE':
      return t('instance.net.unreachable', { host });
    case 'ERR_CONNECTION_RESET':
    case 'ERR_CONNECTION_CLOSED':
      return t('instance.net.closed', { host });
    case 'ERR_SSL_PROTOCOL_ERROR':
    case 'ERR_SSL_VERSION_OR_CIPHER_MISMATCH':
      return t('instance.net.ssl', { host });
    default:
      return t('instance.net.withCode', { host, code });
  }
}

/**
 * Can this machine reach the instance? Any HTTP status counts: a self-hosted
 * instance behind HTTP Basic answers 401, and that is still the right server.
 * Only a network failure or a timeout is "unreachable".
 *
 * @param {string} url normalized instance URL
 * @param {{ fetch: (url: string, init: object) => Promise<{ status: number }>, timeoutMs?: number, locale?: 'en' | 'zh' }} deps
 * @returns {Promise<{ ok: true, status: number } | { ok: false, error: string }>}
 */
async function probeInstance(url, { fetch, timeoutMs = PROBE_TIMEOUT_MS, locale = 'en' }) {
  const t = createTranslator(locale);
  const host = hostOf(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'HEAD',
      // Never send the user's cookies or answer an auth challenge from a probe.
      credentials: 'omit',
      signal: controller.signal,
    });
    return { ok: true, status: res.status };
  } catch (e) {
    if (controller.signal.aborted) {
      return { ok: false, error: t('instance.probeTimeout', { host, seconds: Math.max(1, Math.ceil(timeoutMs / 1000)) }) };
    }
    return { ok: false, error: explainNetError(host, e && e.message, locale) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Turn one chooser submission into a choice to save. Saves nothing.
 *
 * @param {{ kind: 'default' | 'custom', url?: string, force?: boolean }} submission
 *   `force` skips the reachability check ("Continue Anyway").
 * @param {{ fetch: (url: string, init: object) => Promise<{ status: number }>, locale?: 'en' | 'zh' }} deps
 * @returns {Promise<{ ok: true, choice: InstanceChoice } | { ok: false, error: string, unreachable?: true }>}
 */
async function checkInstanceChoice({ kind, url, force }, { fetch, locale = 'en' }) {
  if (kind !== 'custom') return { ok: true, choice: { kind: 'default' } };
  const normalized = normalizeInstanceUrl(url, locale);
  if (!normalized.ok) return normalized;
  if (!force) {
    const probe = await probeInstance(normalized.url, { fetch, locale });
    if (!probe.ok) return { ok: false, error: probe.error, unreachable: true };
  }
  return { ok: true, choice: { kind: 'custom', url: normalized.url } };
}

module.exports = {
  PROBE_TIMEOUT_MS,
  normalizeInstanceUrl,
  describeDefaultInstance,
  hostOf,
  explainNetError,
  probeInstance,
  checkInstanceChoice,
};
