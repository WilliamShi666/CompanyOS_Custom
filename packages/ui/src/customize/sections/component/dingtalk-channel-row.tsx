'use client';

/**
 * DingTalk as a channel row: connect a BYO enterprise self-built app by
 * AppKey (Client ID), AppSecret (Client Secret), and optional RobotCode.
 * The secret goes to the API once and never comes back to the browser.
 * Events arrive over DingTalk's Stream Long Connection, so no public callback
 * URL is required. The allowed users dialog is `ChannelAccessPanel`.
 */
import { CHANNELS } from '@kortix/shared/channel-descriptors';
import { useState } from 'react';
import { useTranslations } from '../../../i18n';
import {
  useConnectDingTalk,
  useDingTalkInstall,
  useDisconnectDingTalk,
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
import { errorToast, successToast } from '../../../primitives/toast';
import { ChannelAccessPanel } from './channel-access-panel';
import { DingTalkChatMock } from './channel-mocks';
import { ChannelDisconnectButton, ChannelRow } from './channel-row';

const DINGTALK = CHANNELS.dingtalk;

/** "staff_1, staff_2" → ["staff_1","staff_2"]; null when any entry is not a valid DingTalk staff ID. */
export function parseDingTalkUserIds(raw: string): string[] | null {
  const ids = raw.split(/[\s,]+/).filter(Boolean);
  return ids.every((id) => DINGTALK.access.userId.test(id)) ? ids : null;
}

export function DingTalkChannelRow({
  projectId,
  canWrite,
  channelsAction,
}: {
  projectId: string;
  canWrite: boolean;
  /** "N channels": the bindings dialog on the DingTalk tab. */
  channelsAction?: React.ReactNode;
}) {
  const t = useTranslations('hardcodedUi.i18nComplete');
  const tPages = useTranslations('connectorPages');
  const { data: install } = useDingTalkInstall(projectId);
  const disconnect = useDisconnectDingTalk();
  const [dialog, setDialog] = useState<'connect' | 'users' | null>(null);

  const detail = install
    ? [
        install.app_key,
        install.robot_code && install.robot_code !== install.app_key ? install.robot_code : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : null;

  return (
    <>
      <ChannelRow
        app="dingtalk"
        name={DINGTALK.label}
        connected={Boolean(install)}
        detail={detail}
        hero={{
          title: tPages('dingtalkHeroTitle'),
          connectedTitle: tPages('channelConnectedTitle', { name: DINGTALK.label }),
          lede: install ? tPages('dingtalkConnectedLede') : tPages('dingtalkHeroLede'),
          preview: <DingTalkChatMock />,
        }}
        pitch={tPages('dingtalkPitch')}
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
                      successToast(tPages('dingtalkDisconnected'));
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
            <DingTalkConnectForm projectId={projectId} onDone={() => setDialog(null)} />
          ) : dialog === 'users' ? (
            <ChannelAccessPanel projectId={projectId} platform="dingtalk" onDone={() => setDialog(null)} />
          ) : null}
        </ModalContent>
      </Modal>
    </>
  );
}

function DingTalkConnectForm({ projectId, onDone }: { projectId: string; onDone: () => void }) {
  const t = useTranslations('hardcodedUi.i18nComplete');
  const tPages = useTranslations('connectorPages');
  const connect = useConnectDingTalk();
  const [appKey, setAppKey] = useState('');
  const [appSecret, setAppSecret] = useState('');
  const [robotCode, setRobotCode] = useState('');
  const [users, setUsers] = useState('');
  const ids = parseDingTalkUserIds(users);

  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!ids) return;
        const trimmedRobotCode = robotCode.trim();
        connect.mutate(
          {
            projectId,
            app_key: appKey.trim(),
            app_secret: appSecret.trim(),
            ...(trimmedRobotCode ? { robot_code: trimmedRobotCode } : {}),
            ...(ids.length > 0 ? { allowed_user_ids: ids } : {}),
          },
          {
            onSuccess: () => {
              successToast(tPages('dingtalkConnected'));
              onDone();
            },
            onError: (error) => errorToast(error.message),
          },
        );
      }}
    >
      <ModalHeader>
        <ModalTitle>{tPages('dingtalkConnectTitle')}</ModalTitle>
        <ModalDescription>{tPages('dingtalkConnectDescription')}</ModalDescription>
      </ModalHeader>
      <ModalBody>
        <FieldGroup>
          <Field>
            <FieldTitle>{tPages('dingtalkAppKeyLabel')}</FieldTitle>
            <Input
              type="text"
              autoComplete="off"
              placeholder={tPages('dingtalkAppKeyPlaceholder')}
              value={appKey}
              onChange={(event) => setAppKey(event.target.value)}
            />
          </Field>
          <Field>
            <FieldTitle>{tPages('dingtalkAppSecretLabel')}</FieldTitle>
            <Input
              type="password"
              autoComplete="off"
              placeholder={tPages('dingtalkAppSecretPlaceholder')}
              value={appSecret}
              onChange={(event) => setAppSecret(event.target.value)}
            />
          </Field>
          <Field>
            <FieldTitle>{tPages('dingtalkRobotCodeLabel')}</FieldTitle>
            <Input
              type="text"
              autoComplete="off"
              placeholder={tPages('dingtalkRobotCodePlaceholder')}
              value={robotCode}
              onChange={(event) => setRobotCode(event.target.value)}
            />
            <FieldDescription>{tPages('dingtalkStreamNote')}</FieldDescription>
          </Field>
          <Field>
            <FieldTitle>{tPages('dingtalkAllowedStaffIdsLabel')}</FieldTitle>
            <Input
              inputMode={DINGTALK.access.idInputMode}
              autoComplete="off"
              placeholder={DINGTALK.access.idsPlaceholder}
              value={users}
              onChange={(event) => setUsers(event.target.value)}
              aria-invalid={!ids}
            />
            <FieldDescription>
              {!ids ? tPages('dingtalkAllowedStaffIdsInvalid') : tPages('dingtalkAllowedStaffIdsHint')}
            </FieldDescription>
          </Field>
        </FieldGroup>
      </ModalBody>
      <ModalFooter>
        <Button type="button" variant="ghost" onClick={onDone}>
          {t.raw('text19766ed6ccb2')}
        </Button>
        <Button type="submit" disabled={!appKey.trim() || !appSecret.trim() || !ids || connect.isPending}>
          {connect.isPending ? <Loading className="size-3.5 shrink-0" /> : null}
          {t.raw('text1a2303ede074')}
        </Button>
      </ModalFooter>
    </form>
  );
}
