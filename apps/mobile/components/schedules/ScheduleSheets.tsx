import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View, Pressable, ScrollView } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { SheetScrollView, SheetRawTextInput } from '@/components/kortix/sheet-parts';
import { type TriggerControls } from '@kortix/sdk';
import {
  ClockIcon as Clock,
  PlayIcon as Play,
  PauseIcon as Pause,
  TrashIcon as Trash2,
} from '@/lib/icons';
import { Text } from '@/components/ui/text';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { OVERLAY_PORTAL_HOST } from '@/lib/ui/portal-hosts';
import { NATIVE_DATE_PICKER_AVAILABLE, NativeDatePicker } from '@/components/schedules/NativeDatePicker';
import { PinnedBar, usePinnedBarInset } from '@/components/kortix/pinned-bar';
import { useThemeColors } from '@/lib/theme-colors';
import { MONO_FONT_FAMILY } from '@/lib/utils/mono-font';
import { THEME, withAlpha } from '@/lib/utils/theme';
import { AgentPickerField, ModelPickerField } from '@/components/pages/TriggerAgentModelFields';
import { PromptEditView, PromptPreview } from '@/components/pages/TriggerPromptField';
import { POP_IN, PUSH_IN } from '@/components/kortix/sheet-push';
import Animated from 'react-native-reanimated';
import {
  useCreateProjectTrigger,
  useUpdateProjectTrigger,
  useDeleteProjectTrigger,
  useFireProjectTrigger,
} from '@/lib/projects/hooks';
import type { ProjectTrigger } from '@/lib/projects/projects-client';
import {
  CRON_PRESETS,
  DEFAULT_CRON,
  RUN_AT_PRESETS,
  cronPresetLabel,
  cronTimeOfDay,
  defaultRunAt,
  describeCron,
  describeRunAt,
  isFutureRunAt,
  relativeTime,
  runAtPresetLabel,
  sameCronDays,
  withCronTimeOfDay,
} from '@/lib/projects/triggers-format';
import {
  deviceTimezone,
  normalizeCron,
  timezoneOptions,
  toFiveFieldCron,
} from '@/lib/projects/schedule-input';
import { haptics } from '@/lib/haptics';
import { SheetTitleRow, useSheetBackground } from '@/components/kortix/sheet';
import { SettingsGroup, SettingsRow } from '@/components/kortix/settings-list';
import { useConfirmDialog } from '@/components/kortix/confirm-dialog';
import { useToast } from '@/components/kortix/toast-provider';

const MONO = MONO_FONT_FAMILY;
/** The detail sheet's pinned action row: `Button size="lg"`, 44pt. */
const ACTION_BAR_HEIGHT = 44;

// ─── Create schedule ──────────────────────────────────────────────────────────

export function ScheduleCreateSheet({
  projectId,
  onClose,
  isDark,
}: {
  projectId: string;
  onClose: () => void;
  isDark: boolean;
}) {
  const { t } = useTranslation();
  const theme = useThemeColors();
  const insets = useSafeAreaInsets();
  const selectInsets = { top: insets.top, bottom: insets.bottom + 12, left: 16, right: 16 };
  const create = useCreateProjectTrigger(projectId);

  const [mode, setMode] = useState<'recurring' | 'once'>('recurring');
  // The field shows the usual 5-field cron; `normalizeCron` sends the stored
  // 6-field form (COR-155).
  const [cron, setCron] = useState(() => toFiveFieldCron(DEFAULT_CRON));
  const [runAt, setRunAt] = useState<string | null>(null);
  // The device's zone, not UTC (COR-155). The picker lists it first when the
  // fixed list lacks it.
  const [timezone, setTimezone] = useState(deviceTimezone);
  const zones = useMemo(() => timezoneOptions(deviceTimezone()), []);
  const cronResult = useMemo(() => normalizeCron(cron, t), [cron, t]);
  // A daily or weekly schedule: its time of day, set by the native picker.
  const timeOfDay = cronResult.ok ? cronTimeOfDay(cronResult.cron) : null;
  // The one-off picker offers nothing before the sheet opened.
  const [openedAt] = useState(() => new Date());
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [agent, setAgent] = useState<string | null>(null);
  const [model, setModel] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const fg = isDark ? THEME.dark.foreground : THEME.light.foreground;
  const muted = isDark ? THEME.dark.mutedForeground : THEME.light.mutedForeground;
  const destructiveColor = isDark ? THEME.dark.destructive : THEME.light.destructive;
  const inputBg = withAlpha(fg, isDark ? 0.08 : 0.05);
  const input = { height: 44, borderRadius: 11, backgroundColor: inputBg, paddingHorizontal: 12, fontSize: 14, color: fg, fontFamily: 'Roobert' as const };

  const canSave =
    name.trim().length > 0 &&
    prompt.trim().length > 0 &&
    (mode === 'recurring' ? cronResult.ok : isFutureRunAt(runAt, Date.now())) &&
    !create.isPending;

  const handleSave = () => {
    if (!canSave) return;
    setErr(null);
    haptics.tap();
    create.mutate(
      {
        name: name.trim(),
        type: 'cron',
        prompt_template: prompt,
        ...(agent ? { agent } : {}),
        ...(model ? { model } : {}),
        enabled: true,
        ...(mode === 'recurring' && cronResult.ok
          ? { cron: cronResult.cron, timezone }
          : { run_at: runAt!, timezone }),
      },
      {
        onSuccess: () => { haptics.success(); onClose(); },
        onError: (e: any) => setErr(e?.message || t('schedules.sheet.couldNotCreate', 'Could not create schedule.')),
      },
    );
  };

  return (
    <View style={{ flex: 1 }}>
      <SheetTitleRow title={t('schedules.createSheetTitle', 'New schedule')} onClose={() => { haptics.tap(); onClose(); }} />

      <SheetScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16 }} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
        <Tabs
          value={mode}
          onValueChange={(next) => {
            haptics.selection();
            setMode(next as 'recurring' | 'once');
            // The native picker shows a time at once: it is the value until changed.
            if (next === 'once' && !runAt && NATIVE_DATE_PICKER_AVAILABLE) setRunAt(defaultRunAt(Date.now()).toISOString());
          }}
          className="mb-4">
          <TabsList className="w-full">
            <TabsTrigger value="recurring" className="flex-1">
              <Text>{t('schedules.mode.recurring', 'Recurring')}</Text>
            </TabsTrigger>
            <TabsTrigger value="once" className="flex-1">
              <Text>{t('schedules.mode.once', 'Run once')}</Text>
            </TabsTrigger>
          </TabsList>
        </Tabs>

        {mode === 'recurring' ? (
          <>
            <Text style={{ fontSize: 12, fontFamily: 'Roobert-Medium', color: muted, marginBottom: 8 }}>{t('schedules.sheet.scheduleLabel', 'Schedule')}</Text>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
              {CRON_PRESETS.map((p) => {
                const on = cronResult.ok && (cronResult.cron === p.cron || sameCronDays(cronResult.cron, p.cron));
                // A daily or weekly chip keeps the time already picked, and its
                // label names that time ("Weekdays at 14:30").
                const next = !timeOfDay || !cronTimeOfDay(p.cron) ? p.cron : withCronTimeOfDay(p.cron, timeOfDay);
                const label = next === p.cron ? cronPresetLabel(p.cron, p.label, t) : describeCron(next, t);
                return (
                  <Pressable key={p.cron} accessibilityRole="button" accessibilityState={{ selected: on }} onPress={() => { haptics.selection(); setCron(toFiveFieldCron(next)); }} style={{ paddingHorizontal: 12, paddingVertical: 8, borderRadius: 9999, backgroundColor: on ? theme.primaryLight : inputBg }}>
                    <Text style={{ fontSize: 12.5, fontFamily: 'Roobert-Medium', color: on ? theme.primary : muted }}>{label}</Text>
                  </Pressable>
                );
              })}
            </View>
            {timeOfDay && cronResult.ok && NATIVE_DATE_PICKER_AVAILABLE ? (
              <View style={{ marginBottom: 12 }}>
                <NativeDatePicker
                  title={t('schedules.time', 'Time')}
                  components={['hourAndMinute']}
                  value={new Date(2000, 0, 1, timeOfDay.hour, timeOfDay.minute)}
                  onChange={(date) => setCron(toFiveFieldCron(withCronTimeOfDay(cronResult.cron, { hour: date.getHours(), minute: date.getMinutes() })))}
                />
              </View>
            ) : null}
            <Text style={{ fontSize: 12, fontFamily: 'Roobert-Medium', color: muted, marginBottom: 6 }}>{t('schedules.customCron', 'Custom cron')}</Text>
            <SheetRawTextInput value={cron} onChangeText={setCron} placeholder="0 9 * * *" placeholderTextColor={muted} autoCapitalize="none" autoCorrect={false} style={[input, { fontFamily: MONO }]} />
            {/* No helper line (inputs carry no descriptions); a line shows only
                when the cron is invalid: it names the field and the range, or
                the 5-field format. Create stays disabled until it is valid. */}
            {!cronResult.ok ? (
              <Text style={{ fontSize: 11.5, color: destructiveColor, marginTop: 6 }}>{cronResult.error}</Text>
            ) : null}

            {/* timezone */}
            <Text nativeID="schedule-timezone" style={{ fontSize: 12, fontFamily: 'Roobert-Medium', color: muted, marginTop: 16, marginBottom: 6 }}>{t('schedules.timezone', 'Timezone')}</Text>
            <Select
              value={{ value: timezone, label: timezone }}
              onValueChange={(option) => {
                if (!option) return;
                haptics.selection();
                setTimezone(option.value);
              }}>
              <SelectTrigger aria-labelledby="schedule-timezone" className="h-11 rounded-xl border-0 bg-secondary px-4 shadow-none">
                <SelectValue placeholder={t('schedules.timezone', 'Timezone')} className="text-base" />
              </SelectTrigger>
              <SelectContent portalHost={OVERLAY_PORTAL_HOST} insets={selectInsets} className="w-72">
                {/* Bounded: the list must not run off a short screen or at large text sizes. */}
                <ScrollView style={{ maxHeight: 320 }} keyboardShouldPersistTaps="handled">
                  {zones.map((tz) => (
                    <SelectItem key={tz} value={tz} label={tz} />
                  ))}
                </ScrollView>
              </SelectContent>
            </Select>
          </>
        ) : (
          <>
            <Text style={{ fontSize: 12, fontFamily: 'Roobert-Medium', color: muted, marginBottom: 8 }}>{t('schedules.mode.once', 'Run once')}</Text>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
              {RUN_AT_PRESETS.map((p) => (
                <Pressable key={p.label} accessibilityRole="button" onPress={() => { haptics.selection(); setRunAt(new Date(Date.now() + p.offset).toISOString()); }} style={{ paddingHorizontal: 12, paddingVertical: 8, borderRadius: 9999, backgroundColor: inputBg }}>
                  <Text style={{ fontSize: 12.5, fontFamily: 'Roobert-Medium', color: muted }}>{runAtPresetLabel(p.offset, p.label, t)}</Text>
                </Pressable>
              ))}
            </View>
            {NATIVE_DATE_PICKER_AVAILABLE ? (
              <NativeDatePicker
                title={t('schedules.sheet.dateAndTime', 'Date and time')}
                components={['date', 'hourAndMinute']}
                value={runAt ? new Date(runAt) : defaultRunAt(Date.now())}
                minimumDate={openedAt}
                onChange={(date) => setRunAt(date.toISOString())}
              />
            ) : (
              <Text style={{ fontSize: 12.5, color: runAt ? theme.primary : muted }}>
                {runAt ? describeRunAt(runAt, t) : t('schedules.sheet.pickWhenToFire', 'Pick when it should fire.')}
              </Text>
            )}
            {/* Create stays disabled until the time is a minute ahead: say why. */}
            {NATIVE_DATE_PICKER_AVAILABLE && runAt && !isFutureRunAt(runAt, Date.now()) ? (
              <Text style={{ fontSize: 11.5, color: destructiveColor, marginTop: 6 }}>{t('schedules.pastTimeWarning', 'Pick a time at least a minute from now.')}</Text>
            ) : null}
          </>
        )}

        <Text style={{ fontSize: 12, fontFamily: 'Roobert-Medium', color: muted, marginTop: 18, marginBottom: 6 }}>{t('schedules.name', 'Name')}</Text>
        <SheetRawTextInput value={name} onChangeText={setName} placeholder={t('schedules.namePlaceholder', 'Daily digest')} placeholderTextColor={muted} maxLength={64} style={input} />

        <Text style={{ fontSize: 12, fontFamily: 'Roobert-Medium', color: muted, marginTop: 14, marginBottom: 6 }}>{t('schedules.prompt.label', 'Prompt')}</Text>
        <SheetRawTextInput value={prompt} onChangeText={setPrompt} placeholder={t('schedules.promptPlaceholder', 'What should the agent do when this fires?')} placeholderTextColor={muted} multiline style={[input, { height: 96, paddingTop: 10, textAlignVertical: 'top' }]} />

        <AgentPickerField projectId={projectId} value={agent} onChange={setAgent} isDark={isDark} />
        <ModelPickerField projectId={projectId} value={model} onChange={setModel} isDark={isDark} />

        {err && (
          <View style={{ marginTop: 14, padding: 12, borderRadius: 11, backgroundColor: withAlpha(destructiveColor, 0.08) }}>
            <Text style={{ fontSize: 13, color: destructiveColor }}>{err}</Text>
          </View>
        )}
      </SheetScrollView>

      <View style={{ padding: 16, paddingBottom: insets.bottom + 16 }}>
        <Button size="lg" onPress={handleSave} disabled={!canSave} className="rounded-full">
          {create.isPending && <KortixLoader size="small" forceTheme={isDark ? 'light' : 'dark'} />}
          <Text>{t('schedules.createButton', 'Create schedule')}</Text>
        </Button>
      </View>
    </View>
  );
}

// ─── Schedule detail ──────────────────────────────────────────────────────────

export function ScheduleDetailSheet({
  projectId,
  trigger,
  controls,
  onClose,
  isDark,
}: {
  projectId: string;
  trigger: ProjectTrigger;
  /** Which controls the viewer gets: one leaf per control. */
  controls: TriggerControls;
  onClose: () => void;
  isDark: boolean;
}) {
  const { t } = useTranslation();
  const sheetBackground = useSheetBackground();
  const { canFire, canUpdate, canDelete } = controls;
  const hasActions = canFire || canUpdate || canDelete;
  const barInset = usePinnedBarInset(hasActions ? ACTION_BAR_HEIGHT : 0);
  const fire = useFireProjectTrigger(projectId);
  const update = useUpdateProjectTrigger(projectId);
  const del = useDeleteProjectTrigger(projectId);
  const toast = useToast();
  const { confirm, dialog: confirmDialog } = useConfirmDialog();
  const [editingPrompt, setEditingPrompt] = useState(false);
  // The detail slides back in only after the editor was open, never on first open.
  const [returning, setReturning] = useState(false);
  const closePromptEditor = () => {
    setReturning(true);
    setEditingPrompt(false);
  };

  const fg = isDark ? THEME.dark.foreground : THEME.light.foreground;
  const muted = isDark ? THEME.dark.mutedForeground : THEME.light.mutedForeground;

  const oneOff = !!trigger.run_at;

  // Every schedule toast names the schedule, behind its clock (web's trigger toast).
  const entity = { icon: Clock, label: trigger.name || trigger.slug };

  const handleFire = () => {
    haptics.tap();
    fire.mutate(trigger.slug, {
      onSuccess: (res) => {
        if (res.status === 'failed') {
          toast.error(t('schedules.sheet.unableToFire', 'Unable to fire the schedule'), {
            entity,
            description: res.error || res.reason || t('schedules.sheet.tryAgainPeriod', 'Try again.'),
          });
        } else {
          toast.success(
            res.status === 'queued'
              ? t('schedules.sheet.queued', 'Schedule queued')
              : t('schedules.sheet.fired', 'Schedule fired'),
            { entity },
          );
        }
      },
      onError: (e: any) =>
        toast.error(t('schedules.sheet.unableToFire', 'Unable to fire the schedule'), {
          entity,
          description: e?.message || t('schedules.sheet.tryAgainPeriod', 'Try again.'),
        }),
    });
  };
  const togglePaused = () => {
    haptics.tap();
    update.mutate({ slug: trigger.slug, input: { enabled: !trigger.enabled } }, {
      onError: (e: any) =>
        toast.error(t('schedules.sheet.unableToUpdate', 'Unable to update the schedule'), {
          entity,
          description: e?.message || t('schedules.sheet.tryAgainPeriod', 'Try again.'),
        }),
    });
  };
  const handleSavePrompt = (next: string) => {
    haptics.tap();
    update.mutate({ slug: trigger.slug, input: { prompt_template: next } }, {
      onSuccess: closePromptEditor,
      onError: (e: any) =>
        toast.error(t('schedules.sheet.unableToSavePrompt', 'Unable to save the prompt'), {
          entity,
          description: e?.message || t('schedules.sheet.tryAgainPeriod', 'Try again.'),
        }),
    });
  };
  const handleAgentChange = (agent: string) => {
    update.mutate({ slug: trigger.slug, input: { agent } }, {
      onError: (e: any) =>
        toast.error(t('schedules.sheet.unableToChangeAgent', 'Unable to change the agent'), {
          entity,
          description: e?.message || t('schedules.sheet.tryAgainPeriod', 'Try again.'),
        }),
    });
  };
  const handleModelChange = (model: string | null) => {
    update.mutate({ slug: trigger.slug, input: { model } }, {
      onError: (e: any) =>
        toast.error(t('schedules.sheet.unableToChangeModel', 'Unable to change the model'), {
          entity,
          description: e?.message || t('schedules.sheet.tryAgainPeriod', 'Try again.'),
        }),
    });
  };
  const handleDelete = () => {
    confirm({
      title: t('schedules.sheet.removeTitle', 'Remove schedule'),
      description: t('schedules.sheet.removeDescription', {
        name: trigger.name || trigger.slug,
        defaultValue: 'Remove "{{name}}"? This stops future runs.',
      }),
      confirmLabel: t('schedules.sheet.removeConfirm', 'Remove'),
      destructive: true,
      onConfirm: () => {
        haptics.medium();
        del.mutate(trigger.slug, {
          onSuccess: onClose,
          onError: (e: any) =>
            toast.error(t('schedules.sheet.unableToRemove', 'Unable to remove the schedule'), {
              entity,
              description: e?.message || t('schedules.sheet.tryAgainPeriod', 'Try again.'),
            }),
        });
      },
    });
  };

  if (editingPrompt) {
    return (
      <Animated.View key="prompt" entering={PUSH_IN} style={{ flex: 1 }}>
        <PromptEditView
          value={trigger.prompt_template}
          placeholders="{{ message.text }} · {{ fired_at }}"
          saving={update.isPending}
          onSave={handleSavePrompt}
          onBack={closePromptEditor}
        />
      </Animated.View>
    );
  }

  return (
    <Animated.View key="detail" entering={returning ? POP_IN : undefined} style={{ flex: 1 }}>
      {/* No status badge and no slug here (Jay, 2026-09-22): the title names the
          schedule, and the pause button below says whether it runs. */}
      <SheetTitleRow title={trigger.name || trigger.slug} onClose={() => { haptics.tap(); onClose(); }} />

      <View style={{ flex: 1 }}>
      <SheetScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 4, paddingBottom: barInset, gap: 16 }}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled">
        <SettingsGroup>
          <SettingsRow label={t('schedules.detail.runs', 'Runs')} value={oneOff ? describeRunAt(trigger.run_at, t) : describeCron(trigger.cron, t)} />
          {!oneOff && trigger.cron ? <SettingsRow label={t('schedules.detail.cron', 'Cron')} value={trigger.cron} /> : null}
          {!oneOff && trigger.timezone ? <SettingsRow label={t('schedules.detail.timezone', 'Time zone')} value={trigger.timezone} /> : null}
        </SettingsGroup>

        <PromptPreview
          value={trigger.prompt_template}
          onEdit={canUpdate ? () => setEditingPrompt(true) : undefined}
        />

        <AgentPickerField
          projectId={projectId}
          value={trigger.agent}
          onChange={handleAgentChange}
          disabled={!canUpdate}
          flush
        />
        <ModelPickerField
          projectId={projectId}
          value={trigger.model}
          onChange={handleModelChange}
          disabled={!canUpdate}
          flush
        />

        <SettingsGroup>
          <SettingsRow label={t('schedules.detail.lastFired', 'Last fired')} value={relativeTime(trigger.last_fired_at, t)} />
          <SettingsRow label={t('schedules.detail.source', 'Source')} value={trigger.path} />
        </SettingsGroup>
      </SheetScrollView>

      {/* Pinned action bar, floating over a fade of the sheet, the content
          scrolling under it — the agent and skill detail's fade (Jay,
          2026-09-22). Fire now · pause or resume · delete, each on its own
          leaf. Without Fire now, Pause/Resume takes its full-width slot; with
          no control at all there is no bar. */}
      {hasActions ? (
        <PinnedBar controlHeight={ACTION_BAR_HEIGHT} background={sheetBackground} className="gap-3 px-4">
          {canFire ? (
            <Button size="lg" onPress={handleFire} disabled={fire.isPending} className="flex-1 rounded-full">
              <Icon as={Play} size={16} className="text-primary-foreground" />
              <Text>{fire.isPending ? t('schedules.sheet.firingEllipsis', 'Firing…') : t('schedules.detail.fireNow', 'Fire now')}</Text>
            </Button>
          ) : null}
          {canUpdate ? (
            <Button
              variant="secondary"
              size="lg"
              className={canFire ? 'rounded-full' : 'flex-1 rounded-full'}
              onPress={togglePaused}
              disabled={update.isPending}
              accessibilityLabel={trigger.enabled ? t('schedules.detail.pauseA11y', 'Pause schedule') : t('schedules.detail.resumeA11y', 'Resume schedule')}>
              <Icon as={trigger.enabled ? Pause : Play} size={16} className="text-foreground" />
              <Text>{trigger.enabled ? t('schedules.sheet.pause', 'Pause') : t('schedules.sheet.resume', 'Resume')}</Text>
            </Button>
          ) : null}
          {canDelete ? (
            <Button
              variant="secondary"
              size="icon"
              className="rounded-full"
              onPress={handleDelete}
              disabled={del.isPending}
              accessibilityLabel={t('schedules.detail.deleteA11y', 'Delete schedule')}>
              <Icon as={Trash2} size={18} className="text-destructive" />
            </Button>
          ) : null}
        </PinnedBar>
      ) : null}
      </View>
      {confirmDialog}
    </Animated.View>
  );
}
