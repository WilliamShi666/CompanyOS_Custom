'use client';

import { useId } from 'react';

import { useLocale, useTranslations } from '../../../i18n';
import { cn } from '../../../lib/utils';
import { Badge } from '../../../primitives/badge';
import { Button } from '../../../primitives/button';
import { Field, FieldDescription, FieldLabel } from '../../../primitives/field';
import { Input } from '../../../primitives/input';

export type PlazaKeyMode = 'shared' | 'byo';

const PLAZA_LABELS_EN: Record<string, string> = {
  'aliyun-bailian': 'Aliyun Bailian',
  modelscope: 'ModelScope',
  'tencent-cloud': 'Tencent Cloud',
};

const PLAZA_LABELS_ZH: Record<string, string> = {
  'aliyun-bailian': '阿里云百炼',
  modelscope: '魔搭社区 ModelScope',
  'tencent-cloud': '腾讯云',
};

export function plazaGroupLabel(plazaGroup: string, locale = 'en'): string {
  const dict = locale.toLowerCase().startsWith('zh') ? PLAZA_LABELS_ZH : PLAZA_LABELS_EN;
  return dict[plazaGroup] ?? plazaGroup;
}

const API_KEY_MASK_PLACEHOLDER = 'sk-••••••••';

/**
 * Dual-mode key selector for `plazaGroup` connectors:
 * - Workspace Shared Key (admin-configured default shared across plaza tools)
 * - My Own API Key (personal BYO override for the current member)
 */
export function PlazaKeyModeSelector({
  plazaGroup,
  mode,
  onModeChange,
  sharedConfigured,
  canManageShared,
  sharedKeyValue,
  onSharedKeyValueChange,
  replaceShared = false,
  onReplaceSharedChange,
  hasPersonalKey = false,
  byoKeyValue,
  onByoKeyValueChange,
  optional = false,
  disabled = false,
}: {
  plazaGroup: string;
  mode: PlazaKeyMode;
  onModeChange: (mode: PlazaKeyMode) => void;
  sharedConfigured: boolean;
  canManageShared: boolean;
  sharedKeyValue: string;
  onSharedKeyValueChange: (value: string) => void;
  replaceShared?: boolean;
  onReplaceSharedChange?: (next: boolean) => void;
  hasPersonalKey?: boolean;
  byoKeyValue: string;
  onByoKeyValueChange: (value: string) => void;
  optional?: boolean;
  disabled?: boolean;
}) {
  const id = useId();
  const locale = useLocale();
  const t = useTranslations('cnConnectors.plazaKeyMode' as never);
  const groupName = plazaGroupLabel(plazaGroup, locale);
  const showSharedInput = mode === 'shared' && canManageShared && (!sharedConfigured || replaceShared);

  return (
    <div className="space-y-2" role="radiogroup" aria-label={t('groupAriaLabel' as never, { group: groupName } as never)}>
      <FieldLabel>
        {optional
          ? t('labelOptional' as never, { group: groupName } as never)
          : t('label' as never, { group: groupName } as never)}
      </FieldLabel>
      <ul className="divide-border border-border divide-y rounded-md border">
        <li className="px-3 py-2.5">
          <button
            type="button"
            role="radio"
            aria-checked={mode === 'shared'}
            data-plaza-mode="shared"
            disabled={disabled}
            onClick={() => onModeChange('shared')}
            className="flex w-full items-start gap-2.5 text-left"
          >
            <span
              aria-hidden
              className={cn(
                'mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border',
                mode === 'shared' ? 'border-foreground' : 'border-muted-foreground/50',
              )}
            >
              {mode === 'shared' ? <span className="bg-foreground size-2 rounded-full" /> : null}
            </span>
            <span className="min-w-0 flex-1 space-y-0.5">
              <span className="flex flex-wrap items-center gap-2">
                <span className="text-foreground text-sm font-medium">
                  {t('useSharedKey' as never)}
                </span>
                <Badge variant="outline" size="xs">
                  {sharedConfigured ? t('configured' as never) : t('notConfigured' as never)}
                </Badge>
              </span>
              <span className="text-muted-foreground block text-xs">
                {sharedConfigured
                  ? t('sharedConfiguredHint' as never, { group: groupName } as never)
                  : canManageShared
                    ? t('sharedAdminHint' as never, { group: groupName } as never)
                    : t('sharedMemberHint' as never, { group: groupName } as never)}
              </span>
            </span>
          </button>

          {mode === 'shared' && sharedConfigured && canManageShared && !replaceShared && onReplaceSharedChange ? (
            <div className="mt-2 pl-6">
              <Button
                type="button"
                variant="text"
                size="sm"
                className="h-auto px-0 text-xs"
                disabled={disabled}
                onClick={() => onReplaceSharedChange(true)}
              >
                {t('replaceSharedKey' as never)}
              </Button>
            </div>
          ) : null}

          {showSharedInput ? (
            <div className="mt-3 pl-6">
              <Field>
                <FieldLabel htmlFor={`${id}-shared-key`} className="text-xs">
                  {t('workspaceKeyLabel' as never, { group: groupName } as never)}
                </FieldLabel>
                <Input
                  id={`${id}-shared-key`}
                  type="password"
                  autoComplete="off"
                  value={sharedKeyValue}
                  onChange={(event) => onSharedKeyValueChange(event.target.value)}
                  placeholder={API_KEY_MASK_PLACEHOLDER}
                  disabled={disabled}
                />
                {replaceShared && onReplaceSharedChange ? (
                  <FieldDescription>
                    {t('updateSharedHint' as never, { group: groupName } as never)}{' '}
                    <button
                      type="button"
                      className="text-foreground underline"
                      onClick={() => onReplaceSharedChange(false)}
                    >
                      {t('keepExisting' as never)}
                    </button>
                  </FieldDescription>
                ) : null}
              </Field>
            </div>
          ) : null}
        </li>

        <li className="px-3 py-2.5">
          <button
            type="button"
            role="radio"
            aria-checked={mode === 'byo'}
            data-plaza-mode="byo"
            disabled={disabled}
            onClick={() => onModeChange('byo')}
            className="flex w-full items-start gap-2.5 text-left"
          >
            <span
              aria-hidden
              className={cn(
                'mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border',
                mode === 'byo' ? 'border-foreground' : 'border-muted-foreground/50',
              )}
            >
              {mode === 'byo' ? <span className="bg-foreground size-2 rounded-full" /> : null}
            </span>
            <span className="min-w-0 flex-1 space-y-0.5">
              <span className="flex flex-wrap items-center gap-2">
                <span className="text-foreground text-sm font-medium">{t('useByoKey' as never)}</span>
                {hasPersonalKey ? (
                  <Badge variant="outline" size="xs">
                    {t('personalKeySaved' as never)}
                  </Badge>
                ) : null}
              </span>
              <span className="text-muted-foreground block text-xs">
                {hasPersonalKey ? t('byoSavedHint' as never) : t('byoFreshHint' as never)}
              </span>
            </span>
          </button>

          {mode === 'byo' ? (
            <div className="mt-3 pl-6">
              <Field>
                <FieldLabel htmlFor={`${id}-byo-key`} className="text-xs">
                  {t('personalKeyLabel' as never, { group: groupName } as never)}
                </FieldLabel>
                <Input
                  id={`${id}-byo-key`}
                  type="password"
                  autoComplete="off"
                  value={byoKeyValue}
                  onChange={(event) => onByoKeyValueChange(event.target.value)}
                  placeholder={hasPersonalKey ? t('leaveBlankKeepSaved' as never) : API_KEY_MASK_PLACEHOLDER}
                  disabled={disabled}
                />
              </Field>
            </div>
          ) : null}
        </li>
      </ul>
    </div>
  );
}
