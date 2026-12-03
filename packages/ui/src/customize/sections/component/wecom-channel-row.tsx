'use client';

/**
 * WeCom (Enterprise WeChat) as a channel row: connect a BYO self-built app by
 * Corp ID, numeric AgentId, Corp Secret, and optional encrypted Receive Message
 * callback credentials (Token + 43-char EncodingAESKey). Secrets go to the API
 * once and never come back to the browser. When connected, renders the public
 * Webhook URL with a copy button and notes WeCom's Trusted IP whitelist
 * (`KORTIX_WECOM_EGRESS_PROXY_URL`). The allowed users dialog is `ChannelAccessPanel`.
 */
import { CHANNELS } from '@kortix/shared/channel-descriptors';
import { GlobeIcon } from '@phosphor-icons/react';
import { useState } from 'react';
import { useTranslations } from '../../../i18n';
import {
  useConnectWeCom,
  useDisconnectWeCom,
  useWeComInstall,
} from '../../../internal/hooks/channels/use-channels-installations';
import { CopyButton } from '../../../markdown/copy-button';
import {
  Alert as BannerAlert,
  AlertDescription as BannerAlertDescription,
  AlertMedia as BannerAlertMedia,
  AlertTitle as BannerAlertTitle,
} from '../../../primitives/alert';
import { Badge } from '../../../primitives/badge';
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
import { WeComChatMock } from './channel-mocks';
import { ChannelDisconnectButton, ChannelRow } from './channel-row';

const WECOM = CHANNELS.wecom;
const ENCODING_AES_KEY_PATTERN = /^[A-Za-z0-9+/]{43}$/;

/** "ZhangSan, LiSi" → ["ZhangSan","LiSi"]; null when any entry is not a valid WeCom userid. */
export function parseWeComUserIds(raw: string): string[] | null {
  const ids = raw.split(/[\s,]+/).filter(Boolean);
  return ids.every((id) => WECOM.access.userId.test(id)) ? ids : null;
}

function parseAgentId(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function WeComChannelRow({
  projectId,
  canWrite,
  channelsAction,
}: {
  projectId: string;
  canWrite: boolean;
  /** "N channels": the bindings dialog on the WeCom tab. */
  channelsAction?: React.ReactNode;
}) {
  const t = useTranslations('hardcodedUi.i18nComplete');
  const tPages = useTranslations('connectorPages');
  const { data: install } = useWeComInstall(projectId);
  const disconnect = useDisconnectWeCom();
  const [dialog, setDialog] = useState<'connect' | 'users' | null>(null);

  const detail = install ? `${install.corp_id} · AgentId ${install.agent_id}` : null;

  return (
    <>
      <ChannelRow
        app="wecom"
        name={WECOM.label}
        connected={Boolean(install)}
        detail={detail}
        hero={{
          title: tPages('wecomHeroTitle'),
          connectedTitle: tPages('channelConnectedTitle', { name: WECOM.label }),
          lede: install ? tPages('wecomConnectedLede') : tPages('wecomHeroLede'),
          preview: <WeComChatMock />,
        }}
        pitch={tPages('wecomPitch')}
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
                      successToast(tPages('wecomDisconnected'));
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
      {install ? (
        <BannerAlert variant="default">
          <BannerAlertMedia>
            <GlobeIcon />
          </BannerAlertMedia>
          <BannerAlertTitle className="flex flex-wrap items-center gap-2">
            <span>{tPages('wecomWebhookUrlLabel')}</span>
            <Badge variant={install.has_callback_config ? 'secondary' : 'outline'}>
              {install.has_callback_config
                ? tPages('wecomCallbackConfigured')
                : tPages('wecomCallbackMissing')}
            </Badge>
          </BannerAlertTitle>
          <BannerAlertDescription className="space-y-2">
            {install.webhook_url ? (
              <div className="bg-secondary flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5">
                <code className="text-foreground truncate font-mono text-xs">{install.webhook_url}</code>
                <CopyButton code={install.webhook_url} size="sm" />
              </div>
            ) : null}
            <p className="text-muted-foreground text-xs">{tPages('wecomTrustedIpNote')}</p>
          </BannerAlertDescription>
        </BannerAlert>
      ) : null}
      <Modal open={dialog !== null} onOpenChange={(open) => !open && setDialog(null)}>
        <ModalContent>
          {dialog === 'connect' ? (
            <WeComConnectForm projectId={projectId} onDone={() => setDialog(null)} />
          ) : dialog === 'users' ? (
            <ChannelAccessPanel projectId={projectId} platform="wecom" onDone={() => setDialog(null)} />
          ) : null}
        </ModalContent>
      </Modal>
    </>
  );
}

function WeComConnectForm({ projectId, onDone }: { projectId: string; onDone: () => void }) {
  const t = useTranslations('hardcodedUi.i18nComplete');
  const tPages = useTranslations('connectorPages');
  const connect = useConnectWeCom();
  const [corpId, setCorpId] = useState('');
  const [agentIdRaw, setAgentIdRaw] = useState('');
  const [corpSecret, setCorpSecret] = useState('');
  const [callbackToken, setCallbackToken] = useState('');
  const [encodingAesKey, setEncodingAesKey] = useState('');
  const [users, setUsers] = useState('');

  const agentId = parseAgentId(agentIdRaw);
  const agentIdInvalid = agentIdRaw.trim() !== '' && agentId === null;
  const trimmedAesKey = encodingAesKey.trim();
  const aesKeyInvalid = trimmedAesKey !== '' && !ENCODING_AES_KEY_PATTERN.test(trimmedAesKey);
  const ids = parseWeComUserIds(users);

  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (agentId === null || aesKeyInvalid || !ids) return;
        const trimmedToken = callbackToken.trim();
        connect.mutate(
          {
            projectId,
            corp_id: corpId.trim(),
            agent_id: agentId,
            corp_secret: corpSecret.trim(),
            ...(trimmedToken ? { callback_token: trimmedToken } : {}),
            ...(trimmedAesKey ? { encoding_aes_key: trimmedAesKey } : {}),
            ...(ids.length > 0 ? { allowed_user_ids: ids } : {}),
          },
          {
            onSuccess: () => {
              successToast(tPages('wecomConnected'));
              onDone();
            },
            onError: (error) => errorToast(error.message),
          },
        );
      }}
    >
      <ModalHeader>
        <ModalTitle>{tPages('wecomConnectTitle')}</ModalTitle>
        <ModalDescription>{tPages('wecomConnectDescription')}</ModalDescription>
      </ModalHeader>
      <ModalBody>
        <FieldGroup>
          <Field>
            <FieldTitle>{tPages('wecomCorpIdLabel')}</FieldTitle>
            <Input
              type="text"
              autoComplete="off"
              placeholder={tPages('wecomCorpIdPlaceholder')}
              value={corpId}
              onChange={(event) => setCorpId(event.target.value)}
            />
          </Field>
          <Field>
            <FieldTitle>{tPages('wecomAgentIdLabel')}</FieldTitle>
            <Input
              type="text"
              inputMode="numeric"
              autoComplete="off"
              placeholder={tPages('wecomAgentIdPlaceholder')}
              value={agentIdRaw}
              onChange={(event) => setAgentIdRaw(event.target.value)}
              aria-invalid={agentIdInvalid}
            />
            {agentIdInvalid ? <FieldDescription>{tPages('wecomAgentIdInvalid')}</FieldDescription> : null}
          </Field>
          <Field>
            <FieldTitle>{tPages('wecomCorpSecretLabel')}</FieldTitle>
            <Input
              type="password"
              autoComplete="off"
              placeholder={tPages('wecomCorpSecretPlaceholder')}
              value={corpSecret}
              onChange={(event) => setCorpSecret(event.target.value)}
            />
            <FieldDescription>{tPages('wecomTrustedIpNote')}</FieldDescription>
          </Field>
          <Field>
            <FieldTitle>{tPages('wecomCallbackTokenLabel')}</FieldTitle>
            <Input
              type="password"
              autoComplete="off"
              placeholder={tPages('wecomCallbackTokenPlaceholder')}
              value={callbackToken}
              onChange={(event) => setCallbackToken(event.target.value)}
            />
          </Field>
          <Field>
            <FieldTitle>{tPages('wecomEncodingAesKeyLabel')}</FieldTitle>
            <Input
              type="password"
              autoComplete="off"
              placeholder={tPages('wecomEncodingAesKeyPlaceholder')}
              value={encodingAesKey}
              onChange={(event) => setEncodingAesKey(event.target.value)}
              aria-invalid={aesKeyInvalid}
            />
            <FieldDescription>
              {aesKeyInvalid ? tPages('wecomEncodingAesKeyInvalid') : tPages('wecomCallbackNote')}
            </FieldDescription>
          </Field>
          <Field>
            <FieldTitle>{tPages('wecomAllowedUserIdsLabel')}</FieldTitle>
            <Input
              inputMode={WECOM.access.idInputMode}
              autoComplete="off"
              placeholder={WECOM.access.idsPlaceholder}
              value={users}
              onChange={(event) => setUsers(event.target.value)}
              aria-invalid={!ids}
            />
            <FieldDescription>
              {!ids ? tPages('wecomAllowedUserIdsInvalid') : tPages('wecomAllowedUserIdsHint')}
            </FieldDescription>
          </Field>
        </FieldGroup>
      </ModalBody>
      <ModalFooter>
        <Button type="button" variant="ghost" onClick={onDone}>
          {t.raw('text19766ed6ccb2')}
        </Button>
        <Button
          type="submit"
          disabled={
            !corpId.trim() ||
            agentId === null ||
            !corpSecret.trim() ||
            aesKeyInvalid ||
            !ids ||
            connect.isPending
          }
        >
          {connect.isPending ? <Loading className="size-3.5 shrink-0" /> : null}
          {t.raw('text1a2303ede074')}
        </Button>
      </ModalFooter>
    </form>
  );
}
