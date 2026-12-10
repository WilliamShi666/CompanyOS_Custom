/**
 * Input rules of the create-schedule sheet (COR-155). Pure: no React.
 *
 * Cron: the server validates with croner (`apps/api/src/projects/
 * trigger-schedule.ts`, `validateTriggerCron`), which accepts 5 or 6 fields.
 * The API and SDK document the stored form as a 6-field expression with
 * seconds first, and every preset (`CRON_PRESETS`) is 6-field. So a user
 * types the usual 5-field cron (`0 9 * * *`) and `normalizeCron` sends
 * `0 0 9 * * *`: the stored value matches the presets and `describeCron`
 * names it. A 6-field expression passes through unchanged.
 *
 * Time zone: a new schedule defaults to the device's IANA zone, not UTC.
 */

import { TIMEZONES, type ScheduleTranslateFn } from './triggers-format';

function tr(t: ScheduleTranslateFn | undefined, key: string, defaultValue: string, vars?: Record<string, unknown>): string {
  if (!t) {
    if (!vars) return defaultValue;
    return defaultValue.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k] ?? ''));
  }
  return vars ? t(key, { defaultValue, ...vars }) : t(key, defaultValue);
}

export type CronResult = { ok: true; cron: string } | { ok: false; error: string };

/** croner's nicknames. */
const NICKNAMES = new Set(['@yearly', '@annually', '@monthly', '@weekly', '@daily', '@hourly']);

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

interface FieldSpec {
  label: string;
  key: string;
  min: number;
  max: number;
  names?: string[];
  /** `?` and croner's L / W / # forms are allowed here. */
  dayField?: boolean;
}

/** The 6 stored fields, seconds first. */
const FIELDS: FieldSpec[] = [
  { label: 'Second', key: 'schedules.cronFields.second', min: 0, max: 59 },
  { label: 'Minute', key: 'schedules.cronFields.minute', min: 0, max: 59 },
  { label: 'Hour', key: 'schedules.cronFields.hour', min: 0, max: 23 },
  { label: 'Day of month', key: 'schedules.cronFields.dayOfMonth', min: 1, max: 31, dayField: true },
  { label: 'Month', key: 'schedules.cronFields.month', min: 1, max: 12, names: MONTHS },
  { label: 'Weekday', key: 'schedules.cronFields.weekday', min: 0, max: 7, names: DAYS, dayField: true },
];

export const CRON_FORMAT_HINT = '5 fields: minute hour day month weekday';

function valueOf(token: string, spec: FieldSpec): number | null {
  if (/^\d+$/.test(token)) return Number(token);
  if (spec.names) {
    const i = spec.names.indexOf(token.toUpperCase());
    if (i !== -1) return spec.label === 'Month' ? i + 1 : i;
  }
  return null;
}

/** `null` when the field is valid, else the message. */
function checkField(field: string, spec: FieldSpec, t?: ScheduleTranslateFn): string | null {
  const fieldLabel = tr(t, spec.key, spec.label);
  for (const part of field.split(',')) {
    if (!part) return tr(t, 'schedules.cronErrors.emptyListItem', '{{field}} has an empty list item', { field: fieldLabel });
    const m = /^([^/]+)(?:\/(\d+))?$/.exec(part);
    if (!m) return tr(t, 'schedules.cronErrors.invalidPart', '{{field}} "{{part}}" is not valid', { field: fieldLabel, part });
    const [, base, step] = m;
    if (step !== undefined && Number(step) < 1) {
      return tr(t, 'schedules.cronErrors.stepMin', '{{field}} step must be 1 or more', { field: fieldLabel });
    }
    if (base === '*') continue;
    if (base === '?' && spec.dayField) continue;
    // croner's last-day / nearest-weekday / nth-weekday forms: the server
    // checks them.
    if (spec.dayField && /[LW#]/i.test(base) && /^[0-9A-Z#-]+$/i.test(base)) continue;
    const bounds = base.split('-');
    if (bounds.length > 2) return tr(t, 'schedules.cronErrors.invalidPart', '{{field}} "{{part}}" is not valid', { field: fieldLabel, part });
    const values = bounds.map((b) => valueOf(b, spec));
    if (values.some((v) => v === null)) return tr(t, 'schedules.cronErrors.invalidPart', '{{field}} "{{part}}" is not valid', { field: fieldLabel, part });
    if (values.some((v) => v! < spec.min || v! > spec.max)) {
      return tr(t, 'schedules.cronErrors.outOfRange', '{{field}} must be {{min}}–{{max}} (got "{{part}}")', {
        field: fieldLabel,
        min: spec.min,
        max: spec.max,
        part,
      });
    }
    if (values.length === 2 && values[0]! > values[1]!) {
      return tr(t, 'schedules.cronErrors.backwardsRange', '{{field}} range "{{part}}" runs backwards', { field: fieldLabel, part });
    }
  }
  return null;
}

/**
 * Validate a cron the user typed and normalize it to the stored 6-field form.
 * Accepts 5 fields (minute hour day month weekday), 6 fields (seconds first),
 * or a croner nickname (`@daily`).
 */
export function normalizeCron(input: string, t?: ScheduleTranslateFn): CronResult {
  const text = input.trim().replace(/\s+/g, ' ');
  if (!text) return { ok: false, error: tr(t, 'schedules.cronErrors.empty', 'Enter a schedule') };
  if (text.startsWith('@')) {
    const nick = text.toLowerCase();
    return NICKNAMES.has(nick)
      ? { ok: true, cron: nick }
      : { ok: false, error: tr(t, 'schedules.cronErrors.unknownNickname', 'Unknown schedule "{{text}}"', { text }) };
  }
  const parts = text.split(' ');
  if (parts.length !== 5 && parts.length !== 6) {
    const hint = tr(t, 'schedules.cronHint', CRON_FORMAT_HINT);
    return {
      ok: false,
      error: tr(t, 'schedules.cronErrors.badFieldCount', 'Use {{hint}} (got {{count}})', { hint, count: parts.length }),
    };
  }
  const six = parts.length === 5 ? ['0', ...parts] : parts;
  for (let i = 0; i < 6; i++) {
    const error = checkField(six[i], FIELDS[i], t);
    if (error) return { ok: false, error };
  }
  return { ok: true, cron: six.join(' ') };
}

/**
 * The 5-field form of a stored cron, for the input field: `0 0 9 * * *` →
 * `0 9 * * *`. A 6-field cron with a non-zero seconds field, a nickname, or
 * anything else comes back unchanged.
 */
export function toFiveFieldCron(cron: string): string {
  const parts = cron.trim().split(/\s+/);
  return parts.length === 6 && parts[0] === '0' ? parts.slice(1).join(' ') : cron.trim();
}

/**
 * The device's IANA time zone, else `UTC`. `resolve` exists for tests; the
 * default reads `Intl` (Hermes ships it on iOS and Android).
 */
export function deviceTimezone(
  resolve: () => string | undefined = () => Intl.DateTimeFormat().resolvedOptions().timeZone,
): string {
  try {
    const tz = resolve();
    return typeof tz === 'string' && tz.trim() ? tz.trim() : 'UTC';
  } catch {
    return 'UTC';
  }
}

/** The picker's zones: the device zone first when the fixed list lacks it. */
export function timezoneOptions(device: string, list: readonly string[] = TIMEZONES): string[] {
  return list.includes(device) ? [...list] : [device, ...list];
}
