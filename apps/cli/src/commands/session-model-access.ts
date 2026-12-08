import type { ProjectDetail } from '@kortix/sdk';
import { ApiError, type ApiClient } from '../api/client.ts';

/** The server's picker catalog includes only models connected for this caller.
 * Enablement is display-only: a hidden model can still run.
 * `agent`: the agent the session runs (the one asked for, or the session's);
 * omitted, the workspace's `default_agent`. A program agent (`run`) never
 * calls a model, so an empty catalog does not stop it: the API decides
 * (it refuses one only with `program_agents` off). */
export async function requireConnectedModel(client: ApiClient, projectId: string, agent?: string | null): Promise<void> {
  let catalog: { models: Record<string, unknown> };
  try {
    catalog = await client.get(`/workspaces/${projectId}/model-picker`);
  } catch (error) {
    // Native-provider projects and older self-hosted APIs have no gateway picker.
    if (error instanceof ApiError && error.status === 404) return;
    throw error;
  }
  if (Object.keys(catalog.models).length > 0) return;
  if (await runsProgram(client, projectId, agent)) return;
  throw new Error('No model connected — connect one to start chatting. Run `kortix models ls` to check model access.');
}

/** True when the agent declares `run` in kortix.yaml. An unreadable config counts as a model agent. */
async function runsProgram(client: ApiClient, projectId: string, agent?: string | null): Promise<boolean> {
  try {
    const { config } = await client.get<ProjectDetail>(`/workspaces/${projectId}/detail`);
    const name = agent?.trim() || config?.default_agent;
    return Boolean(name && config?.agents.find((candidate) => candidate.name === name)?.run);
  } catch {
    return false;
  }
}
