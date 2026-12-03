'use client';
import { invalidateConnections } from '../../../internal/hooks/connectors/invalidate-connections';

import {
  checkMcpServerSignIn,
  createConnector,
  getDiscoverConnector,
  listWorkspaceSecrets,
  reconcileMemberConnection,
  setConnectorCredential,
  setConnectorSecretBinding,
  syncConnectors,
  updateConnectionCredential,
  upsertWorkspaceSecret,
  type AdminConnector,
  type CnSetupMetadata,
  type DiscoverConnector,
} from '@kortix/sdk';
import { formatConnectorDisplayName } from '@kortix/shared/connector-sections';
import { plazaSharedSecretName } from '@kortix/shared/workspace-settings';
import { qk } from '@kortix/sdk/react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useUiRouter } from '../../../providers/ui-provider';
import { useCallback, useRef, useState } from 'react';

import { errorToast, successToast, warningToast } from '../../../primitives/toast';
import { connectToolkitApp, type CatalogEntry } from '../catalog/catalog-entry';
import {
  appHref,
  appRefFromEntry,
  connectorHref,
  type AppRef,
} from '../connector-routes';
import { useLocale, useTranslations } from '../../../i18n';
import { connectorSyncErrorForSlug } from '../../sections/connector-connection-form';

import type { SourceTrust } from '../cn/source-trust-badge';
import {
  discoverInstallTarget,
  easyConnectInstallTarget,
  runInstall,
  type InstallDeps,
  type InstallTarget,
} from './install';
import type { InstallDialogSubmission, InstallWay } from './install-dialog';
import type { McpServerApp } from './mcp-first';
import { pickSurface } from './pick-surface';

export interface PlazaInstallState {
  sharedConfigured: boolean;
  canManageShared: boolean;
  hasPersonalKey?: boolean;
}

/** An Install waiting for the user to name the profile (`InstallDialog`). */
export interface InstallRequest {
  target: InstallTarget;
  way: InstallWay;
  connectors: readonly AdminConnector[];
  app: AppRef | null;
  addAccount?: boolean;
  asNewProfile?: boolean;
  sourceTrust?: SourceTrust;
  plazaGroup?: string | null;
  cnSetup?: CnSetupMetadata | null;
  plazaState?: PlazaInstallState;
}

const sdkInstallDeps: InstallDeps = { createConnector };

async function fetchPlazaInstallState(
  queryClient: QueryClient,
  projectId: string,
  plazaGroup: string | null | undefined,
): Promise<PlazaInstallState | undefined> {
  const secretName = plazaSharedSecretName(plazaGroup);
  if (!secretName) return undefined;
  const secrets = await queryClient
    .fetchQuery({
      queryKey: ['workspace-secrets', projectId],
      queryFn: () => listWorkspaceSecrets(projectId),
      staleTime: 30_000,
    })
    .catch(() => null);
  const row = secrets?.items.find((item) => item.identifier === secretName);
  return {
    sharedConfigured: Boolean(row?.configured),
    canManageShared: Boolean(secrets?.can_manage),
  };
}

export interface PostInstallCredentialDeps {
  setConnectorCredential: typeof setConnectorCredential;
  upsertWorkspaceSecret: (
    projectId: string,
    input: Parameters<typeof upsertWorkspaceSecret>[1],
  ) => Promise<unknown>;
  setConnectorSecretBinding: typeof setConnectorSecretBinding;
  reconcileMemberConnection: typeof reconcileMemberConnection;
  updateConnectionCredential: typeof updateConnectionCredential;
  syncConnectors: typeof syncConnectors;
}

const sdkPostInstallDeps: PostInstallCredentialDeps = {
  setConnectorCredential,
  upsertWorkspaceSecret,
  setConnectorSecretBinding,
  reconcileMemberConnection,
  updateConnectionCredential,
  syncConnectors,
};

export interface PostInstallCredentialResult {
  configured: boolean;
  savedWorkspaceSecret: boolean;
  postSyncError: string | null;
}

async function runPostCredentialSync(
  deps: Pick<PostInstallCredentialDeps, 'syncConnectors'>,
  projectId: string,
  slug: string,
): Promise<string | null> {
  try {
    const sync = await deps.syncConnectors(projectId);
    return connectorSyncErrorForSlug({ sync }, slug);
  } catch (err) {
    return err instanceof Error ? err.message : 'Sync failed';
  }
}

export async function applyPostInstallCredential(
  projectId: string,
  slug: string,
  connectorLabel: string,
  plazaGroup: string | null | undefined,
  submission: InstallDialogSubmission | null,
  deps: PostInstallCredentialDeps = sdkPostInstallDeps,
): Promise<PostInstallCredentialResult> {
  if (!submission) {
    return { configured: false, savedWorkspaceSecret: false, postSyncError: null };
  }
  if (submission.tokenExchange) {
    await deps.setConnectorCredential(projectId, slug, {
      token_exchange: submission.tokenExchange,
    });
    const postSyncError = await runPostCredentialSync(deps, projectId, slug);
    return { configured: true, savedWorkspaceSecret: false, postSyncError };
  }
  if (submission.plaza && plazaGroup) {
    const sharedSecretName = plazaSharedSecretName(plazaGroup);
    if (submission.plaza.mode === 'shared' && sharedSecretName) {
      let savedWorkspaceSecret = false;
      if (submission.plaza.sharedKeyValue?.trim()) {
        await deps.upsertWorkspaceSecret(projectId, {
          name: sharedSecretName,
          identifier: sharedSecretName,
          consumer: 'connector',
          strategy: 'broker',
          value: submission.plaza.sharedKeyValue.trim(),
        });
        savedWorkspaceSecret = true;
      }
      await deps.setConnectorSecretBinding(projectId, slug, sharedSecretName);
      const postSyncError = await runPostCredentialSync(deps, projectId, slug);
      return { configured: true, savedWorkspaceSecret, postSyncError };
    }
    if (submission.plaza.mode === 'byo' && submission.plaza.byoKeyValue?.trim()) {
      const connection = await deps.reconcileMemberConnection(projectId, {
        connector_alias: slug,
        label: connectorLabel.trim() || slug,
      });
      await deps.updateConnectionCredential(projectId, connection.connection_id, {
        value: submission.plaza.byoKeyValue.trim(),
      });
      const postSyncError = await runPostCredentialSync(deps, projectId, slug);
      return { configured: true, savedWorkspaceSecret: false, postSyncError };
    }
  }
  if (submission.apiKey?.trim()) {
    await deps.setConnectorCredential(projectId, slug, { value: submission.apiKey.trim() });
    const postSyncError = await runPostCredentialSync(deps, projectId, slug);
    return { configured: true, savedWorkspaceSecret: false, postSyncError };
  }
  return { configured: false, savedWorkspaceSecret: false, postSyncError: null };
}

export interface InstallAndConfigureDeps extends InstallDeps, PostInstallCredentialDeps {}

async function invalidateWorkspaceSecrets(
  queryClient: QueryClient,
  projectId: string,
): Promise<void> {
  await Promise.all([
    queryClient
      .invalidateQueries({ queryKey: ['workspace-secrets', projectId] })
      .catch(() => undefined),
    queryClient
      .invalidateQueries({ queryKey: qk.project.secrets(projectId) })
      .catch(() => undefined),
  ]);
}

export async function runInstallWithSubmission(
  deps: InstallAndConfigureDeps,
  queryClient: QueryClient,
  input: {
    projectId: string;
    target: InstallTarget;
    connectors: readonly Pick<AdminConnector, 'slug' | 'provider' | 'name'>[];
    name?: string;
    asNewProfile?: boolean;
    plazaGroup?: string | null;
    submission?: InstallDialogSubmission | null;
  },
) {
  const finalName = input.name?.trim() || input.target.appName;
  const result = await runInstall(deps, {
    projectId: input.projectId,
    target: input.target,
    connectors: input.connectors,
    name: input.name,
    asNewProfile: input.asNewProfile,
    headers: input.submission?.headers,
    instanceUrl: input.submission?.instanceUrl,
    transport: input.submission?.transport,
  });
  let credentialResult: PostInstallCredentialResult = {
    configured: false,
    savedWorkspaceSecret: false,
    postSyncError: null,
  };
  const attemptedSharedSecretSave = Boolean(
    input.submission?.plaza?.mode === 'shared' &&
      input.plazaGroup &&
      plazaSharedSecretName(input.plazaGroup) &&
      input.submission.plaza.sharedKeyValue?.trim(),
  );
  try {
    if (input.submission) {
      credentialResult = await applyPostInstallCredential(
        input.projectId,
        result.slug,
        finalName,
        input.plazaGroup,
        input.submission,
        deps,
      );
    }
  } finally {
    await invalidateConnections(queryClient, input.projectId);
    if (credentialResult.savedWorkspaceSecret || attemptedSharedSecretSave) {
      await invalidateWorkspaceSecrets(queryClient, input.projectId);
    }
  }
  return { result, finalName, credentialResult };
}

/**
 * Install one app: add its connector profile to the project, then open the
 * connector page with "Add account" showing. Who may use an account is chosen
 * there, per account; the profile itself is always the project's. When the
 * first sync fails, the page opens on its error and Retry instead.
 *
 * A managed app whose own MCP server signs in with one click goes to
 * `onMcpServer` instead: the MCP dialog connects it in one step.
 */
export function useInstall(
  projectId: string,
  options: { onMcpServer?: (server: McpServerApp) => void } = {},
) {
  const { onMcpServer } = options;
  const locale = useLocale();
  const t = useTranslations('connectorPages');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const router = useUiRouter();
  const queryClient = useQueryClient();
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [request, setRequest] = useState<InstallRequest | null>(null);
  const pendingSubmissionRef = useRef<InstallDialogSubmission | null>(null);

  const install = useCallback(
    (
      target: InstallTarget,
      options: {
        connectors: readonly AdminConnector[];
        app: AppRef | null;
        /** Open "Add account" on the connector page. False for a server with
         *  nothing to sign in to: its project account is the connection. */
        addAccount?: boolean;
        /** The profile's name, as the user chose it. */
        name?: string;
        asNewProfile?: boolean;
        plazaGroup?: string | null;
        submission?: InstallDialogSubmission | null;
      },
    ) => {
      /** Settles when every invalidated query has refetched. Never rejects. */
      const refresh = () => invalidateConnections(queryClient, projectId);
      setPendingKey(options.app?.slug ?? target.appName);
      void runInstallWithSubmission(
        { ...sdkInstallDeps, ...sdkPostInstallDeps },
        queryClient,
        {
          projectId,
          target,
          connectors: options.connectors,
          name: options.name,
          asNewProfile: options.asNewProfile,
          plazaGroup: options.plazaGroup,
          submission: options.submission,
        },
      )
        .then(({ result, finalName, credentialResult }) => {
          const initialFailed = result.status === 'sync_failed';
          const effectiveError = credentialResult.configured
            ? credentialResult.postSyncError
            : initialFailed
              ? result.error
              : null;
          if (effectiveError) {
            warningToast(
              t('installedSyncFailed', {
                name: initialFailed ? result.name : finalName,
                error: effectiveError,
              }),
            );
          } else if (result.status === 'installed' && result.existing) {
            successToast(t('installedAlready', { name: finalName }));
          } else {
            successToast(t('installed', { name: finalName }));
          }
          router.push(
            connectorHref(projectId, result.slug, {
              app: options.app,
              addAccount:
                !effectiveError &&
                !credentialResult.configured &&
                options.addAccount !== false,
            }),
          );
        })
        .catch(async (error: Error) => {
          // A failure can land after the connector or shared secret was created.
          // A retry must see them instead of creating duplicates or stale state.
          errorToast(error.message || tI18nComplete.raw('texta34a2714da91'));
          await Promise.all([
            refresh(),
            invalidateWorkspaceSecrets(queryClient, projectId),
          ]);
        })
        .finally(() => setPendingKey(null));
    },
    [projectId, queryClient, router, t, tI18nComplete],
  );

  /** Ask for the profile's name, then install (`confirm`). */
  const ask = useCallback((next: InstallRequest) => {
    setPendingKey(null);
    pendingSubmissionRef.current = null;
    setRequest(next);
  }, []);

  /** Capture optional CN credentials/plaza mode/headers right before `confirm` fires. */
  const confirmOptions = useCallback((submission: InstallDialogSubmission) => {
    pendingSubmissionRef.current = submission;
  }, []);

  /** The user named the profile in `InstallDialog`: install it. */
  const confirm = useCallback(
    (name: string) => {
      if (!request) return;
      const submission = pendingSubmissionRef.current;
      pendingSubmissionRef.current = null;
      setRequest(null);
      install(request.target, {
        connectors: request.connectors,
        app: request.app,
        addAccount: request.addAccount,
        asNewProfile: request.asNewProfile,
        plazaGroup: request.plazaGroup,
        submission,
        name,
      });
    },
    [install, request],
  );

  /** Install straight from a catalogue card: its recommended way, after the
   *  user names the profile. A one-click MCP server opens the MCP dialog. */
  const installEntry = useCallback(
    (entry: CatalogEntry, connectors: readonly AdminConnector[]) => {
      const app = appRefFromEntry(entry);
      // What Kortix built is set up on its own page, not installed.
      if (entry.connector.kind === 'kortix') {
        router.push(appHref(projectId, app));
        return;
      }
      // A Discover card does not carry its ways to connect; the detail does,
      // best first, with the recommended one marked.
      setPendingKey(app.slug);
      void queryClient
        .fetchQuery({
          queryKey: ['discover-connector-detail', projectId, entry.connector.id],
          queryFn: () => getDiscoverConnector(projectId, entry.connector.id),
          staleTime: 15 * 60_000,
        })
        .then(async (detail) => {
          const recommended = detail.variants.find((variant) => variant.recommended);
          if (recommended?.kind === 'composio' && recommended.composio) {
            ask({
              target: easyConnectInstallTarget(connectToolkitApp(recommended.composio)),
              way: { kind: 'composio', oneClick: true },
              connectors,
              app,
            });
            return;
          }
          const variant = pickSurface(recommended ? [recommended] : detail.variants);
          if (!variant) {
            // Nothing installable from here: the app page shows its surfaces.
            setPendingKey(null);
            router.push(appHref(projectId, app));
            return;
          }
          const mcpUrl = variant.kind === 'mcp' ? variant.template.url : undefined;
          const displayName = formatConnectorDisplayName(detail.item, locale);
          // A Kortix catalogue app or a one-click server is the vendor's MCP
          // server: a one-click sign-in opens the one-step MCP dialog (which
          // names the profile too); anything else asks for the name first.
          // Guided CN ecosystem entries (`cnSetup`) always open the guided setup
          // modal from both the catalog grid and the app detail page.
          const oneClickServer =
            !detail.item.cnSetup &&
            (entry.connector.feeds.includes('kortix') ||
              recommended?.oneClick === true ||
              entry.connector.oneClick === true);
          let addAccount: boolean | undefined;
          if (oneClickServer && mcpUrl && onMcpServer) {
            const check = await checkMcpServerSignIn(projectId, mcpUrl).catch(() => null);
            if (check?.one_click) {
              setPendingKey(null);
              onMcpServer({ name: displayName, url: mcpUrl });
              return;
            }
            addAccount = check?.requires_sign_in !== false;
          }
          const plazaState = await fetchPlazaInstallState(
            queryClient,
            projectId,
            detail.item.plazaGroup,
          );
          const surfaceTrust =
            (recommended?.sourceTrust ?? detail.item.sourceTrust) as SourceTrust | undefined;
          ask({
            target: discoverInstallTarget(displayName, variant),
            way: {
              kind: variant.kind,
              oneClick: recommended?.oneClick === true,
              url: mcpUrl ?? null,
            },
            connectors,
            app,
            sourceTrust: surfaceTrust,
            plazaGroup: detail.item.plazaGroup ?? null,
            cnSetup: detail.item.cnSetup ?? null,
            plazaState,
            ...(addAccount !== undefined ? { addAccount } : {}),
          });
        })
        .catch((error: Error) => {
          setPendingKey(null);
          errorToast(error.message || tI18nComplete.raw('texta34a2714da91'));
        });
    },
    [ask, locale, onMcpServer, projectId, queryClient, router, tI18nComplete],
  );

  return {
    install,
    installEntry,
    ask,
    confirm,
    confirmOptions,
    request,
    setRequest,
    pendingKey,
    setPendingKey,
  };
}
