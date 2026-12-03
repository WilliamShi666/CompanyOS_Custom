/**
 * Moka HR / Recruiting (Moka 招聘 / HR) MCP tool suite (6 tools).
 *
 * Calls `https://api.mokahr.com/api-platform/v1` using HTTP Basic Auth
 * (`API Key`). Creating an offer approval is marked `DESTRUCTIVE`.
 */

import {
  type CnTool,
  type CnToolContext,
  DESTRUCTIVE,
  i,
  LIST_OUTPUT_SCHEMA,
  n,
  optInt,
  optNum,
  optStr,
  READ,
  reqStr,
  s,
  schema,
  strList,
  strs,
  WRITE,
} from './tool';
import {
  enterpriseJsonCall,
  normalizeItems,
  resolveBasicAuthHeader,
  safeSegment,
} from './enterprise-helpers';

const MOKA_BASE_URL = 'https://api.mokahr.com/api-platform/v1';
const MOKA_ALLOWED_HOSTS = ['api.mokahr.com'] as const;

async function mokaCall<T = Record<string, unknown>>(
  ctx: CnToolContext,
  opts: {
    method?: 'GET' | 'POST' | 'PUT';
    path: string;
    query?: Record<string, string | number | undefined>;
    body?: unknown;
  },
): Promise<T> {
  const { headerValue, redact } = resolveBasicAuthHeader(ctx);
  return enterpriseJsonCall<T>({
    service: 'Moka HR',
    ctx,
    baseUrl: MOKA_BASE_URL,
    allowedHosts: MOKA_ALLOWED_HOSTS,
    path: opts.path,
    method: opts.method,
    query: opts.query,
    body: opts.body,
    headers: { Authorization: headerValue },
    redactTokens: redact,
  });
}

export const MOKA_TOOLS: readonly CnTool[] = [
  {
    name: 'list_jobs',
    title: 'List Moka jobs',
    description: 'List open or archived recruiting job postings in Moka.',
    annotations: READ,
    inputSchema: schema({
      status: s("Optional job status filter, e.g. 'open', 'closed'."),
      limit: i('Maximum items to return (default 20).'),
      offset: i('Pagination offset.'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const data = await mokaCall<Record<string, unknown>>(ctx, {
        path: '/jobs',
        query: {
          status: optStr(args, 'status'),
          limit: optInt(args, 'limit'),
          offset: optInt(args, 'offset'),
        },
      });
      return { ...data, items: normalizeItems(data.jobs ?? data.data ?? data.items, ['id', 'jobId']) };
    },
  },
  {
    name: 'list_applications',
    title: 'List Moka applications',
    description: 'List candidate applications for jobs and recruiting stages in Moka.',
    annotations: READ,
    inputSchema: schema({
      job_id: s('Optional job ID filter.'),
      stage_id: s('Optional recruiting stage ID filter.'),
      limit: i('Maximum items to return.'),
      offset: i('Pagination offset.'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const data = await mokaCall<Record<string, unknown>>(ctx, {
        path: '/applications',
        query: {
          jobId: optStr(args, 'job_id'),
          stageId: optStr(args, 'stage_id'),
          limit: optInt(args, 'limit'),
          offset: optInt(args, 'offset'),
        },
      });
      return {
        ...data,
        items: normalizeItems(data.applications ?? data.data ?? data.items, ['id', 'applicationId']),
      };
    },
  },
  {
    name: 'get_candidate',
    title: 'Get Moka candidate profile',
    description: 'Retrieve a candidate profile and resume metadata in Moka.',
    annotations: READ,
    inputSchema: schema(
      {
        candidate_id: s('Moka candidate ID.'),
      },
      ['candidate_id'],
    ),
    async run(args, ctx) {
      const candidateId = safeSegment(reqStr(args, 'candidate_id'), 'candidate_id');
      return mokaCall(ctx, { path: `/candidates/${candidateId}` });
    },
  },
  {
    name: 'list_interviews',
    title: 'List Moka interviews',
    description: 'List scheduled candidate interviews in Moka.',
    annotations: READ,
    inputSchema: schema({
      application_id: s('Optional application ID filter.'),
      start_time: s('Optional ISO-8601 start time filter.'),
      end_time: s('Optional ISO-8601 end time filter.'),
      limit: i('Maximum items to return.'),
      offset: i('Pagination offset.'),
    }),
    outputSchema: LIST_OUTPUT_SCHEMA,
    async run(args, ctx) {
      const data = await mokaCall<Record<string, unknown>>(ctx, {
        path: '/interviews',
        query: {
          applicationId: optStr(args, 'application_id'),
          startTime: optStr(args, 'start_time'),
          endTime: optStr(args, 'end_time'),
          limit: optInt(args, 'limit'),
          offset: optInt(args, 'offset'),
        },
      });
      return { ...data, items: normalizeItems(data.interviews ?? data.data ?? data.items, ['id']) };
    },
  },
  {
    name: 'update_application_stage',
    title: 'Update Moka application stage',
    description: 'Move a candidate application to a target recruiting stage in Moka.',
    annotations: WRITE,
    inputSchema: schema(
      {
        application_id: s('Moka application ID.'),
        stage_id: s('Target recruiting stage ID.'),
        comment: s('Optional recruiter note.'),
      },
      ['application_id', 'stage_id'],
    ),
    async run(args, ctx) {
      const applicationId = safeSegment(reqStr(args, 'application_id'), 'application_id');
      const comment = optStr(args, 'comment');
      return mokaCall(ctx, {
        method: 'PUT',
        path: `/applications/${applicationId}/stage`,
        body: {
          stageId: reqStr(args, 'stage_id'),
          ...(comment ? { comment } : {}),
        },
      });
    },
  },
  {
    name: 'create_offer_approval',
    title: 'Create Moka offer approval',
    description: 'Submit an official compensation offer approval request in Moka HR (destructive HR action).',
    annotations: DESTRUCTIVE,
    inputSchema: schema(
      {
        application_id: s('Moka application ID.'),
        salary: n('Monthly or annual compensation amount.'),
        start_date: s('Expected onboarding date (YYYY-MM-DD).'),
        approver_ids: strs('Optional list of approver user IDs.'),
        note: s('Optional offer approval note.'),
      },
      ['application_id', 'salary', 'start_date'],
    ),
    async run(args, ctx) {
      const applicationId = safeSegment(reqStr(args, 'application_id'), 'application_id');
      const salary = optNum(args, 'salary');
      const approverIds = strList(args, 'approver_ids');
      const note = optStr(args, 'note');
      return mokaCall(ctx, {
        method: 'POST',
        path: `/applications/${applicationId}/offer-approvals`,
        body: {
          salary,
          startDate: reqStr(args, 'start_date'),
          ...(approverIds?.length ? { approverIds } : {}),
          ...(note ? { note } : {}),
        },
      });
    },
  },
];
