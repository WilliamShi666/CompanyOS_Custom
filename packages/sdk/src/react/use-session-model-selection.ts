'use client';

import { useCallback, useEffect, useRef } from 'react';
import {
  useRuntimeLocal,
  type RuntimeLocal,
  type UseRuntimeLocalOptions,
} from './use-runtime-local';
import {
  useModelDefaults,
  type UseModelDefaults,
} from './use-model-defaults';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { platformConfig } from '../core/http/config';
import { ApiError } from '../core/http/api/errors';
import { setWorkspaceSessionModel } from '../core/rest/projects-client/sessions';
import { modelKeyToWire, type ModelKey } from './use-model-store';
import { qk } from './query-keys';
import { useKortixRouteWorkspaceId } from './route-project';

export interface SessionModelSelection extends RuntimeLocal {
  model: RuntimeLocal['model'] & {
    defaults: UseModelDefaults;
  };
}

/**
 * Project-aware model and agent selection.
 *
 * The SDK owns the server default and free-tier resolution. Hosts supply only
 * the runtime capabilities and optional explicit overrides. `sessionId` keys the
 * local selection (a thread passes its runtime id); `projectSessionId` is the
 * durable session an intentional pick is saved to. Without it a pick stays local.
 */
export function useSessionModelSelection(
  options: UseRuntimeLocalOptions & { projectSessionId?: string; onModelChanged?: (pickedAtMs: number) => void },
): SessionModelSelection {
  const projectId = useKortixRouteWorkspaceId();
  const defaults = useModelDefaults(projectId);
  const queryClient = useQueryClient();
  // A deleted session refuses every model change until it is restored. After the
  // first refusal a pick repeats its restore hint instead of a failing request.
  // Leaving the thread forgets it, so a restored session takes picks again.
  const deleted = useRef<{ sessionId: string; message: string } | null>(null);
  useEffect(() => { deleted.current = null; }, [options.projectSessionId]);
  const base = useRuntimeLocal({
    ...options,
    freeTier: options.freeTier ?? defaults.freeTier,
    resolveServerDefault:
      options.resolveServerDefault ?? defaults.resolveDefaultFor,
  });

  const persist = useMutation({
    scope: { id: `session-model:${projectId}:${options.projectSessionId}` },
    // The pick carries its own session and setter: a save that finishes after the
    // thread navigated applies to the session it was picked in, never the new one.
    mutationFn: async (pick: { projectId: string; projectSessionId: string; model: ModelKey; apply: RuntimeLocal['model']['set']; onChanged?: (pickedAtMs: number) => void; pickedAtMs: number }) => {
      const result = await setWorkspaceSessionModel(pick.projectId, pick.projectSessionId, modelKeyToWire(pick.model));
      if (result.push_failed) throw new Error(result.detail ?? 'The running session did not accept the model');
    },
    onSuccess: (_result, pick) => {
      pick.apply(pick.model, { recent: true });
      pick.onChanged?.(pick.pickedAtMs);
      void queryClient.invalidateQueries({ queryKey: qk.project.sessionsScope(pick.projectId) });
    },
    onError: (error, pick) => {
      if (error instanceof ApiError && error.code === 'SESSION_DELETED') deleted.current = { sessionId: pick.projectSessionId, message: error.message };
      platformConfig().onToast?.('error', error.message);
    },
  });

  const persistMutate = persist.mutate;
  // Refs keep `model.set` stable across renders while still capturing the
  // current session's `apply` and `onChanged` at the moment a pick is made.
  const baseSetRef = useRef(base.model.set);
  baseSetRef.current = base.model.set;
  const onChangedRef = useRef(options.onModelChanged);
  onChangedRef.current = options.onModelChanged;
  const setModel = useCallback<RuntimeLocal['model']['set']>(
    (model, pickOptions) => {
      if (model && projectId && options.projectSessionId && pickOptions?.recent && !pickOptions.autoSeed) {
        const refusal = deleted.current?.sessionId === options.projectSessionId ? deleted.current.message : null;
        if (refusal) platformConfig().onToast?.('error', refusal);
        else persistMutate({ projectId, projectSessionId: options.projectSessionId, model, apply: baseSetRef.current, onChanged: onChangedRef.current, pickedAtMs: Date.now() });
      } else {
        baseSetRef.current(model, pickOptions);
      }
    },
    [projectId, options.projectSessionId, persistMutate],
  );

  return {
    ...base,
    model: {
      ...base.model,
      set: setModel,
      defaults,
    },
  };
}
