/**
 * SubAgentListSheet — the "N sub-agents" sheet (COR-162). Lists the project
 * sessions this thread's session spawned (`subAgentsOf`,
 * `lib/session/sub-agents.ts` — the relation the session list nests by).
 * `KortixBottomSheetModal` + `SettingsGroup`/`SettingsRow`; each row is the
 * Sessions page's row: status mark · title · time, no chevron. Tapping a row
 * closes the sheet and opens that session through the project-session open
 * path (`onSelect` → `ProjectScreen.handleOpenProjectSession`).
 */
import * as React from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { SheetScrollView } from '@/components/kortix/sheet-parts';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { KortixBottomSheetModal, useSheetHandle, type SheetRef } from '@/components/kortix/sheet';
import { SettingsGroup, SettingsRow } from '@/components/kortix/settings-list';
import { SessionStatusMark } from '@/components/session/SessionStatusMark';
import type { ProjectSession } from '@/lib/projects/projects-client';
import {
  sessionDisplayStatus,
  sessionDisplayTitle,
  sessionLastActivityAt,
  sessionStatusLabel,
  shortRelative,
  spokenRelative,
} from '@/lib/session/session-list';

interface SubAgentListSheetProps {
  subAgents: ProjectSession[];
  onSelect: (session: ProjectSession) => void;
}

export const SubAgentListSheet = React.forwardRef<SheetRef, SubAgentListSheetProps>(
  function SubAgentListSheet({ subAgents, onSelect }, ref) {
    const { t } = useTranslation();
    const insets = useSafeAreaInsets();
    // Read once per open, so the times do not tick while the sheet shows.
    const [now, setNow] = React.useState(() => Date.now());
    const modalRef = useSheetHandle(ref, () => setNow(Date.now()));

    return (
      <KortixBottomSheetModal
        ref={modalRef}
        enableDynamicSizing
        title={t('session.subAgents.sheetTitle', 'Sub-agents')}
        topInset={insets.top}
        enablePanDownToClose>
        <SheetScrollView
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}>
          <View className="px-4">
            <SettingsGroup>
              {subAgents.map((session) => {
                const title = sessionDisplayTitle(session);
                const status = sessionDisplayStatus(session);
                const lastActivity = sessionLastActivityAt(session);
                return (
                  <SettingsRow
                    key={session.session_id}
                    leading={<SessionStatusMark status={status} />}
                    label={title}
                    value={shortRelative(lastActivity, now)}
                    right={null}
                    accessibilityLabel={`${title}, ${sessionStatusLabel(status, t)}, ${spokenRelative(lastActivity, now)}`}
                    accessibilityHint={t('session.sessionsPage.opensSessionHint', 'Opens the session')}
                    onPress={() => {
                      modalRef.current?.dismiss();
                      onSelect(session);
                    }}
                  />
                );
              })}
            </SettingsGroup>
          </View>
        </SheetScrollView>
      </KortixBottomSheetModal>
    );
  },
);
