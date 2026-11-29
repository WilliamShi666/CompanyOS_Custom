/**
 * Cross-harness session search and message window contracts (`POST /v1/workspaces/:workspaceId/sessions/search`,
 * `GET /v1/workspaces/:workspaceId/sessions/:sessionId/messages/:messageId`).
 */
import { z } from 'zod';
import { HarnessIdSchema } from './harness-registry';
import { SessionLogMessageSchema } from './session-log/schema';

export const SESSION_SEARCH_ROLES = ['user', 'assistant', 'system'] as const;
export const SessionSearchRoleSchema = z.enum(SESSION_SEARCH_ROLES);
export type SessionSearchRole = z.infer<typeof SessionSearchRoleSchema>;

export const SessionSearchQuerySchema = z
  .object({
    query: z.string().trim().min(1).max(256),
    harnesses: z.array(HarnessIdSchema).optional(),
    session_ids: z.array(z.string().min(1)).optional(),
    exclude_session_id: z.string().min(1).optional(),
    file_paths: z.array(z.string().min(1)).optional(),
    roles: z.array(SessionSearchRoleSchema).optional(),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    limit: z.number().int().min(1).max(50).default(10),
    cursor: z.string().min(1).optional(),
  })
  .strict();
export type SessionSearchQuery = z.input<typeof SessionSearchQuerySchema>;
export type SessionSearchQueryParsed = z.infer<typeof SessionSearchQuerySchema>;

export const SessionSearchHitSchema = z.object({
  session_id: z.string(),
  message_id: z.string(),
  thread_id: z.string(),
  seq: z.number().int(),
  harness: HarnessIdSchema,
  role: SessionSearchRoleSchema,
  session_title: z.string().nullable(),
  created_at: z.string(),
  snippet: z.string(),
  file_paths: z.array(z.string()),
  tool_names: z.array(z.string()),
  score: z.number(),
});
export type SessionSearchHit = z.infer<typeof SessionSearchHitSchema>;

export const SessionSearchResponseSchema = z.object({
  hits: z.array(SessionSearchHitSchema),
  next_cursor: z.string().nullable(),
  total_candidates: z.number().int().nonnegative().optional(),
  retriever: z.string().optional(),
});
export type SessionSearchResponse = z.infer<typeof SessionSearchResponseSchema>;

export const SessionMessageWindowResponseSchema = z.object({
  session_id: z.string(),
  anchor_message_id: z.string(),
  messages: z.array(SessionLogMessageSchema),
  has_before: z.boolean(),
  has_after: z.boolean(),
});
export type SessionMessageWindowResponse = z.infer<typeof SessionMessageWindowResponseSchema>;
