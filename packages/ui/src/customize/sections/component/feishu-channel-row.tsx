'use client';

/**
 * Feishu / Lark as a channel row: connect a BYO enterprise self-built app by
 * App ID, App Secret, and region (China or Global Lark). The secret goes to the
 * API once and never comes back to the browser. Events arrive over Feishu's
 * WebSocket Long Connection, so no public callback URL is required. The allowed
 * users dialog is `ChannelAccessPanel`.
 */
import { CHANNELS } from '@kortix/shared/channel-descriptors';
import { useState } from 'react';
import { useTranslations } from '../../../i18n';
import {
  type FeishuRegion,
  useConnectFeishu,
  useDisconnectFeishu,
  useFeishuInstall,
} from '../../../internal/hooks/channels/use-channels-installations';
import { Button } from '../../../primitives/button';
import { CountBadge } from '../../../primitives/count-badge';
import { Field, FieldDescription, FieldGroup, FieldTitle } from '../../../primitives/field';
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../../primitives/select';
import { errorToast, successToast } from '../../../primitives/toast';
import { ChannelAccessPanel } from './channel-access-panel';
import { FeishuChatMock } from './channel-mocks';
import { ChannelDisconnectButton, ChannelRow } from './channel-row';

const FEISHU = CHANNELS.feishu;

/** "ou_abc12345, ou_def67890" → ["ou_abc12345","ou_def67890"]; null when any entry is not an open_id. */
export function parseFeishuUserIds(raw: string): string[] | null {
  const ids = raw.split(/[\s,]+/).filter(Boolean);
  return ids.every((id) => FEISHU.access.userId.test(id)) ? ids : null;
}

export function FeishuChannelRow({
  projectId,
  canWrite,
  channelsAction,
}: {
  projectId: string;
  canWrite: boolean;
  /** "N channels": the bindings dialog on the Feishu tab. */
  channelsAction?: React.ReactNode;
}) {
  const t = useTranslations('hardcodedUi.i18nComplete');
  const tPages = useTranslations('connectorPages');
  const { data: install } = useFeishuInstall(projectId);
  const disconnect = useDisconnectFeishu();
  const [dialog, setDialog] = useState<'connect' | 'users' | null>(null);

  const regionLabel = install
    ? install.region === 'intl'
      ? tPages('feishuRegionIntlShort')
      : tPages('feishuRegionCnShort')
    : null;
  const detail = install
    ? [install.bot_name, install.app_id, regionLabel].filter(Boolean).join(' · ')
    : null;

  return (
    <>
      <ChannelRow
        app="feishu"
        name={FEISHU.label}
        connected={Boolean(install)}
        detail={detail}
        hero={{
          title: tPages('feishuHeroTitle'),
          connectedTitle: tPages('channelConnectedTitle', { name: FEISHU.label }),
          lede: install ? tPages('feishuConnectedLede') : tPages('feishuHeroLede'),
          preview: <FeishuChatMock />,
        }}
        pitch={tPages('feishuPitch')}
        actions={
          install && !canWrite ? (
            <>{channelsAction}</>
          ) : !canWrite ? null : install ? (
            <>
              {channelsAction}
              <Button size="sm" variant="ghost" onClick={() => setDialog('users')}>
                {t.raw('text2c3059c25723')}
                {install.access_request_count ? (
                  <CountBadge count={install.access_request_count} tone="waiting" />
                ) : null}
              </Button>
              <ChannelDisconnectButton
                pending={disconnect.isPending}
                onConfirm={(done) =>
                  disconnect.mutate(projectId, {
                    onSuccess: () => {
                      done();
                      successToast(tPages('feishuDisconnected'));
                    },
                    onError: (error) => errorToast(error.message),
                  })
                }
              />
            </>
          ) : (
            <Button className="transition-transform active:scale-96" onClick={() => setDialog('connect')}>
              {t.raw('text1a2303ede074')}
            </Button>
          )
        }
      />
      <Modal open={dialog !== null} onOpenChange={(open) => !open && setDialog(null)}>
        <ModalContent>
          {dialog === 'connect' ? (
            <FeishuConnectForm projectId={projectId} onDone={() => setDialog(null)} />
          ) : dialog === 'users' ? (
            <ChannelAccessPanel projectId={projectId} platform="feishu" onDone={() => setDialog(null)} />
          ) : null}
        </ModalContent>
      </Modal>
    </>
  );
}

const FEISHU_APP_ID_PLACEHOLDER = 'cli_a1b2c3d4e5f6g7h8';

function FeishuConnectForm({ projectId, onDone }: { projectId: string; onDone: () => void }) {
  const t = useTranslations('hardcodedUi.i18nComplete');
  const tPages = useTranslations('connectorPages');
  const connect = useConnectFeishu();
  const [appId, setAppId] = useState('');
  const [appSecret, setAppSecret] = useState('');
  const [region, setRegion] = useState<FeishuRegion>('cn');
  const [users, setUsers] = useState('');
  const ids = parseFeishuUserIds(users);

  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!ids) return;
        connect.mutate(
          {
            projectId,
            app_id: appId.trim(),
            app_secret: appSecret.trim(),
            region,
            ...(ids.length > 0 ? { allowed_user_ids: ids } : {}),
          },
          {
            onSuccess: () => {
              successToast(tPages('feishuConnected'));
              onDone();
            },
            onError: (error) => errorToast(error.message),
          },
        );
      }}
    >
      <ModalHeader>
        <ModalTitle>{tPages('feishuConnectTitle')}</ModalTitle>
        <ModalDescription>{tPages('feishuConnectDescription')}</ModalDescription>
      </ModalHeader>
      <ModalBody>
        <FieldGroup>
          <Field>
            <FieldTitle>{tPages('feishuAppIdLabel')}</FieldTitle>
            <Input
              type="text"
              autoComplete="off"
              placeholder={FEISHU_APP_ID_PLACEHOLDER}
              value={appId}
              onChange={(event) => setAppId(event.target.value)}
            />
          </Field>
          <Field>
            <FieldTitle>{tPages('feishuAppSecretLabel')}</FieldTitle>
            <Input
              type="password"
              autoComplete="off"
              placeholder={tPages('feishuAppSecretPlaceholder')}
              value={appSecret}
              onChange={(event) => setAppSecret(event.target.value)}
            />
          </Field>
          <Field>
            <FieldTitle>{tPages('feishuRegionLabel')}</FieldTitle>
            <Select value={region} onValueChange={(value) => setRegion(value as FeishuRegion)}>
              <SelectTrigger className="h-9 w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="cn">{tPages('feishuRegionCn')}</SelectItem>
                <SelectItem value="intl">{tPages('feishuRegionIntl')}</SelectItem>
              </SelectContent>
            </Select>
            <FieldDescription>{tPages('feishuLongConnectionNote')}</FieldDescription>
          </Field>
          <Field>
            <FieldTitle>{tPages('feishuAllowedOpenIdsLabel')}</FieldTitle>
            <Input
              inputMode={FEISHU.access.idInputMode}
              autoComplete="off"
              placeholder={FEISHU.access.idsPlaceholder}
              value={users}
              onChange={(event) => setUsers(event.target.value)}
              aria-invalid={!ids}
            />
            <FieldDescription>
              {!ids ? tPages('feishuAllowedOpenIdsInvalid') : tPages('feishuAllowedOpenIdsHint')}
            </FieldDescription>
          </Field>
        </FieldGroup>
      </ModalBody>
      <ModalFooter>
        <Button type="button" variant="ghost" onClick={onDone}>
          {t.raw('text19766ed6ccb2')}
        </Button>
        <Button type="submit" disabled={!appId.trim() || !appSecret.trim() || !ids || connect.isPending}>
          {connect.isPending ? <Loading className="size-3.5 shrink-0" /> : null}
          {t.raw('text1a2303ede074')}
        </Button>
      </ModalFooter>
    </form>
  );
}
