'use client';

import type { CnSetupMetadata, TokenExchangeConfig } from '@kortix/sdk';
import { useId, useState } from 'react';

import { cn } from '../../../lib/utils';
import { Alert, AlertDescription } from '../../../primitives/alert';
import { Badge } from '../../../primitives/badge';
import { Button } from '../../../primitives/button';
import { ButtonGroup } from '../../../primitives/button-group';
import { Field, FieldDescription, FieldLabel } from '../../../primitives/field';
import { Input } from '../../../primitives/input';
import Loading from '../../../primitives/loading';
import {
  Modal,
  ModalBody,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
} from '../../../primitives/modal';
import { useTranslations } from '../../../i18n';
import {
  CnByoAppForm,
  YuqueNamespaceField,
  buildCnTokenExchangeConfig,
  buildTokenExchangeFromCnSetup,
  buildYuqueNamespaceHeaders,
  cnByoAppDraftValid,
  detectCnByoPreset,
  emptyCnByoAppDraft,
  isYuqueConnector,
  parseCnInstanceUrlInput,
  validateYuqueNamespace,
  type CnByoAppDraft,
  type CnByoPreset,
} from '../cn/cn-byo-app-form';
import {
  PlazaKeyModeSelector,
  type PlazaKeyMode,
} from '../cn/plaza-key-mode-selector';
import { SourceTrustBadge, type SourceTrust } from '../cn/source-trust-badge';

import { wayKindLabel, type WayKind } from './way-kind';

/** One way to connect, as the Install dialog describes it. */
export interface InstallWay {
  kind: WayKind;
  oneClick: boolean;
  /** The server URL of an MCP way, when the catalogue has one. */
  url?: string | null;
}

export interface InstallDialogSubmission {
  name: string;
  plaza?: {
    mode: PlazaKeyMode;
    sharedKeyValue?: string;
    byoKeyValue?: string;
    replaceShared?: boolean;
  };
  tokenExchange?: TokenExchangeConfig;
  apiKey?: string;
  headers?: Record<string, string>;
  instanceUrl?: string;
  transport?: 'http' | 'sse';
}

/** Kortix's own Google servers (the API's `connectors/google`): Kortix connects, not the vendor's MCP server. */
const KORTIX_GOOGLE_MCP = 'https://google.mcp.kortix.com/';

/** Kortix's built-in China ecosystem adapters (the API's `connectors/cn`): Kortix connects directly to the vendor's official API. */
const KORTIX_CN_MCP = 'https://cn.mcp.kortix.com/';

/**
 * Install → this dialog → the connector. The text says which way it
 * connects, so a Composio app or an API key never comes as a surprise. The
 * name is the app's; Rename opens the field for the rare second install.
 * Who may use an account is chosen next, in Add account.
 */
export function InstallDialog({
  appName,
  way,
  open,
  pending,
  onOpenChange,
  onConfirm,
  sourceTrust,
  plazaGroup,
  cnSetup,
  plazaState,
  onConfirmOptions,
}: {
  appName: string;
  way: InstallWay;
  open: boolean;
  pending: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (name: string) => void;
  sourceTrust?: SourceTrust;
  plazaGroup?: string | null;
  cnSetup?: CnSetupMetadata | null;
  plazaState?: {
    sharedConfigured: boolean;
    canManageShared: boolean;
    hasPersonalKey?: boolean;
  };
  onConfirmOptions?: (submission: InstallDialogSubmission) => void;
}) {
  const t = useTranslations('connectorPages');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tCnInstall = useTranslations('cnConnectors.install' as never);
  const id = useId();
  const [name, setName] = useState(appName);
  const [renaming, setRenaming] = useState(false);

  const activePlazaGroup = plazaGroup ?? null;
  const isInstanceUrl = cnSetup?.mode === 'instance_url';
  const hasPlaza =
    Boolean(activePlazaGroup) ||
    cnSetup?.mode === 'plaza_key' ||
    (isInstanceUrl && Boolean(cnSetup?.sharedSecretName));
  const [plazaMode, setPlazaMode] = useState<PlazaKeyMode>('shared');
  const [sharedKeyValue, setSharedKeyValue] = useState('');
  const [byoKeyValue, setByoKeyValue] = useState('');
  const [replaceShared, setReplaceShared] = useState(false);

  const [instanceUrlInput, setInstanceUrlInput] = useState('');
  const [instanceTransport, setInstanceTransport] = useState<'http' | 'sse'>(
    () => cnSetup?.defaultTransport ?? (way.url?.includes('/sse') ? 'sse' : 'http'),
  );
  const instanceUrlValidation = isInstanceUrl
    ? parseCnInstanceUrlInput(instanceUrlInput, cnSetup?.allowedHosts)
    : null;
  const instanceUrlHasInput = instanceUrlInput.trim().length > 0;

  const detectedPreset: CnByoPreset | null =
    way.kind !== 'composio' && way.kind !== 'kortix' && !hasPlaza
      ? detectCnByoPreset({ name: appName, url: way.url })
      : null;
  const showByoForm =
    cnSetup?.mode === 'token_exchange' ||
    (cnSetup == null && detectedPreset !== null && !way.oneClick);
  const [byoDraft, setByoDraft] = useState<CnByoAppDraft>(() =>
    emptyCnByoAppDraft(
      detectedPreset ?? 'feishu',
      way.url?.includes('larksuite.com') ? 'intl' : 'cn',
    ),
  );
  const [genericFieldValues, setGenericFieldValues] = useState<Record<string, string>>({});
  const showApiKeyField =
    !hasPlaza &&
    !showByoForm &&
    !isInstanceUrl &&
    cnSetup?.mode === 'api_key' &&
    Boolean(cnSetup.fields?.length);
  const [apiKeyInput, setApiKeyInput] = useState('');
  const apiKeyField = showApiKeyField ? cnSetup?.fields?.[0] : undefined;
  const showYuqueNamespace =
    way.kind !== 'composio' &&
    way.kind !== 'kortix' &&
    !hasPlaza &&
    isYuqueConnector({ name: appName, url: way.url });
  const [yuqueNamespace, setYuqueNamespace] = useState('');
  const yuqueValidation = validateYuqueNamespace(yuqueNamespace);
  const yuqueHeaders = showYuqueNamespace ? buildYuqueNamespaceHeaders(yuqueNamespace) : undefined;

  const useGenericCnFields =
    showByoForm && detectedPreset === null && Boolean(cnSetup?.fields?.length);
  const tokenExchangeConfig = showByoForm
    ? useGenericCnFields && cnSetup
      ? buildTokenExchangeFromCnSetup(cnSetup, genericFieldValues)
      : buildCnTokenExchangeConfig(byoDraft)
    : null;

  const nameValid = name.trim().length > 0;
  const plazaKeyRequired = !isInstanceUrl || cnSetup?.requiresApiKey !== false;
  const plazaValid =
    !hasPlaza ||
    !onConfirmOptions ||
    !plazaKeyRequired ||
    (plazaMode === 'shared'
      ? (Boolean(plazaState?.sharedConfigured) && !replaceShared) ||
        (Boolean(plazaState?.canManageShared) && sharedKeyValue.trim().length > 0)
      : Boolean(plazaState?.hasPersonalKey) || byoKeyValue.trim().length > 0);
  const instanceUrlValid = !isInstanceUrl || Boolean(instanceUrlValidation?.ok);
  const byoValid =
    !showByoForm ||
    !onConfirmOptions ||
    (useGenericCnFields ? tokenExchangeConfig !== null : cnByoAppDraftValid(byoDraft));
  const yuqueValid = !showYuqueNamespace || !onConfirmOptions || yuqueValidation.valid;
  const valid = nameValid && instanceUrlValid && plazaValid && byoValid && yuqueValid;

  const includePlazaSubmission =
    hasPlaza &&
    (plazaKeyRequired ||
      (plazaMode === 'shared'
        ? (Boolean(plazaState?.sharedConfigured) && !replaceShared) ||
          sharedKeyValue.trim().length > 0
        : Boolean(plazaState?.hasPersonalKey) || byoKeyValue.trim().length > 0));

  const handleInstanceUrlChange = (next: string) => {
    setInstanceUrlInput(next);
    const parsed = parseCnInstanceUrlInput(next, cnSetup?.allowedHosts);
    if (parsed.ok && parsed.transport) {
      setInstanceTransport(parsed.transport);
    }
  };

  return (
    <Modal open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <ModalContent className="lg:max-w-md">
        <ModalHeader>
          <ModalTitle className="flex flex-wrap items-center gap-2">
            {t('installTitle', { name: appName })}
            <Badge variant="muted" size="xs">
              {wayKindLabel(way.kind)}
            </Badge>
            <SourceTrustBadge sourceTrust={sourceTrust} />
          </ModalTitle>
          <ModalDescription>{wayDescription(t, way, appName)}</ModalDescription>
        </ModalHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!valid || pending) return;
            const trimmedName = name.trim();
            onConfirmOptions?.({
              name: trimmedName,
              ...(isInstanceUrl && instanceUrlValidation?.ok
                ? {
                    instanceUrl: instanceUrlValidation.url,
                    transport: instanceTransport,
                  }
                : {}),
              ...(includePlazaSubmission
                ? {
                    plaza: {
                      mode: plazaMode,
                      ...(sharedKeyValue.trim() ? { sharedKeyValue: sharedKeyValue.trim() } : {}),
                      ...(byoKeyValue.trim() ? { byoKeyValue: byoKeyValue.trim() } : {}),
                      ...(replaceShared ? { replaceShared } : {}),
                    },
                  }
                : {}),
              ...(tokenExchangeConfig ? { tokenExchange: tokenExchangeConfig } : {}),
              ...(showApiKeyField && apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
              ...(yuqueHeaders ? { headers: yuqueHeaders } : {}),
            });
            onConfirm(trimmedName);
          }}
        >
          <ModalBody className="space-y-4">
            {renaming ? (
              <Field>
                <FieldLabel htmlFor={`${id}-name`}>{t('installNameLabel')}</FieldLabel>
                <Input
                  id={`${id}-name`}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  autoComplete="off"
                  disabled={pending}
                  autoFocus
                />
                <FieldDescription>{t('installProfileHint')}</FieldDescription>
              </Field>
            ) : (
              <p className="text-muted-foreground flex flex-wrap items-center gap-x-2 text-sm text-pretty">
                {t('installNextStep', { name: appName })}
                <Button
                  type="button"
                  variant="text"
                  size="sm"
                  className="h-auto px-0"
                  onClick={() => setRenaming(true)}
                  disabled={pending}
                >
                  {t('installRename')}
                </Button>
              </p>
            )}
            {isInstanceUrl ? (
              <div className="space-y-4">
                <Field
                  data-invalid={
                    (instanceUrlHasInput && !instanceUrlValidation?.ok) || undefined
                  }
                >
                  <FieldLabel htmlFor={`${id}-instance-url`}>{tCnInstall('instanceMcpUrl' as never)}</FieldLabel>
                  <Input
                    id={`${id}-instance-url`}
                    data-slot="cn-instance-url-input"
                    value={instanceUrlInput}
                    onChange={(event) => handleInstanceUrlChange(event.target.value)}
                    placeholder={cnSetup?.urlPlaceholder ?? 'https://.../mcp'}
                    autoComplete="off"
                    spellCheck={false}
                    aria-invalid={
                      (instanceUrlHasInput && !instanceUrlValidation?.ok) || undefined
                    }
                    disabled={pending}
                  />
                  {instanceUrlHasInput && instanceUrlValidation && !instanceUrlValidation.ok ? (
                    <p
                      role="alert"
                      data-slot="cn-instance-url-error"
                      className="text-destructive text-xs"
                    >
                      {instanceUrlValidation.error}
                    </p>
                  ) : instanceUrlValidation?.ok && instanceUrlValidation.fromJson ? (
                    <FieldDescription data-slot="cn-instance-url-parsed">
                      {tCnInstall('extracted' as never)}{' '}
                      <code className="font-mono text-xs">{instanceUrlValidation.url}</code> (
                      {instanceTransport === 'sse'
                        ? tCnInstall('legacySse' as never)
                        : tCnInstall('streamableHttp' as never)}
                      ).
                    </FieldDescription>
                  ) : (
                    <FieldDescription>
                      {cnSetup?.urlHint ?? tCnInstall('instanceUrlHint' as never)}
                    </FieldDescription>
                  )}
                  {cnSetup?.docsUrl ? (
                    <FieldDescription>
                      <a
                        data-slot="cn-instance-docs-link"
                        href={cnSetup.docsUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-foreground underline underline-offset-2"
                      >
                        {tCnInstall('openConsoleUrl' as never)}
                      </a>
                    </FieldDescription>
                  ) : null}
                </Field>
                <Field>
                  <FieldLabel>{tI18nComplete.raw('textaaead4abf5d0')}</FieldLabel>
                  <ButtonGroup className="w-full" data-slot="cn-instance-transport">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-transport="http"
                      aria-pressed={instanceTransport === 'http'}
                      disabled={pending}
                      onClick={() => setInstanceTransport('http')}
                      className={cn(
                        'flex-1',
                        instanceTransport === 'http'
                          ? 'bg-secondary text-foreground'
                          : 'text-muted-foreground',
                      )}
                    >
                      {tCnInstall('streamableHttp' as never)}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-transport="sse"
                      aria-pressed={instanceTransport === 'sse'}
                      disabled={pending}
                      onClick={() => setInstanceTransport('sse')}
                      className={cn(
                        'flex-1',
                        instanceTransport === 'sse'
                          ? 'bg-secondary text-foreground'
                          : 'text-muted-foreground',
                      )}
                    >
                      {tCnInstall('legacySse' as never)}
                    </Button>
                  </ButtonGroup>
                </Field>
              </div>
            ) : null}
            {hasPlaza ? (
              <PlazaKeyModeSelector
                plazaGroup={activePlazaGroup ?? 'aliyun-bailian'}
                mode={plazaMode}
                onModeChange={setPlazaMode}
                sharedConfigured={plazaState?.sharedConfigured ?? false}
                canManageShared={plazaState?.canManageShared ?? true}
                sharedKeyValue={sharedKeyValue}
                onSharedKeyValueChange={setSharedKeyValue}
                replaceShared={replaceShared}
                onReplaceSharedChange={setReplaceShared}
                hasPersonalKey={plazaState?.hasPersonalKey ?? false}
                byoKeyValue={byoKeyValue}
                onByoKeyValueChange={setByoKeyValue}
                optional={!plazaKeyRequired}
                disabled={pending}
              />
            ) : null}
            {showByoForm ? (
              useGenericCnFields && cnSetup?.fields ? (
                <div className="space-y-3">
                  {cnSetup.fields.map((field) => (
                    <Field key={field.key}>
                      <FieldLabel htmlFor={`${id}-cn-${field.key}`}>{field.label}</FieldLabel>
                      <Input
                        id={`${id}-cn-${field.key}`}
                        type={field.secret ? 'password' : 'text'}
                        value={genericFieldValues[field.key] ?? ''}
                        onChange={(event) =>
                          setGenericFieldValues((prev) => ({
                            ...prev,
                            [field.key]: event.target.value,
                          }))
                        }
                        placeholder={field.placeholder}
                        autoComplete="off"
                        disabled={pending}
                      />
                    </Field>
                  ))}
                </div>
              ) : (
                <CnByoAppForm
                  value={byoDraft}
                  onChange={setByoDraft}
                  disabled={pending}
                  idPrefix={`${id}-cn-byo`}
                />
              )
            ) : null}
            {showYuqueNamespace ? (
              <YuqueNamespaceField
                value={yuqueNamespace}
                onChange={setYuqueNamespace}
                disabled={pending}
                idPrefix={`${id}-yuque`}
              />
            ) : null}
            {apiKeyField ? (
              <Field>
                <FieldLabel htmlFor={`${id}-cn-apikey`}>
                  {tCnInstall('labelWithOptional' as never, { label: apiKeyField.label } as never)}
                </FieldLabel>
                <Input
                  id={`${id}-cn-apikey`}
                  type={apiKeyField.secret === false ? 'text' : 'password'}
                  value={apiKeyInput}
                  onChange={(event) => setApiKeyInput(event.target.value)}
                  placeholder={apiKeyField.placeholder ?? '••••••••'}
                  autoComplete="off"
                  disabled={pending}
                />
                {cnSetup?.authHint ? (
                  <FieldDescription>{cnSetup.authHint}</FieldDescription>
                ) : null}
              </Field>
            ) : null}
            {!hasPlaza && !showByoForm && !apiKeyField && cnSetup?.authHint && !way.oneClick ? (
              <Alert variant="default" data-slot="cn-setup-hint">
                <AlertDescription>{cnSetup.authHint}</AlertDescription>
              </Alert>
            ) : null}
          </ModalBody>
          <ModalFooter className="sm:justify-between">
            <Button type="button" variant="outline-ghost" onClick={() => onOpenChange(false)} disabled={pending}>
              {tI18nComplete.raw('text19766ed6ccb2')}
            </Button>
            <Button type="submit" disabled={!valid || pending}>
              {pending ? <Loading className="size-4 shrink-0" /> : null}
              {t('install')}
            </Button>
          </ModalFooter>
        </form>
      </ModalContent>
    </Modal>
  );
}

/** What connecting this way means for the user, in one or two sentences. */
export function wayDescription(
  t: ReturnType<typeof useTranslations>,
  way: InstallWay,
  appName: string,
): string {
  if (way.kind === 'composio') return t('wayComposio', { name: appName });
  if (way.kind === 'kortix') return t('wayChannel', { name: appName });
  if (way.kind === 'mcp') {
    if (way.url?.startsWith(KORTIX_GOOGLE_MCP)) return t('wayKortixGoogle', { name: appName });
    if (way.url?.startsWith(KORTIX_CN_MCP)) {
      return way.oneClick
        ? t('wayKortixCnOneClick' as never, { name: appName } as never)
        : t('wayKortixCnSetup' as never, { name: appName } as never);
    }
    return way.oneClick ? t('wayMcpOneClick', { name: appName }) : t('wayMcpSetup', { name: appName });
  }
  return t('wayApi', { name: appName, kind: wayKindLabel(way.kind) });
}
