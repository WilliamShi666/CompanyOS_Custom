'use client';

import { useId } from 'react';

import { cn } from '../../../lib/utils';
import { Badge } from '../../../primitives/badge';
import { Button } from '../../../primitives/button';
import { Field, FieldDescription, FieldLabel } from '../../../primitives/field';
import { Input } from '../../../primitives/input';

export type PlazaKeyMode = 'shared' | 'byo';

const PLAZA_LABELS: Record<string, string> = {
  'aliyun-bailian': 'Aliyun Bailian',
  modelscope: 'ModelScope',
  'tencent-cloud': 'Tencent Cloud',
};

export function plazaGroupLabel(plazaGroup: string): string {
  return PLAZA_LABELS[plazaGroup] ?? plazaGroup;
}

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
  const groupName = plazaGroupLabel(plazaGroup);
  const showSharedInput = mode === 'shared' && canManageShared && (!sharedConfigured || replaceShared);

  return (
    <div className="space-y-2" role="radiogroup" aria-label={`${groupName} API key mode`}>
      <FieldLabel>
        {groupName} API key{optional ? ' (optional)' : ''}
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
                <span className="text-foreground text-sm font-medium">Use Workspace Shared Key</span>
                <Badge variant="outline" size="xs">
                  {sharedConfigured ? 'Configured' : 'Not configured'}
                </Badge>
              </span>
              <span className="text-muted-foreground block text-xs">
                {sharedConfigured
                  ? `Reuses the workspace default ${groupName} key across every connector in this plaza.`
                  : canManageShared
                    ? `Enter one shared ${groupName} key for the whole workspace.`
                    : `Ask a workspace admin to set the shared ${groupName} key, or use your own below.`}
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
                Replace shared key
              </Button>
            </div>
          ) : null}

          {showSharedInput ? (
            <div className="mt-3 pl-6">
              <Field>
                <FieldLabel htmlFor={`${id}-shared-key`} className="text-xs">
                  Workspace {groupName} key
                </FieldLabel>
                <Input
                  id={`${id}-shared-key`}
                  type="password"
                  autoComplete="off"
                  value={sharedKeyValue}
                  onChange={(event) => onSharedKeyValueChange(event.target.value)}
                  placeholder="sk-••••••••"
                  disabled={disabled}
                />
                {replaceShared && onReplaceSharedChange ? (
                  <FieldDescription>
                    Updates the shared key for every {groupName} connector in this workspace.{' '}
                    <button
                      type="button"
                      className="text-foreground underline"
                      onClick={() => onReplaceSharedChange(false)}
                    >
                      Keep existing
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
                <span className="text-foreground text-sm font-medium">Use My Own API Key</span>
                {hasPersonalKey ? (
                  <Badge variant="outline" size="xs">
                    Personal key saved
                  </Badge>
                ) : null}
              </span>
              <span className="text-muted-foreground block text-xs">
                {hasPersonalKey
                  ? 'Reuses your existing personal key, or enter a new key to replace it.'
                  : 'Used only for your calls. Does not affect other workspace members.'}
              </span>
            </span>
          </button>

          {mode === 'byo' ? (
            <div className="mt-3 pl-6">
              <Field>
                <FieldLabel htmlFor={`${id}-byo-key`} className="text-xs">
                  Personal {groupName} API key
                </FieldLabel>
                <Input
                  id={`${id}-byo-key`}
                  type="password"
                  autoComplete="off"
                  value={byoKeyValue}
                  onChange={(event) => onByoKeyValueChange(event.target.value)}
                  placeholder={hasPersonalKey ? 'Leave blank to keep saved key' : 'sk-••••••••'}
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
