import { PROJECT_ACTIONS } from '../../iam/actions';
import {
  repositoryAccessFromSessionMetadata,
} from './session-sandbox-metadata';
import { sessionRepositoryAccessNow } from './session-repository-access';

const REPOSITORY_ACTIONS = new Set<string>([
  PROJECT_ACTIONS.PROJECT_FILE_READ,
  PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  PROJECT_ACTIONS.PROJECT_GITOPS_READ,
  PROJECT_ACTIONS.PROJECT_GITOPS_PUSH,
  PROJECT_ACTIONS.PROJECT_GITOPS_MERGE,
]);

export function isRepositoryProjectAction(action: string): boolean {
  return REPOSITORY_ACTIONS.has(action);
}

export function workspaceMetadataAllowsRepositoryAccess(metadata: unknown): boolean {
  return repositoryAccessFromSessionMetadata(metadata);
}

/**
 * May this session use the repository? A stored `false` is decided again from
 * the current kortix.yaml before it refuses (session-repository-access.ts).
 */
export async function sessionWorkspaceAllowsRepositoryAccess(input: {
  sessionId: string;
  accountId: string;
  projectId: string;
}): Promise<boolean> {
  return sessionRepositoryAccessNow(input);
}

/**
 * What a session that is refused repository access reads: why, and how a
 * running session gets it. Git prints it on a refused push; the API and the
 * CLI carry it with the code `session_repository_access_denied`.
 */
export const SESSION_REPOSITORY_ACCESS_DENIED_MESSAGE = 'session workspace does not allow repository access';
export const SESSION_REPOSITORY_ACCESS_DENIED_HINT =
  "the session's agent has no project.gitops.read in kortix_permissions, or the person who started the session " +
  'cannot read the workspace files. Merge the grant to the default branch: the session uses it from its next ' +
  'push or `kortix cr`, with no new session.';
