'use client';

import { getProjectDetail, updateConnectionCredential, type ConnectorDraftInput } from '@kortix/sdk';
import { parseMcpServersJson, type ParsedMcpServer } from '@kortix/shared/connector-sections';
import { contract, qk, useProjectAccountId } from '@kortix/sdk/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useUiRouter } from '../../../providers/ui-provider';
import { useId, useState } from 'react';

import { Button } from '../../../primitives/button';
import { ButtonGroup } from '../../../primitives/button-group';
import { Field, FieldDescription, FieldLabel } from '../../../primitives/field';
import { Input } from '../../../primitives/input';
import Loading from '../../../primitives/loading';
import { Textarea } from '../../../primitives/textarea';
import { cn } from '../../../lib/utils';
import {
  Modal,
  ModalBody,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
} from '../../../primitives/modal';
import { errorToast, successToast, warningToast } from '../../../primitives/toast';
import { connectorHref } from '../connector-routes';
import { AudienceFields } from '../../sections/add-account-fields';
import { isAuthChallenge } from '../../sections/connector-connection-form';
import {
  newAccountGrantees,
  type NewAccountDraft,
} from '../../sections/view/connector-connections';
import { useTranslations } from '../../../i18n';
import { PROJECT_ACTIONS } from '../../../internal/lib/project-actions';
import { useProjectCan } from '../../../internal/lib/use-project-can';

import type { McpServerApp } from '../install/mcp-first';
import { addMcpServer, mcpAppIdentity, mcpServerIdentity, type AddMcpStage } from './add-mcp-server';
import { sdkAddMcpServerDeps } from './add-mcp-server-deps';

type Audience = Pick<NewAccountDraft, 'audience' | 'picked'>;

const NO_PICKS: Audience['picked'] = { memberIds: [], groupIds: [], agentIds: [] };

function toDraftAuth(parsed: ParsedMcpServer['auth']): ConnectorDraftInput['auth'] {
  return {
    type: parsed.type,
    ...(parsed.in ? { in: parsed.in } : {}),
    ...(parsed.name ? { name: parsed.name } : {}),
    ...(parsed.prefix ? { prefix: parsed.prefix } : {}),
  };
}

/**
 * New → MCP server (KRTX-2185): paste the server's URL, choose who can use it
 * ("Only you" preselected), Connect. The connector, its account and the
 * server's sign-in run in one step; the browser goes straight to the
 * provider's consent page. It replaced eight steps through the custom
 * connector form, Sign in and Add account.
 */
const MCP_SERVERS_JSON_PLACEHOLDER =
  '{\n  "mcpServers": {\n    "server": { "url": "https://mcp.example.com/sse" }\n  }\n}';

export function AddMcpServerDialog({
  projectId,
  open,
  onOpenChange,
  takenSlugs,
  onAdded,
  app = null,
  initial = null,
}: {
  projectId: string;
  /** A catalogue app's own MCP server: the URL is filled in and the dialog
   *  is titled for the app. Null for a server the user pastes. */
  app?: McpServerApp | null;
  /** A pasted server prefilled from a link (an agent's `setup_url`): a person confirms it here. */
  initial?: { url: string; name?: string } | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Slugs of the project's connectors: a new server never reuses one. */
  takenSlugs: readonly string[];
  /** The connector list changed. */
  onAdded: () => void;
}) {
  const t = useTranslations('connectorPages');
  const tSharing = useTranslations('accessSharing');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tCnMcp = useTranslations('cnConnectors.addMcp' as never);
  const router = useUiRouter();
  const id = useId();
  const accountId = useProjectAccountId(projectId);
  const canManageConnections =
    useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_CONNECTOR_CONNECTIONS_MANAGE, { accountId })
      .allowed === true;
  const projectQuery = useQuery({
    queryKey: qk.project.detail(projectId),
    queryFn: () => getProjectDetail(projectId),
    ...contract('config'),
  });
  const projectName = projectQuery.data?.project?.name ?? '';
  const everyoneLabel = projectName
    ? tSharing('everyone', { project: projectName })
    : tSharing('visibilityEveryone');

  const [url, setUrl] = useState(app?.url ?? initial?.url ?? '');
  const [transport, setTransport] = useState<'http' | 'sse'>('http');
  const [headers, setHeaders] = useState<Record<string, string>>({});
  const [auth, setAuth] = useState<ConnectorDraftInput['auth'] | undefined>(undefined);
  const [secretValue, setSecretValue] = useState('');
  const [jsonOpen, setJsonOpen] = useState(false);
  const [jsonInput, setJsonInput] = useState('');
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [parsedServers, setParsedServers] = useState<ParsedMcpServer[]>([]);
  const [selectedServerIndex, setSelectedServerIndex] = useState(0);
  const [audience, setAudience] = useState<Audience>({ audience: 'private', picked: NO_PICKS });
  // The phase running while Connect is pending: a slow server can stretch the
  // serial phases to minutes, and the wait must say what it is waiting on
  // (KRTX-4640).
  const [stage, setStage] = useState<AddMcpStage | null>(null);
  // The catalogue app's own server, unchanged: named after the app, and its
  // sign-in is known to be one click (`mcpServerFor`).
  const appServer = app !== null && url.trim() === app.url;
  const identity = !url.trim()
    ? null
    : appServer
      ? mcpAppIdentity(app.name, takenSlugs)
      : mcpServerIdentity(url, takenSlugs);
  const urlInvalid = url.trim() !== '' && identity === null;
  // The profile's name: proposed from the app or the URL until the user edits it.
  const [nameEdit, setNameEdit] = useState<string | null>(initial?.name ?? null);
  const name = (nameEdit ?? identity?.name ?? '').trim();

  const add = useMutation({
    mutationFn: () =>
      addMcpServer(
        projectId,
        {
          url,
          transport,
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
          ...(auth ? { auth } : {}),
          ...(secretValue.trim() ? { secretValue: secretValue.trim() } : {}),
          ...(name ? { appName: name } : {}),
          ...(appServer ? { signIn: true } : {}),
          audience: audience.audience,
          grantees: newAccountGrantees(audience.picked),
          takenSlugs,
          returnUrl: (slug) => `${window.location.origin}${connectorHref(projectId, slug)}`,
        },
        {
          ...sdkAddMcpServerDeps(accountId),
          setConnectionCredential: (pid, connectionId, value) =>
            updateConnectionCredential(pid, connectionId, { value }),
          onStage: setStage,
        },
      ),
    onSuccess: (result) => {
      onAdded();
      if (result.signInUrl) {
        window.location.assign(result.signInUrl);
        return;
      }
      const { name } = result;
      if (result.signInError) {
        errorToast(t('addMcpSignInFailed', { name, reason: result.signInError }));
      } else if (result.syncError) {
        warningToast(t('installedSyncFailed', { name, error: result.syncError }));
      } else {
        successToast(t('addMcpConnected', { name }));
      }
      onOpenChange(false);
      // A server that refused the probe and has no one-click sign-in asks
      // for its credential there.
      const needsCredential = result.syncError !== null && isAuthChallenge(result.syncError);
      router.push(
        connectorHref(
          projectId,
          result.slug,
          needsCredential ? { connect: { connectionId: result.connectionId } } : {},
        ),
      );
    },
    onError: (error: Error) => errorToast(error.message || t('addMcpFailed')),
  });

  const picks =
    audience.picked.memberIds.length +
    audience.picked.groupIds.length +
    (audience.picked.agentIds?.length ?? 0);
  const canSubmit =
    identity !== null &&
    name.length > 0 &&
    !add.isPending &&
    (audience.audience === 'private' ||
      (canManageConnections && (audience.audience === 'project' || (Boolean(accountId) && picks > 0))));

  const applyParsedServer = (server: ParsedMcpServer, index: number) => {
    setSelectedServerIndex(index);
    setUrl(server.url);
    setNameEdit(server.name);
    setTransport(server.transport);
    setHeaders(server.headers);
    setAuth(toDraftAuth(server.auth));
    setSecretValue(server.auth.secretValue ?? '');
  };

  const handleJsonChange = (raw: string) => {
    setJsonInput(raw);
    if (!raw.trim()) {
      setJsonError(null);
      setParsedServers([]);
      setSelectedServerIndex(0);
      return;
    }
    const result = parseMcpServersJson(raw);
    if (!result.ok) {
      setJsonError(result.error);
      setParsedServers([]);
      setSelectedServerIndex(0);
      return;
    }
    setJsonError(null);
    setParsedServers(result.servers);
    if (result.servers[0]) applyParsedServer(result.servers[0], 0);
  };

  const close = (next: boolean) => {
    if (add.isPending) return;
    onOpenChange(next);
    if (!next) {
      setUrl(app?.url ?? '');
      setTransport('http');
      setHeaders({});
      setAuth(undefined);
      setSecretValue('');
      setJsonOpen(false);
      setJsonInput('');
      setJsonError(null);
      setParsedServers([]);
      setSelectedServerIndex(0);
      setNameEdit(null);
      setAudience({ audience: 'private', picked: NO_PICKS });
      setStage(null);
    }
  };

  return (
    <Modal open={open} onOpenChange={close}>
      <ModalContent className="lg:max-w-md">
        <ModalHeader>
          <ModalTitle>
            {app ? t('addMcpAppTitle', { name: app.name }) : t('addMcpTitle')}
          </ModalTitle>
          <ModalDescription>
            {app ? t('addMcpAppDescription', { name: app.name }) : t('addMcpDescription')}
          </ModalDescription>
        </ModalHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (canSubmit) add.mutate();
          }}
        >
          <ModalBody className="max-h-[60vh] space-y-4 overflow-y-auto">
            {app ? null : (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="toggle-mcp-json"
                  onClick={() => setJsonOpen((prev) => !prev)}
                  disabled={add.isPending}
                >
                  {jsonOpen ? tCnMcp('hideJson' as never) : tCnMcp('pasteJson' as never)}
                </Button>
                {parsedServers.length > 0 && !jsonError ? (
                  <span className="text-muted-foreground text-xs">
                    {parsedServers.length === 1
                      ? tCnMcp('importedServer' as never, { name: parsedServers[0]!.name } as never)
                      : tCnMcp('serversFound' as never, { count: parsedServers.length } as never)}
                  </span>
                ) : null}
              </div>
              {jsonOpen ? (
                <div className="space-y-3">
                  <Field>
                    <FieldLabel htmlFor={`${id}-json`}>{tCnMcp('jsonLabel' as never)}</FieldLabel>
                    <Textarea
                      id={`${id}-json`}
                      value={jsonInput}
                      onChange={(event) => handleJsonChange(event.target.value)}
                      placeholder={MCP_SERVERS_JSON_PLACEHOLDER}
                      aria-invalid={Boolean(jsonError) || undefined}
                      disabled={add.isPending}
                      className="min-h-24 font-mono text-xs"
                    />
                    {jsonError ? (
                      <FieldDescription className="text-destructive" role="alert">
                        {jsonError}
                      </FieldDescription>
                    ) : (
                      <FieldDescription>
                        {tCnMcp('jsonHint' as never)}
                      </FieldDescription>
                    )}
                  </Field>
                  {parsedServers.length > 1 ? (
                    <div className="space-y-1.5">
                      <FieldLabel>{tCnMcp('selectServer' as never)}</FieldLabel>
                      <ul className="divide-border border-border divide-y rounded-md border">
                        {parsedServers.map((server, index) => {
                          const active = index === selectedServerIndex;
                          return (
                            <li key={`${server.slug}-${index}`}>
                              <button
                                type="button"
                                aria-pressed={active}
                                disabled={add.isPending}
                                onClick={() => applyParsedServer(server, index)}
                                className={cn(
                                  'flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-xs transition-colors',
                                  active
                                    ? 'bg-secondary text-foreground'
                                    : 'text-muted-foreground hover:bg-hover',
                                )}
                              >
                                <span className="text-foreground min-w-0 flex-1 truncate font-medium">
                                  {server.name}
                                </span>
                                <span className="font-mono text-[11px] uppercase">
                                  {server.transport}
                                </span>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
            )}
            {/* A catalogue app's own server: its URL is known, so the dialog
                asks only who can use it. The URL is not a choice to make. */}
            {app ? null : (
            <Field>
              <FieldLabel htmlFor={`${id}-url`}>{t('addMcpUrlLabel')}</FieldLabel>
              <Input
                id={`${id}-url`}
                type="url"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                placeholder="https://mcp.example.com/mcp"
                aria-invalid={urlInvalid || undefined}
                disabled={add.isPending}
                autoFocus={!app}
              />
              {urlInvalid ? (
                <FieldDescription className="text-destructive" role="alert">
                  {t('addMcpUrlInvalid')}
                </FieldDescription>
              ) : (
                <FieldDescription>{t('addMcpUrlHint')}</FieldDescription>
              )}
            </Field>
            )}
            {app && nameEdit === null ? null : (
            <Field>
              <FieldLabel htmlFor={`${id}-name`}>{t('installNameLabel')}</FieldLabel>
              <Input
                id={`${id}-name`}
                value={nameEdit ?? identity?.name ?? ''}
                onChange={(event) => setNameEdit(event.target.value)}
                autoComplete="off"
                disabled={add.isPending || identity === null}
              />
              <FieldDescription>{t('installProfileHint')}</FieldDescription>
            </Field>
            )}
            {app ? null : (
            <Field>
              <FieldLabel>{tI18nComplete.raw('textaaead4abf5d0')}</FieldLabel>
              <ButtonGroup className="w-full">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-transport="http"
                  aria-pressed={transport === 'http'}
                  disabled={add.isPending}
                  onClick={() => setTransport('http')}
                  className={cn(
                    'flex-1',
                    transport === 'http'
                      ? 'bg-secondary text-foreground'
                      : 'text-muted-foreground',
                  )}
                >
                  HTTP
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-transport="sse"
                  aria-pressed={transport === 'sse'}
                  disabled={add.isPending}
                  onClick={() => setTransport('sse')}
                  className={cn(
                    'flex-1',
                    transport === 'sse'
                      ? 'bg-secondary text-foreground'
                      : 'text-muted-foreground',
                  )}
                >
                  SSE
                </Button>
              </ButtonGroup>
            </Field>
            )}
            {!app && auth && auth.type !== 'none' ? (
            <Field>
              <FieldLabel htmlFor={`${id}-secret`}>
                {auth.type === 'bearer'
                  ? tCnMcp('bearerToken' as never)
                  : tCnMcp('credentialNamed' as never, { name: auth.name ?? 'secret' } as never)}
              </FieldLabel>
              <Input
                id={`${id}-secret`}
                type="password"
                autoComplete="off"
                value={secretValue}
                onChange={(event) => setSecretValue(event.target.value)}
                disabled={add.isPending}
              />
              <FieldDescription>
                {auth.in === 'query'
                  ? tCnMcp('sentEncryptedQuery' as never, { name: auth.name ?? 'key' } as never)
                  : tCnMcp('sentEncryptedHeader' as never, { name: auth.name ?? 'Authorization' } as never)}
              </FieldDescription>
            </Field>
            ) : null}
            {!app && Object.keys(headers).length > 0 ? (
            <FieldDescription>
              {tCnMcp('staticHeaders' as never, { headers: Object.keys(headers).join(', ') } as never)}
            </FieldDescription>
            ) : null}
            <AudienceFields
              projectId={projectId}
              value={audience}
              onChange={setAudience}
              canShare={canManageConnections}
              accountId={accountId}
              everyoneLabel={everyoneLabel}
              shareRequiresLabel={tSharing('shareRequiresManage')}
              disabled={add.isPending}
            />
            {add.isPending && stage ? (
              <FieldDescription role="status" aria-live="polite">
                {t(stage === 'connector' ? 'addMcpStageConnector' : stage === 'account' ? 'addMcpStageAccount' : 'addMcpStageSignIn')}
              </FieldDescription>
            ) : null}
          </ModalBody>
          <ModalFooter className="sm:justify-between">
            {app && nameEdit === null ? (
              <Button
                type="button"
                variant="text"
                size="sm"
                className="px-0"
                onClick={() => setNameEdit(identity?.name ?? app.name)}
                disabled={add.isPending}
              >
                {t('installRename')}
              </Button>
            ) : null}
            <Button
              type="button"
              variant="outline-ghost"
              className={app && nameEdit === null ? 'sm:ml-auto' : undefined}
              onClick={() => close(false)}
              disabled={add.isPending}
            >
              {tI18nComplete.raw('text19766ed6ccb2')}
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {add.isPending ? <Loading className="size-4 shrink-0" /> : null}
              {t('addMcpConnect')}
            </Button>
          </ModalFooter>
        </form>
      </ModalContent>
    </Modal>
  );
}
