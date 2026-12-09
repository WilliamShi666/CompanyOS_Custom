/**
 * Trigger formatting helpers shared by the Schedules and Webhooks pages.
 * Pure functions — no React. Mirrors the web triggers-view describe/slugify.
 */

export interface CronPreset {
  cron: string;
  label: string;
}

export const CRON_PRESETS: CronPreset[] = [
  { cron: '0 */5 * * * *', label: 'Every 5 minutes' },
  { cron: '0 */15 * * * *', label: 'Every 15 minutes' },
  { cron: '0 0 * * * *', label: 'Hourly' },
  { cron: '0 0 9 * * *', label: 'Daily at 9:00' },
  { cron: '0 0 9 * * 1-5', label: 'Weekdays at 9:00' },
  { cron: '0 0 9 * * 1', label: 'Mondays at 9:00' },
];

export const DEFAULT_CRON = '0 0 9 * * *';

export const TIMEZONES = [
  'UTC',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'Europe/London',
  'Europe/Berlin',
  'Europe/Paris',
  'Asia/Tokyo',
  'Asia/Shanghai',
  'Asia/Kolkata',
  'Australia/Sydney',
];

/** kortix.yaml-style slug: lowercase, [a-z0-9_-], trimmed, ≤128, fallback. */
export function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 128);
  return s || 'trigger';
}

export type ScheduleTranslateFn = (key: string, options?: any) => string;

function tr(t: ScheduleTranslateFn | undefined, key: string, defaultValue: string, vars?: Record<string, unknown>): string {
  if (!t) {
    if (!vars) return defaultValue;
    return defaultValue.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k] ?? ''));
  }
  return vars ? t(key, { defaultValue, ...vars }) : t(key, defaultValue);
}

const CRON_PRESET_KEY: Record<string, string> = {
  '0 */5 * * * *': 'schedules.presets.every5m',
  '0 */15 * * * *': 'schedules.presets.every15m',
  '0 0 * * * *': 'schedules.presets.hourly',
  '0 0 9 * * *': 'schedules.presets.daily9',
  '0 0 9 * * 1-5': 'schedules.presets.weekdays9',
  '0 0 9 * * 1': 'schedules.presets.mondays9',
};

const CRON_AT_KEY: Record<string, string> = {
  '0 0 9 * * *': 'schedules.presets.dailyAt',
  '0 0 9 * * 1-5': 'schedules.presets.weekdaysAt',
  '0 0 9 * * 1': 'schedules.presets.mondaysAt',
};

export function cronPresetLabel(cron: string, fallback: string, t?: ScheduleTranslateFn): string {
  const key = CRON_PRESET_KEY[cron];
  return key ? tr(t, key, fallback) : fallback;
}

export function describeCron(cron: string | null, t?: ScheduleTranslateFn): string {
  if (!cron) return tr(t, 'schedules.customSchedule', 'Custom schedule');
  const preset = CRON_PRESETS.find((p) => p.cron === cron);
  if (preset) return cronPresetLabel(preset.cron, preset.label, t);
  // A daily or weekly preset at another time of day: "Daily at 14:30".
  const time = cronTimeOfDay(cron);
  const sameDays = time ? CRON_PRESETS.find((p) => cronTimeOfDay(p.cron) && sameCronDays(p.cron, cron)) : undefined;
  if (sameDays && time) {
    const formatted = formatTimeOfDay(time);
    const key = CRON_AT_KEY[sameDays.cron];
    const fallback = `${sameDays.label.replace(/ at \d{1,2}:\d{2}$/, '')} at ${formatted}`;
    return key ? tr(t, key, fallback, { time: formatted }) : fallback;
  }
  return cron;
}

export interface TimeOfDay {
  hour: number;
  minute: number;
}

/** `0 M H * * <days>` (6-field) with a fixed minute and hour: its time of day, else null. */
export function cronTimeOfDay(cron: string): TimeOfDay | null {
  const f = cron.trim().split(/\s+/);
  if (f.length !== 6 || f[0] !== '0' || f[3] !== '*' || f[4] !== '*') return null;
  if (!/^\d{1,2}$/.test(f[1]) || !/^\d{1,2}$/.test(f[2])) return null;
  const minute = Number(f[1]);
  const hour = Number(f[2]);
  return minute <= 59 && hour <= 23 ? { hour, minute } : null;
}

/** The same 6-field cron at another time of day. A cron without one comes back as it was. */
export function withCronTimeOfDay(cron: string, time: TimeOfDay): string {
  if (!cronTimeOfDay(cron)) return cron;
  const f = cron.trim().split(/\s+/);
  return ['0', String(time.minute), String(time.hour), f[3], f[4], f[5]].join(' ');
}

/** Two time-of-day crons that run on the same days. */
export function sameCronDays(a: string, b: string): boolean {
  if (!cronTimeOfDay(a) || !cronTimeOfDay(b)) return false;
  return a.trim().split(/\s+/)[5] === b.trim().split(/\s+/)[5];
}

/** `9:00`, `14:30`: the presets' 24-hour form. */
export function formatTimeOfDay({ hour, minute }: TimeOfDay): string {
  return `${hour}:${String(minute).padStart(2, '0')}`;
}

export function describeRunAt(runAt: string | null, t?: ScheduleTranslateFn): string {
  if (!runAt) return tr(t, 'schedules.oneOff', 'One-off');
  const d = new Date(runAt);
  if (Number.isNaN(d.getTime())) return tr(t, 'schedules.oneOff', 'One-off');
  const date = d.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  return tr(t, 'schedules.onceAt', 'Once · {{date}}', { date });
}

function humanize(ms: number, t?: ScheduleTranslateFn): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return tr(t, 'common.units.seconds', '{{count}}s', { count: Math.max(1, s) });
  const m = Math.round(s / 60);
  if (m < 60) return tr(t, 'common.units.minutes', '{{count}}m', { count: m });
  const h = Math.round(m / 60);
  if (h < 24) return tr(t, 'common.units.hours', '{{count}}h', { count: h });
  const d = Math.round(h / 24);
  return tr(t, 'common.units.days', '{{count}}d', { count: d });
}

/** "2h ago" / "in 3h" / "Never". */
export function relativeTime(iso: string | null, t?: ScheduleTranslateFn): string {
  if (!iso) return tr(t, 'common.never', 'Never');
  const tMs = new Date(iso).getTime();
  if (Number.isNaN(tMs)) return tr(t, 'common.never', 'Never');
  const diff = Date.now() - tMs;
  if (diff < 0) return tr(t, 'common.time.in', 'in {{time}}', { time: humanize(-diff, t) });
  if (diff < 60_000) return tr(t, 'common.justNow', 'just now');
  return tr(t, 'common.time.ago', '{{time}} ago', { time: humanize(diff, t) });
}

export interface RunAtPreset {
  label: string;
  /** ms offset from now. */
  offset: number;
}

export const RUN_AT_PRESETS: RunAtPreset[] = [
  { label: 'In 1 hour', offset: 60 * 60 * 1000 },
  { label: 'In 3 hours', offset: 3 * 60 * 60 * 1000 },
  { label: 'In 12 hours', offset: 12 * 60 * 60 * 1000 },
  { label: 'In 24 hours', offset: 24 * 60 * 60 * 1000 },
];

const RUN_AT_PRESET_KEY: Record<number, string> = {
  [60 * 60 * 1000]: 'schedules.presets.in1h',
  [3 * 60 * 60 * 1000]: 'schedules.presets.in3h',
  [12 * 60 * 60 * 1000]: 'schedules.presets.in12h',
  [24 * 60 * 60 * 1000]: 'schedules.presets.in24h',
};

export function runAtPresetLabel(offset: number, fallback: string, t?: ScheduleTranslateFn): string {
  const key = RUN_AT_PRESET_KEY[offset];
  return key ? tr(t, key, fallback) : fallback;
}

/** The one-off picker's first value: an hour from now, rounded up to 5 minutes. */
export function defaultRunAt(now: number): Date {
  const step = 5 * 60 * 1000;
  return new Date(Math.ceil((now + 60 * 60 * 1000) / step) * step);
}

/** A one-off time the server can still fire: at least a minute ahead of `now`. */
export function isFutureRunAt(runAt: string | null, now: number): boolean {
  if (!runAt) return false;
  const t = new Date(runAt).getTime();
  return !Number.isNaN(t) && t - now >= 60 * 1000;
}
