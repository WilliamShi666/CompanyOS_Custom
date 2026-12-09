/**
 * review-detail — the Details group and the links of `ReviewDetailSheet`.
 *
 * Every row is a label and a value, so they align as a settings list (Jay,
 * 2026-09-27: the risk and the agent read as a loose badge line before). A
 * row whose value is unknown or still loading is left out, never shown empty.
 *
 * A change request is adapted by the API (`changeRequestToReviewItem`): its
 * `agent` is empty and its `risk` is a fixed "medium" placeholder, so neither
 * row shows for it. It gets its number, branch, size (from the diff) and merge
 * state (from the merge preview) instead.
 *
 * Pure data: unit-tested under `bun test`.
 */
import type { ReviewItem } from '@kortix/sdk';

import { KORTIX_WEB_URL, sessionWebUrl } from '@/lib/kortix-web';

import { formatReviewAge, type ReviewTranslateFn } from './review-meta';

export interface ReviewDetailRow {
  label: string;
  value: string;
  /** Draws the value in the destructive colour (conflicts). */
  warn?: boolean;
}

export interface ReviewDetailExtras {
  now?: number;
  /** The change request's diff stats, once loaded. */
  diff?: { additions: number; deletions: number; files_changed: number };
  /** The change request's merge preview, once loaded. */
  preview?: { can_merge: boolean; conflicts: string[]; is_up_to_date: boolean };
  /** Optional translator from react-i18next; pure unit tests omit it and receive English. */
  t?: ReviewTranslateFn;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A branch name for display: a UUID branch shows its first 8 characters. */
export const shortRef = (ref: string) => (UUID_RE.test(ref) ? ref.slice(0, 8) : ref);

const RISK_VALUE: Record<string, string | undefined> = { high: 'High', medium: 'Medium', low: 'Low' };
const RISK_KEY: Record<string, string | undefined> = {
  high: 'review.detail.riskHigh',
  medium: 'review.detail.riskMedium',
  low: 'review.detail.riskLow',
};

function tr(t: ReviewTranslateFn | undefined, key: string, defaultValue: string, vars?: Record<string, unknown>): string {
  if (!t) {
    if (!vars) return defaultValue;
    return defaultValue.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k] ?? ''));
  }
  return vars ? t(key, { defaultValue, ...vars }) : t(key, defaultValue);
}

function pluralFiles(count: number, t?: ReviewTranslateFn): string {
  return tr(
    t,
    'review.detail.fileCount',
    count === 1 ? '{{count}} file' : '{{count}} files',
    { count },
  );
}

export function reviewDetailRows(item: ReviewItem, extras: ReviewDetailExtras = {}): ReviewDetailRow[] {
  const { t } = extras;
  const rows: ReviewDetailRow[] = [];
  if (item.kind === 'change') {
    const { number, advanced } = item.detail;
    if (number != null) rows.push({ label: tr(t, 'review.detail.changeRequest', 'Change request'), value: `#${number}` });
    if (advanced?.headRef && advanced.baseRef) {
      rows.push({
        label: tr(t, 'review.detail.branch', 'Branch'),
        value: `${shortRef(advanced.headRef)} → ${shortRef(advanced.baseRef)}`,
      });
    }
    if (extras.diff) {
      const { additions, deletions, files_changed } = extras.diff;
      rows.push({
        label: tr(t, 'review.detail.changes', 'Changes'),
        value: `+${additions} −${deletions} · ${pluralFiles(files_changed, t)}`,
      });
    }
    const mergeLabel = tr(t, 'review.detail.merge', 'Merge');
    if (item.status === 'approved' || item.status === 'done') {
      rows.push({ label: mergeLabel, value: tr(t, 'review.detail.merged', 'Merged') });
    } else if (item.status === 'rejected' || item.status === 'dismissed') {
      rows.push({ label: mergeLabel, value: tr(t, 'review.detail.closed', 'Closed') });
    } else if (extras.preview) {
      const { conflicts, is_up_to_date, can_merge } = extras.preview;
      if (conflicts.length > 0) {
        rows.push({
          label: mergeLabel,
          value: tr(
            t,
            'review.detail.conflictsInFiles',
            conflicts.length === 1 ? 'Conflicts in {{count}} file' : 'Conflicts in {{count}} files',
            { count: conflicts.length },
          ),
          warn: true,
        });
      } else if (is_up_to_date) {
        rows.push({
          label: mergeLabel,
          value: tr(t, 'review.detail.alreadyIn', 'Already in {{ref}}', {
            ref: shortRef(advanced?.baseRef || 'base'),
          }),
        });
      } else {
        rows.push({
          label: mergeLabel,
          value: can_merge
            ? tr(t, 'review.detail.readyToMerge', 'Ready to merge')
            : tr(t, 'review.detail.cannotMerge', 'Cannot merge'),
          warn: !can_merge,
        });
      }
    }
  } else {
    if (item.agent) rows.push({ label: tr(t, 'common.agent', 'Agent'), value: item.agent });
    const riskFallback = RISK_VALUE[item.risk];
    const riskKey = RISK_KEY[item.risk];
    if (riskFallback && riskKey) {
      rows.push({
        label: tr(t, 'review.detail.risk', 'Risk'),
        value: tr(t, riskKey, riskFallback),
        warn: item.risk === 'high',
      });
    }
  }
  const age = formatReviewAge(item.createdAt, extras.now, t);
  if (age) {
    rows.push({
      label: tr(t, 'review.detail.opened', 'Opened'),
      value: tr(t, 'common.time.ago', '{{time}} ago', { time: age }),
    });
  }
  return rows;
}

/**
 * The change request on kortix.com: its session with `?cr=` (web opens the
 * change request dialog from it), else the project's Review page.
 */
export function changeRequestWebUrl(projectId: string, item: ReviewItem): string {
  const crId = item.kind === 'change' ? item.detail.crId : undefined;
  if (item.sessionId && crId) {
    return `${sessionWebUrl(projectId, item.sessionId)}?cr=${crId}`;
  }
  return `${KORTIX_WEB_URL}/workspaces/${projectId}/review`;
}

/** A file row's name and folder. */
export function splitFilePath(path: string): { name: string; dir: string } {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? { name: path, dir: '' } : { name: path.slice(slash + 1), dir: path.slice(0, slash) };
}
