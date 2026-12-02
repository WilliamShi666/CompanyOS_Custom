/**
 * Transient transport failures (e.g. `TypeError: Failed to fetch` while the
 * local API restarts) and client timeouts must warn cleanly instead of calling
 * `console.error` with an `Error` instance that lights up the Next.js dev overlay.
 */
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { ApiError } from '@kortix/sdk';
import { createTranslator, defaultUiMessages } from '../../i18n';

const errorToast = mock((_message: string, _options?: { description?: string }) => undefined);
const captureException = mock((_error: unknown, _context?: unknown) => undefined);
mock.module('../../primitives/toast', () => ({ errorToast, warningToast: mock() }));
mock.module('../../lib/telemetry', () => ({ captureException }));
const { handleApiError } = await import('./error-handler');
const t = createTranslator({ locale: 'en', messages: defaultUiMessages, namespace: 'hardcodedUi.i18nComplete' });

let consoleErrorSpy: ReturnType<typeof spyOn>;
let consoleWarnSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  errorToast.mockClear();
  captureException.mockClear();
  consoleErrorSpy = spyOn(console, 'error').mockImplementation(() => {});
  consoleWarnSpy = spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  consoleErrorSpy.mockRestore();
  consoleWarnSpy.mockRestore();
});

test('transient Failed to fetch logs via console.warn and never console.error', () => {
  const err = new ApiError('Failed to fetch', { name: 'TypeError' });
  handleApiError(err, { operation: 'perform action', silent: false }, t);
  expect(consoleErrorSpy).not.toHaveBeenCalled();
  expect(consoleWarnSpy).toHaveBeenCalledTimes(1);
});

test('transient POST Failed to fetch and TIMEOUT also log via console.warn', () => {
  handleApiError(new ApiError('Failed to fetch: POST /workspaces/p1/sessions', { name: 'TypeError' }), undefined, t);
  handleApiError(new ApiError('Request timed out after 30s', { code: 'TIMEOUT' }), undefined, t);
  expect(consoleErrorSpy).not.toHaveBeenCalled();
  expect(consoleWarnSpy).toHaveBeenCalledTimes(2);
});

test('genuine 500 server error still logs via console.error', () => {
  handleApiError(new ApiError('Internal error', { status: 500 }), undefined, t);
  expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
  expect(consoleWarnSpy).not.toHaveBeenCalled();
});
