/**
 * LinkShareGroup — Copy link · Share… for one URL, as one `SettingsGroup`: the
 * reusable link panel of a share surface (the session Share view, the People
 * sheet). Copy link puts the URL on the clipboard; Share… opens the system
 * share sheet with it (iOS shares a URL, Android's sheet takes text). Neither
 * changes who can open the link: access is the surface's own form.
 */
import * as Clipboard from 'expo-clipboard';
import * as React from 'react';
import { Platform, Share } from 'react-native';
import { useTranslation } from 'react-i18next';

import { SettingsGroup, SettingsRow } from '@/components/kortix/settings-list';
import { useToast } from '@/components/kortix/toast-provider';
import { haptics } from '@/lib/haptics';
import { ExportIcon, LinkSimpleIcon } from '@/lib/icons';

interface LinkShareGroupProps {
  url: string;
  /** The subject line where the share target uses one (Android, mail). */
  title?: string;
}

export function LinkShareGroup({ url, title }: LinkShareGroupProps) {
  const { t } = useTranslation();
  const toast = useToast();
  return (
    <SettingsGroup>
      <SettingsRow
        icon={LinkSimpleIcon}
        label={t('share.copyLink', 'Copy link')}
        right={null}
        onPress={async () => {
          await Clipboard.setStringAsync(url);
          haptics.success();
          toast.success(t('share.linkCopied', 'Link copied'));
        }}
      />
      <SettingsRow
        icon={ExportIcon}
        label={t('share.shareEllipsis', 'Share…')}
        right={null}
        onPress={() => {
          haptics.tap();
          Share.share(Platform.OS === 'ios' ? { url } : { message: url, title }, { subject: title }).catch(() => {
            haptics.warning();
            toast.error(t('share.openFailed', 'Unable to open sharing. Try again.'));
          });
        }}
      />
    </SettingsGroup>
  );
}
