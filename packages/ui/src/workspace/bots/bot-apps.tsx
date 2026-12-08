'use client';

import { type AdminConnector, type Bot, getWorkspaceDetail, listConnectors } from '@kortix/sdk';
import { contract, qk, useUpdateBot } from '@kortix/sdk/react';
import { MagnifyingGlassIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useId, useMemo, useState } from 'react';

import { useTranslations } from '../../i18n';
import { ConnectorLogo } from '../../internal/connector-logo/connector-logo';
import { installedConnectorLogoSource } from '../../internal/connector-logo/connector-logo-source';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { InputGroup, InputGroupAddon, InputGroupInput } from '../../primitives/input-group';
import Loading from '../../primitives/loading';
import { SettingsEmpty } from '../../primitives/settings-row';
import { Switch } from '../../primitives/switch';
import { errorToast } from '../../primitives/toast';
import { UiLink as Link } from '../../providers/ui-provider';
import { BOT_SETTINGS_CARD, BOT_SETTINGS_ROW, BotSettingsRow } from './bot-settings-section';

/** More apps than this: a search field above the list. */
const SEARCH_THRESHOLD = 8;

const connectorName = (connector: AdminConnector) => connector.name || connector.slug;

/** The new `blocked_connectors` after one switch. Sorted, so equal lists compare equal. Pure. */
export function toggleBlocked(blocked: readonly string[], slug: string, on: boolean): string[] {
  const next = new Set(blocked);
  if (on) next.delete(slug);
  else next.add(slug);
  return [...next].sort();
}

/**
 * The agent the Bot runs on (its own, else the workspace default) and the
 * connectors that agent may use: `'all'`, a list, or null while unknown.
 */
export function useBotAgentScope(projectId: string, bot: Bot) {
  const detail = useQuery({
    queryKey: qk.project.detail(projectId),
    queryFn: () => getWorkspaceDetail(projectId),
    ...contract('config'),
  });
  const config = detail.data?.config;
  const agentName = bot.agent_name ?? config?.default_agent ?? null;
  const agent = config?.agents?.find((entry) => entry.name === agentName);
  return {
    detail,
    agentName,
    // No `scope`: `agents:` does not govern the agent, so it may use every connector.
    connectors: config ? (agent?.scope?.connectors ?? 'all') : null,
  };
}

/**
 * The Apps pane of the Bot settings: one card, one switch row per workspace connector. Off adds the connector to
 * the Bot's `blocked_connectors`; the switch saves at once and `useUpdateBot`
 * shows the new state before the server answers; a failure puts the old state back. A
 * connector the Bot's agent may not use stays off and locked: the agent's own
 * settings decide it, never this panel.
 */
export function BotApps({ projectId, bot }: { projectId: string; bot: Bot }) {
  const t = useTranslations('botPage.apps');
  const tPage = useTranslations('botPage');
  const noteId = useId();
  const update = useUpdateBot(projectId);
  const scope = useBotAgentScope(projectId, bot);
  const connectorsQuery = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    ...contract('config'),
  });
  const [query, setQuery] = useState('');
  const blocked = bot.blocked_connectors;
  const archived = !!bot.archived_at;

  const connectors = useMemo(
    () => [...(connectorsQuery.data?.connectors ?? [])].sort((a, b) => connectorName(a).localeCompare(connectorName(b))),
    [connectorsQuery.data],
  );
  const needle = query.trim().toLowerCase();
  const shown = needle ? connectors.filter((connector) => `${connectorName(connector)} ${connector.slug}`.toLowerCase().includes(needle)) : connectors;
  const agentAllows = (slug: string) => scope.connectors === 'all' || (scope.connectors ?? []).includes(slug);
  const someLocked = scope.connectors !== null && scope.connectors !== 'all' && connectors.some((connector) => !agentAllows(connector.slug));

  const toggle = (slug: string, on: boolean) => {
    update.mutate(
      { botId: bot.bot_id, input: { blocked_connectors: toggleBlocked(blocked, slug, on) } },
      { onError: () => errorToast(t('failed')) },
    );
  };

  const connectHref = uiRoutes().admin(projectId, 'connectors');
  const agentHref = scope.agentName ? uiRoutes().admin(projectId, `agents/${encodeURIComponent(scope.agentName)}`) : null;

  let body;
  if ((connectorsQuery.isError && !connectorsQuery.data) || (scope.detail.isError && !scope.detail.data)) {
    body = (
      <div className={BOT_SETTINGS_CARD}>
        <BotSettingsRow label={t('loadFailed')}>
          <Button variant="secondary" size="sm" onClick={() => void Promise.all([connectorsQuery.refetch(), scope.detail.refetch()])}>
            {tPage('tryAgain')}
          </Button>
        </BotSettingsRow>
      </div>
    );
  } else if (!connectorsQuery.data || scope.connectors === null) {
    body = (
      <div aria-busy className="flex justify-center py-6">
        <Loading className="size-5" />
      </div>
    );
  } else if (connectors.length === 0) {
    body = (
      <SettingsEmpty
        action={
          connectHref ? (
            <Button variant="outline" size="sm" asChild>
              <Link href={connectHref}>{t('connect')}</Link>
            </Button>
          ) : undefined
        }
      >
        {t('empty')}
      </SettingsEmpty>
    );
  } else {
    body = (
      <div className="space-y-3">
        {someLocked ? (
          <p id={noteId} className="text-muted-foreground text-xs text-pretty">
            {t('lockedNote', { agent: scope.agentName ?? '' })}{' '}
            {agentHref ? (
              <Link href={agentHref} className="text-foreground hover:text-muted-foreground duration-fast underline underline-offset-4 transition-colors">
                {t('editAgent')}
              </Link>
            ) : null}
          </p>
        ) : null}
        {connectors.length > SEARCH_THRESHOLD ? (
          <InputGroup>
            <InputGroupAddon>
              <MagnifyingGlassIcon />
            </InputGroupAddon>
            <InputGroupInput value={query} placeholder={t('search')} aria-label={t('search')} onChange={(event) => setQuery(event.target.value)} />
          </InputGroup>
        ) : null}
        {shown.length === 0 ? (
          <p className="text-muted-foreground py-2 text-sm">{t('noMatch', { query: query.trim() })}</p>
        ) : (
          <ul className={BOT_SETTINGS_CARD}>
            {shown.map((connector) => {
              const label = connectorName(connector);
              const allowed = agentAllows(connector.slug);
              return (
                <li key={connector.slug}>
                  <label className={cn(BOT_SETTINGS_ROW, 'cursor-pointer gap-3 has-disabled:cursor-default')}>
                    <ConnectorLogo source={installedConnectorLogoSource(connector)} size="sm" />
                    <span className={allowed ? 'min-w-0 flex-1 truncate text-sm' : 'text-muted-foreground min-w-0 flex-1 truncate text-sm'}>
                      {label}
                    </span>
                    <Switch
                      checked={allowed && !blocked.includes(connector.slug)}
                      disabled={!allowed || archived}
                      aria-label={label}
                      aria-describedby={allowed ? undefined : noteId}
                      onCheckedChange={(next) => toggle(connector.slug, next)}
                    />
                  </label>
                </li>
              );
            })}
          </ul>
        )}
        <p className="text-muted-foreground text-xs text-pretty">{t('applyNote')}</p>
      </div>
    );
  }

  return body;
}
