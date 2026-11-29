'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
  type SessionSearchQuery,
  searchWorkspaceSessions,
} from '../core/rest/projects-client/sessions';
import { contract } from './query-contracts';
import { qk } from './query-keys';

type Id = string | null | undefined;

/**
 * Full-text search across accessible sessions in a workspace (`searchWorkspaceSessions`).
 * Enabled while `query` has 1..256 characters after trimming; keeps previous
 * results visible while the next query loads.
 */
export function useSessionSearch(
  projectId: Id,
  input: SessionSearchQuery,
  options?: { enabled?: boolean },
) {
  const trimmed = input.query.trim();
  const query: SessionSearchQuery = { ...input, query: trimmed };
  return useQuery({
    queryKey: qk.project.sessionSearch(projectId ?? '', query),
    queryFn: () => searchWorkspaceSessions(projectId as string, query),
    enabled:
      Boolean(projectId) &&
      (options?.enabled ?? true) &&
      trimmed.length >= 1 &&
      trimmed.length <= 256,
    placeholderData: keepPreviousData,
    ...contract('inventory'),
  });
}
