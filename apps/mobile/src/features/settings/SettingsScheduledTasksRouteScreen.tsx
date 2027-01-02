import { clockOptions } from "@t3tools/client-runtime/clock-format";
import {
  webhookSignatureIncomplete,
  webhookSignatureSummary,
  parseIntervalMinutes,
  scheduleDraftForTask,
  scheduleFromDraft,
} from "@t3tools/client-runtime/scheduled-task-schedule";
import {
  scheduledTaskList,
  scheduledTaskListProblem,
  scheduledTaskScheduleLine,
} from "@t3tools/client-runtime/scheduled-task-list";
import { scheduledTaskLastRun } from "@t3tools/client-runtime/scheduled-task-runs";
import { getMessages, msg, T, useGT, useLocale, useMessages, Var } from "gt-react-native";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { weekdayShortLabel } from "@t3tools/client-runtime/weekday-label";
import * as Dialog from "../../components/ui/Dialog";
import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope, AuthRelayReadScope } from "@t3tools/contracts/auth";
import {
  type EnvironmentId,
  trimAsciiWhitespace,
  type ScheduledTaskId,
} from "@t3tools/contracts/baseSchemas";
import { clampManagedRuntimeMode } from "@t3tools/contracts/managedPolicy";
import {
  type ScheduledTask,
  type ScheduledTaskThreadMode,
  type ScheduledTaskUpsertInput,
  MAX_WEBHOOK_DELIVERY_AGE_MINUTES,
  MAX_WEBHOOK_FILTERS,
  scheduledTaskThreadMode,
} from "@t3tools/contracts/scheduledTask";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  resolveReportedProviderEnabled,
} from "@t3tools/contracts/settings";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentsWithScope,
} from "../../state/session";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { DateTimePicker } from "@expo/ui/community/datetime-picker";
import {
  isAtomCommandInterrupted,
  atomCommandFailureMessage,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { resolvePastedPath } from "@t3tools/shared/path";
import {
  DEFAULT_WEBHOOK_PROMPT,
  emptyWebhookFilterDraft,
  parseMaxDeliveryAge,
  parseWebhookFilterDrafts,
  removeWebhookFilterDraft,
  WEBHOOK_FILTER_OPS,
  webhookFilterDraftsChanged,
  type WebhookFilterDraft,
  cannotInheritWebhookSettings,
} from "@t3tools/client-runtime/scheduled-task-webhook";
import { scheduledTaskDefaultModel } from "@t3tools/client-runtime/scheduled-task-model";
import {
  SCHEDULED_TASK_TEMPLATES,
  scheduledTaskGateScriptExample,
  type ScheduledTaskTemplate,
} from "@t3tools/client-runtime/scheduled-task-templates";
import { scheduledTaskWorktreeBaseRef } from "@t3tools/client-runtime/scheduled-task-worktree";
import {
  EMPTY_START_TIME,
  intervalFromLabel,
  startTimeError,
  startTimeHint,
} from "@t3tools/client-runtime/scheduled-task-start-time";
import {
  nextLocalHour,
  scheduleTimeZoneLabel,
} from "@t3tools/client-runtime/scheduled-task-time-zone";
import type { MessageResolver } from "../../i18n/messages";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  type StaticScreenProps,
  useFocusEffect,
  useIsFocused,
  useNavigation,
  usePreventRemove,
} from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { AppState, Platform, Pressable, TextInput as RNTextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Button } from "../../components/ui/Button";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import {
  EnvironmentMachineSymbol,
  ENVIRONMENT_MACHINE_SYMBOLS,
} from "../../components/EnvironmentMachineSymbol";
import { ListRow } from "../../components/ui/ListRow";
import { Menu } from "../../components/ui/Menu";
import type { ComposerEditorSelection } from "../../components/ComposerEditor";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { webhookAddress, webhookHoldNote } from "@t3tools/client-runtime/webhook-address";
import {
  SCHEDULED_TASK_SEND_MODE_COPY,
  SCHEDULED_TASK_SEND_MODES,
} from "@t3tools/client-runtime/scheduled-task-send-mode";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { usePreparedConnection } from "../../state/session";
import { buildModelOptions } from "../../lib/modelOptions";
import { withImplicitFastModeSelection } from "../../lib/providerOptions";
import { useProjects, useEnvironmentServerConfig } from "../../state/entities";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentQuery } from "../../state/query";
import { usePaginatedBranches } from "../../state/queries";
import { cloudLinkStateAtom } from "../../state/cloudLink";
import { serverEnvironment } from "../../state/server";
import { pushSettingsPage } from "./settings-navigation";
import { useAtomCommand } from "../../state/use-atom-command";
import { resolveNewTaskBranchLabel } from "../threads/new-task-context-presentation";
import { useVoiceInputController } from "../voice-input/useVoiceInputController";
import { ScheduledTaskPromptField } from "./components/ScheduledTaskPromptField";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";
import {
  changeDraftProject,
  editDraft,
  unbindDraftFromThread,
  type ScheduledTaskDraft as Draft,
} from "./scheduledTaskDraft";
import { settingsTargetsForProject } from "./settings-environment-filter.logic";
import {
  useScheduledTaskDestinationLabel,
  useScheduledTaskEditor,
  useScheduledTaskThread,
} from "./scheduled-task-editor";
import {
  discardScheduledTaskEditor,
  markScheduledTaskEditorSaved,
  rebaseScheduledTaskEditor,
  scheduledTaskEditorSessionAtom,
} from "./scheduled-task-editor-state";
import {
  formatNextScheduledTaskRun,
  formatScheduledTaskInterval,
} from "./scheduledTaskPresentation";

type ScheduledTaskRoutes = {
  SettingsScheduledTaskNew: undefined;
  SettingsScheduledTaskEdit: undefined;
  SettingsScheduledTaskModel: undefined;
  SettingsScheduledTaskBranch: undefined;
  SettingsScheduledTaskThread: undefined;
  SettingsScheduledTaskSignature: undefined;
};

const DAYS = [1, 2, 3, 4, 5, 6, 0].map((index) => ({ index }));

const DEFAULT_START_TIME = "09:00";

const THREAD_MODE_LABELS: Record<ScheduledTaskThreadMode, string> = {
  new_thread: msg("New thread each run"),
  continue: msg("One thread, same conversation"),
  fresh_session: msg("One thread, fresh session"),
};

function describeSchedule(
  task: ScheduledTask,
  timeZone: string | undefined,
  resolve: MessageResolver,
  locale: string,
): string {
  if (task.schedule.type === "webhook") return resolve(msg("On webhook"));
  if (task.schedule.type === "once") {
    const runAt = new Date(task.schedule.runAt);
    return resolve(
      msg`Once, ${{ date: formatRunAtDate(runAt) }} at ${{ time: formatRunAtTime(runAt) }}`,
    );
  }
  const zone = scheduleTimeZoneLabel(timeZone, task.nextRunAt);
  if (task.schedule.type === "interval") {
    const { everyMs, startTime } = task.schedule;
    const interval = formatScheduledTaskInterval(everyMs, resolve);
    return startTime === undefined
      ? interval
      : resolve(intervalFromLabel(interval, formatTime(startTime), zone));
  }
  const days = task.schedule.weekdays?.length
    ? repeatLabel(task.schedule.weekdays, resolve, locale)
    : resolve(msg("Every day"));
  const time = formatTime(task.schedule.timeOfDay);
  return zone === undefined
    ? resolve(msg`${{ days }} at ${{ time }}`)
    : resolve(msg`${{ days }} at ${{ time }} ${{ zone }}`);
}

// A stored wall time names no date or zone, so format it in UTC where nothing can shift it.
function formatTime(value: string): string {
  const [hours, minutes] = value.split(":").map(Number);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return value;
  return new Date(Date.UTC(2000, 0, 1, hours ?? 9, minutes ?? 0)).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
    ...clockOptions(),
  });
}

function formatRunAtDate(value: Date): string {
  return value.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
}

function formatRunAtTime(value: Date): string {
  return value.toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
    ...clockOptions(),
  });
}

function timeOfDayValue(value: Date): string {
  return `${String(value.getHours()).padStart(2, "0")}:${String(value.getMinutes()).padStart(2, "0")}`;
}

function timePickerValue(value: string): Date {
  const [hours, minutes] = value.split(":").map(Number);
  // Native pickers read local hours, and 2000-01-01 has no DST change in any zone, unlike today.
  const time = new Date(2000, 0, 1);
  time.setHours(
    Number.isInteger(hours) ? (hours ?? 9) : 9,
    Number.isInteger(minutes) ? (minutes ?? 0) : 0,
    0,
    0,
  );
  return time;
}

function isWeekdays(weekdays: ReadonlyArray<number>): boolean {
  const days = new Set(weekdays);
  return days.size === 5 && [1, 2, 3, 4, 5].every((day) => days.has(day));
}

function repeatLabel(
  weekdays: ReadonlyArray<number>,
  resolve: MessageResolver,
  locale: string,
): string {
  const days = new Set(weekdays);
  if (days.size === 7) return resolve(msg("Every day"));
  if (isWeekdays(weekdays)) return resolve(msg("Weekdays"));
  return (
    DAYS.filter((day) => days.has(day.index))
      .map((day) => weekdayShortLabel(day.index, locale))
      .join(", ") || resolve(msg("Choose days"))
  );
}

function FormField(props: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly keyboardType?: "decimal-pad" | "number-pad";
  readonly disabled?: boolean;
  readonly placeholder?: string;
  readonly borderTop?: boolean;
  /** For header names, templates and paths: the keyboard leaves the text as typed. */
  readonly verbatim?: boolean;
}) {
  return (
    <View
      className={
        props.borderTop ? "gap-2 border-t border-border-subtle px-4 py-3" : "gap-2 px-4 py-3"
      }
    >
      <Text className="text-sm text-foreground-muted">{props.label}</Text>
      <RNTextInput
        accessibilityLabel={props.label}
        value={props.value}
        readOnly={props.disabled}
        onChangeText={props.onChange}
        textAlignVertical="center"
        keyboardType={props.keyboardType}
        placeholder={props.placeholder}
        placeholderTextColorClassName="accent-foreground-muted"
        {...(props.verbatim
          ? { autoCapitalize: "none", autoCorrect: false, spellCheck: false }
          : {})}
        className="min-h-8 font-sans text-base text-foreground"
      />
    </View>
  );
}

function WebhookFilterRows(props: {
  readonly filters: ReadonlyArray<WebhookFilterDraft>;
  readonly disabled: boolean;
  readonly onChange: (
    update: (filters: ReadonlyArray<WebhookFilterDraft>) => ReadonlyArray<WebhookFilterDraft>,
  ) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const update = (id: WebhookFilterDraft["id"], patch: Partial<WebhookFilterDraft>) =>
    props.onChange((filters) =>
      filters.map((filter) => (filter.id === id ? { ...filter, ...patch } : filter)),
    );
  return (
    <>
      {props.filters.map((filter, index) => (
        <View key={filter.id}>
          <View className="flex-row items-center gap-3 border-t border-border-subtle px-4 pt-3">
            <Text className="min-w-0 flex-1 text-sm text-foreground-muted">
              <T>
                Filter <Var>{index + 1}</Var>
              </T>
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Remove filter ${{ number: index + 1 }}`}
              disabled={props.disabled}
              hitSlop={8}
              onPress={() =>
                props.onChange((filters) => removeWebhookFilterDraft(filters, filter.id))
              }
              className="active:opacity-70"
            >
              <SymbolView name="trash" size={16} tintColorClassName="accent-danger-foreground" />
            </Pressable>
          </View>
          <FormField
            label={gt({ context: "webhook payload field path" })`Path`}
            value={filter.path}
            placeholder="body.action"
            verbatim
            disabled={props.disabled}
            onChange={(path) => update(filter.id, { path })}
          />
          <SettingsSelectRow
            label={gt({ context: "noun, the comparison a webhook filter applies" })`Test`}
            value={m(WEBHOOK_FILTER_OPS.find((option) => option.op === filter.op)?.label ?? "")}
            actions={WEBHOOK_FILTER_OPS.map((option) => ({
              id: option.op,
              title: m(option.label),
              state: option.op === filter.op ? ("on" as const) : undefined,
            }))}
            onSelect={(id) => {
              const known = WEBHOOK_FILTER_OPS.find((option) => option.op === id);
              if (known) update(filter.id, { op: known.op });
            }}
          />
          {filter.op === "exists" ? null : (
            <FormField
              label={filter.op === "in" ? gt`Values, comma-separated` : gt`Value`}
              value={filter.value}
              // oxlint-disable-next-line t3code/no-untranslated-copy -- webhook action values
              placeholder={filter.op === "in" ? "opened, reopened" : "opened"}
              disabled={props.disabled}
              onChange={(value) => update(filter.id, { value })}
            />
          )}
        </View>
      ))}
      {props.filters.length < MAX_WEBHOOK_FILTERS ? (
        <Pressable
          accessibilityRole="button"
          disabled={props.disabled}
          onPress={() =>
            props.onChange((filters) =>
              filters.length < MAX_WEBHOOK_FILTERS
                ? [...filters, emptyWebhookFilterDraft()]
                : filters,
            )
          }
          className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3 active:opacity-70"
        >
          <Text textRole="body" className="min-w-0 flex-1 text-foreground">
            <T>Add filter</T>
          </Text>
          <SymbolView name="plus" size={16} tintColorClassName="accent-icon" />
        </Pressable>
      ) : null}
      {props.filters.length > 0 ? (
        <Text className="px-4 pb-3 text-sm text-foreground-muted">
          <T>
            Runs only when every filter matches. Other requests are logged as filtered. Separate “is
            one of” values with commas; a value can't contain a comma.
          </T>
        </Text>
      ) : null}
    </>
  );
}

function PickerRow(props: {
  readonly label: string;
  readonly value: string;
  readonly onPress: () => void;
  readonly disabled?: boolean;
  readonly borderTop?: boolean;
}) {
  const gt = useGT();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`${{ label: props.label }}, ${{ value: props.value }}`}
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      className={
        props.borderTop
          ? "min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3 active:opacity-70 disabled:opacity-50"
          : "min-h-14 flex-row items-center gap-3 px-4 py-3 active:opacity-70 disabled:opacity-50"
      }
    >
      <Text textRole="body" className="text-foreground">
        {props.label}
      </Text>
      <Text
        textRole="footnote"
        className="min-w-0 flex-1 text-right text-foreground-muted"
        numberOfLines={1}
      >
        {props.value}
      </Text>
      <SymbolView
        name="chevron.right"
        size={14}
        tintColorClassName="accent-chevron"
        type="monochrome"
      />
    </Pressable>
  );
}

/** Opens the task a link names, once its environment has listed its tasks. */
function LinkedTask(props: {
  readonly environmentId: EnvironmentId;
  readonly taskId: ScheduledTaskId;
  readonly onFound: (task: ScheduledTask | null) => void;
  readonly onFailed: (reason: string) => void;
}) {
  const { environmentId, taskId, onFound, onFailed } = props;
  const tasks = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );
  const found = tasks.data
    ? (tasks.data.tasks.find((entry) => entry.id === taskId) ?? null)
    : undefined;
  const { error } = tasks;
  const focused = useIsFocused();
  const opened = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Navigates once when the server's list arrives.
  useEffect(() => {
    // A form opened while the link waited keeps its draft; the task opens once that form closes.
    if (opened.current || !focused || (found === undefined && error === null)) return;
    opened.current = true;
    if (found !== undefined) onFound(found);
    else onFailed(error ?? "");
  }, [focused, found, error, onFound, onFailed]);
  return null;
}

export function SettingsScheduledTasksRouteScreen({
  route,
}: StaticScreenProps<
  { readonly environmentId?: EnvironmentId; readonly taskId?: ScheduledTaskId } | undefined
>) {
  const gt = useGT();
  const m = useMessages();
  const [now, setNow] = useState(Date.now);
  useFocusEffect(() => {
    const updateNow = () => setNow(Date.now());
    updateNow();
    const timer = setInterval(updateNow, 60_000);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") updateNow();
    });
    return () => {
      clearInterval(timer);
      subscription.remove();
    };
  });
  const { availableTargets, selectedTargets, selectedProjectKey, projectGroups } =
    useSettingsEnvironmentFilter();
  const selectedGroup = projectGroups.find((group) => group.key === selectedProjectKey);
  const visibleEnvironments = settingsTargetsForProject(
    selectedTargets,
    selectedProjectKey === null ? null : selectedGroup,
  );
  const { startEditor, resetEditor, draftForEnvironment } = useScheduledTaskEditor();
  const navigation = useNavigation<NativeStackNavigationProp<ScheduledTaskRoutes>>();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const edit = (environment: SettingsTarget, task: ScheduledTask) => {
    startEditor({
      environmentId: environment.environmentId,
      environmentLabel: environment.label,
      draft: editDraft(task),
    });
    navigation.navigate("SettingsScheduledTaskEdit");
  };
  const linkedTaskId = route.params?.taskId;
  // The link opens its task past the page's filter.
  const linkedEnvironment = availableTargets.find(
    (target) => target.environmentId === route.params?.environmentId,
  );
  const newTask = () => {
    if (visibleEnvironments.length === 0) return;
    resetEditor();
    navigation.navigate("SettingsScheduledTaskNew");
  };

  return (
    <SettingsScreen
      title={gt`Scheduled tasks`}
      actions={[
        {
          accessibilityLabel: gt`New task`,
          icon: "plus",
          disabled: visibleEnvironments.length === 0,
          onPress: newTask,
        },
      ]}
      menus={[environmentMenu]}
    >
      {linkedEnvironment && linkedTaskId ? (
        <LinkedTask
          key={`${linkedEnvironment.environmentId}:${linkedTaskId}`}
          environmentId={linkedEnvironment.environmentId}
          taskId={linkedTaskId}
          onFound={(task) => {
            navigation.setParams({ environmentId: undefined, taskId: undefined });
            if (task) edit(linkedEnvironment, task);
            else Dialog.alert(gt`This task no longer exists.`);
          }}
          onFailed={(reason) => {
            navigation.setParams({ environmentId: undefined, taskId: undefined });
            Dialog.alert(gt`Could not load scheduled tasks.`, reason);
          }}
        />
      ) : null}
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {visibleEnvironments.length > 0 ? (
          <TaskList
            environments={visibleEnvironments}
            now={now}
            projects={
              selectedProjectKey === null
                ? null
                : (selectedGroup?.members.map((member) => member.project) ?? [])
            }
            onEdit={edit}
            onUseTemplate={(environment, template) => {
              startEditor({
                environmentId: environment.environmentId,
                environmentLabel: environment.label,
                draft: {
                  ...draftForEnvironment(environment.environmentId),
                  title: m(template.title),
                  // English on purpose: the prompt is sent to the agent.
                  prompt: template.description,
                  schedule: scheduleDraftForTask(template),
                },
              });
              navigation.navigate("SettingsScheduledTaskNew");
            }}
          />
        ) : (
          <Text className="px-2 text-base text-foreground-muted">
            {availableTargets.length === 0
              ? gt`Connect an environment to view and create scheduled tasks.`
              : gt`No environments match these filters. Change the filter above.`}
          </Text>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

// The "New task" action and takeScheduledTaskNewLink clear the editor before
// this screen opens, so it starts from the default target.
export function SettingsScheduledTaskNewRouteScreen() {
  const gt = useGT();
  return <SettingsScheduledTaskEditorScreen title={gt`New scheduled task`} />;
}

export function SettingsScheduledTaskEditRouteScreen() {
  const gt = useGT();
  return <SettingsScheduledTaskEditorScreen title={gt`Edit scheduled task`} />;
}

function SettingsScheduledTaskEditorScreen({ title }: { readonly title: string }) {
  const gt = useGT();
  const {
    editor,
    voiceOwnerKey,
    readEditor,
    setEditor,
    hasChanges,
    saving,
    setSaving,
    draftForEnvironment,
  } = useScheduledTaskEditor();
  const { availableTargets } = useSettingsEnvironmentFilter();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  // Set once the save lands, so the removal guard lets the editor close.
  const saved = useRef(false);
  const ownerKey = editor ? `${voiceOwnerKey}:${editor.environmentId}` : null;
  const prompt = editor?.draft.prompt ?? "";
  const [selectionState, setSelectionState] = useState<{
    readonly ownerKey: string | null;
    readonly selection: ComposerEditorSelection;
  } | null>(null);
  const selection =
    selectionState?.ownerKey === ownerKey
      ? selectionState.selection
      : { start: prompt.length, end: prompt.length };
  const setSelection = (next: ComposerEditorSelection) =>
    setSelectionState({ ownerKey, selection: next });
  const setPrompt = (next: string) =>
    setEditor((current) =>
      current
        ? {
            ...current,
            draft: { ...current.draft, prompt: next },
          }
        : current,
    );
  const voiceInput = useVoiceInputController({
    ownerKey,
    label: editor?.draft.title.trim() || title,
    selection,
    readDraftMessage: () => {
      const current = readEditor();
      if (current?.environmentId !== editor?.environmentId) return null;
      return current?.draft.prompt ?? null;
    },
    onChangeSelection: setSelection,
    onChangeDraftMessage: (text) => {
      if (readEditor()?.environmentId === editor?.environmentId) setPrompt(text);
    },
    disabled: saving,
  });
  const discardDictation = voiceInput.discard;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the shared recorder must release this draft when its editor closes or changes environments
  useEffect(() => discardDictation, [discardDictation]);
  const preventRemove = hasChanges || saving || voiceInput.isBusy;
  usePreventRemove(preventRemove, ({ data }) => {
    if (saved.current) {
      navigation.dispatch(data.action);
      return;
    }
    if (saving) {
      Dialog.alert(gt`Saving task`, gt`Wait for the task to finish saving before leaving.`);
      return;
    }
    Dialog.alert(
      gt`Discard changes?`,
      gt`Your unsaved changes will be lost.`,
      [
        { text: gt`Keep editing`, style: "cancel" },
        {
          text: gt`Discard changes`,
          style: "destructive",
          onPress: () => {
            discardDictation();
            discardScheduledTaskEditor();
            navigation.dispatch(data.action);
          },
        },
      ],
      { cancelable: true },
    );
  });
  return (
    <SettingsScreen
      title={title}
      // Native Back pops before removal guards; a bar action lets the guard run first.
      guardBack={preventRemove}
    >
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {editor ? (
          <TaskForm
            key={editor.environmentId}
            environmentId={editor.environmentId}
            environmentLabel={
              availableTargets.find((target) => target.environmentId === editor.environmentId)
                ?.label ?? editor.environmentLabel
            }
            availableTargets={availableTargets}
            draft={editor.draft}
            saving={saving}
            setSaving={setSaving}
            dictationPending={voiceInput.blocksSubmission}
            promptField={
              <ScheduledTaskPromptField
                value={prompt}
                onChange={setPrompt}
                selection={selection}
                onChangeSelection={setSelection}
                disabled={saving}
                voiceInput={voiceInput}
              />
            }
            setDraft={(update) => {
              if (!saving)
                setEditor((current) =>
                  current ? { ...current, draft: update(current.draft) } : current,
                );
            }}
            setEnvironmentDraft={(update) => {
              if (!saving)
                setEditor((current) =>
                  current && current.environmentId === editor.environmentId
                    ? { ...current, draft: update(current.draft) }
                    : current,
                );
            }}
            onSaved={(task) => {
              if (navigation.isFocused()) {
                saved.current = true;
                markScheduledTaskEditorSaved();
                navigation.goBack();
                return;
              }
              if (readEditor() === null) return;
              // A covered editor now edits the task it created, so saving again does not create another.
              setEditor((current) =>
                current ? { ...current, draft: { ...current.draft, task } } : current,
              );
              markScheduledTaskEditorSaved();
            }}
            onChangeEnvironment={(target) => {
              setEditor((current) =>
                !current || target.environmentId === current.environmentId
                  ? current
                  : {
                      environmentId: target.environmentId,
                      environmentLabel: target.label,
                      draft: {
                        ...draftForEnvironment(target.environmentId),
                        title: current.draft.title,
                        prompt: current.draft.prompt,
                        schedule: current.draft.schedule,
                        enabled: current.draft.enabled,
                      },
                    },
              );
            }}
          />
        ) : (
          <Text className="px-2 text-base text-foreground-muted">
            {availableTargets.length === 0
              ? gt`Connect an environment to create a scheduled task.`
              : gt`No environments match the current filters. Change the filters to create a task.`}
          </Text>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function TaskForm({
  environmentId,
  environmentLabel,
  availableTargets,
  draft,
  saving,
  setSaving,
  dictationPending,
  promptField,
  setDraft,
  setEnvironmentDraft,
  onSaved,
  onChangeEnvironment,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly availableTargets: readonly SettingsTarget[];
  readonly draft: Draft;
  readonly saving: boolean;
  readonly setSaving: (saving: boolean) => void;
  readonly dictationPending: boolean;
  readonly promptField: ReactNode;
  readonly setDraft: (update: (current: Draft) => Draft) => void;
  readonly setEnvironmentDraft: (update: (current: Draft) => Draft) => void;
  readonly onSaved: (task: ScheduledTask) => void;
  readonly onChangeEnvironment: (target: SettingsTarget) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { readEditor } = useScheduledTaskEditor();
  const navigation = useNavigation<NativeStackNavigationProp<ScheduledTaskRoutes>>();
  const tasks = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );
  const updatedTask = tasks.data?.tasks.find((task) => task.id === draft.task?.id);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the draft lives in an atom shared with the picker routes, so a task update from the server is written there
  useEffect(() => {
    if (updatedTask) rebaseScheduledTaskEditor(environmentId, updatedTask);
  }, [environmentId, updatedTask]);
  // Pinned first. The chosen project stays listed after it is archived.
  const projects = useProjects()
    .filter(
      (project) =>
        project.environmentId === environmentId &&
        (project.archivedAt == null ||
          project.id === draft.projectId ||
          project.id === draft.task?.projectId),
    )
    .sort((left, right) => Number(right.pinnedAt != null) - Number(left.pinnedAt != null));
  const automaticBaseRef = draft.workspace === "worktree" && !trimAsciiWhitespace(draft.baseRef);
  const automaticBaseRefCwd = automaticBaseRef
    ? (projects.find((project) => project.id === draft.projectId)?.workspaceRoot ?? null)
    : null;
  const automaticBaseRefs = usePaginatedBranches({
    environmentId,
    cwd: automaticBaseRefCwd,
    query: "",
  });
  const worktreeBaseRef = scheduledTaskWorktreeBaseRef(draft.baseRef, automaticBaseRefs.refs);
  // Until the project's refs load, the automatic base would save as `main`. A failed lookup is retried.
  const automaticBaseRefLoading = automaticBaseRefCwd !== null && automaticBaseRefs.data === null;
  const config = useEnvironmentServerConfig(environmentId);
  const destinationLabel = useScheduledTaskDestinationLabel(environmentId, draft.threadId);
  const boundThread = useScheduledTaskThread(environmentId, draft.threadId);
  // Bound runs use the thread's current model, so the locked row shows that one.
  const shownSelection =
    draft.threadId === null ? draft.modelSelection : (boundThread?.modelSelection ?? null);
  // Includes hidden models so the row can name a task's model that was hidden later.
  const modelOptions = buildModelOptions(
    config,
    null,
    undefined,
    draft.projectId,
    shownSelection !== null,
  );
  // Existing webhook tasks keep the option so they can still switch to a timer.
  const webhookDenial = managedCapabilityDenial(config?.managedPolicy, "webhookTasks", m);
  const canOperate = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const upsert = useAtomCommand(serverEnvironment.upsertScheduledTask, {
    label: "scheduled task upsert",
    reportFailure: false,
  });
  const submissionPending = useRef(false);
  const [timePickerOpen, setTimePickerOpen] = useState(false);
  const [runAtPicker, setRunAtPicker] = useState<"date" | "time" | null>(null);
  const taskMissing =
    draft.task !== null &&
    tasks.data !== null &&
    !tasks.data.tasks.some((task) => task.id === draft.task?.id);
  const runAtZone = scheduleTimeZoneLabel(tasks.data?.timeZone);
  const startTimeLabel = draft.schedule.startTime
    ? `${formatTime(draft.schedule.startTime)}${runAtZone ? ` ${runAtZone}` : ""}`
    : gt({ context: "no start time is set" })`None`;
  const startTimeProblem = startTimeError(
    draft.schedule.startTime,
    parseIntervalMinutes(draft.schedule.intervalMinutes) * 60_000,
  );
  const setStartTime = (startTime: string) =>
    setDraft((current) => ({ ...current, schedule: { ...current.schedule, startTime } }));
  const environmentUnavailable = !availableTargets.some(
    (target) => target.environmentId === environmentId,
  );

  const failure = (title: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      void getMessages().then((resolveMessage) => {
        Dialog.alert(title, atomCommandFailureMessage(result, resolveMessage));
      });
    }
  };

  const offersOnce =
    config?.environment.capabilities.oneTimeSchedules === true ||
    draft.task?.schedule.type === "once";
  const offersStartTime = config?.environment.capabilities.intervalStartTimes === true;
  const offersThreadModes = config?.environment.capabilities.scheduledTaskThreadModes === true;
  const offersGateScripts = config?.environment.capabilities.scheduledTaskGateScripts === true;
  const save = async () => {
    const current = readEditor();
    if (!current || current.environmentId !== environmentId) return;
    const draft = current.draft;
    const base = appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.initial?.draft;
    if (
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      submissionPending.current ||
      saving ||
      dictationPending ||
      taskMissing ||
      environmentUnavailable ||
      automaticBaseRefLoading
    )
      return;
    const liveTask = tasks.data?.tasks.find((task) => task.id === draft.task?.id);
    const sendWebhookSettings = cannotInheritWebhookSettings(
      base?.schedule.mode,
      liveTask?.schedule.type,
    );
    const schedule = scheduleFromDraft(
      offersStartTime
        ? draft.schedule
        : // The hidden field can still hold a time picked for another environment.
          { ...draft.schedule, ...EMPTY_START_TIME },
      sendWebhookSettings,
      liveTask?.schedule.type === "webhook" ? liveTask.schedule.signature : undefined,
    );
    if (
      draft.schedule.mode === "webhook" &&
      parseMaxDeliveryAge(draft.schedule.maxDeliveryAgeMinutes) === undefined
    ) {
      Dialog.alert(
        gt`Invalid age limit`,
        gt`Enter whole minutes from 1 to ${{ max: MAX_WEBHOOK_DELIVERY_AGE_MINUTES }}, or leave it blank.`,
      );
      return;
    }
    if (webhookSignatureIncomplete(draft.schedule, liveTask?.webhook?.hasSecret === true)) {
      Dialog.alert(gt`Signing secret is required`, gt`Enter the signature header and secret.`);
      return;
    }
    if (draft.schedule.mode === "once" && !offersOnce) {
      Dialog.alert(
        gt`Once is not available here`,
        gt`This environment runs an older ${{ product: "T3 Code" }}. Update it to schedule a one-time task, or pick another schedule.`,
      );
      return;
    }
    if (
      draft.schedule.mode === "webhook" &&
      (sendWebhookSettings ||
        webhookFilterDraftsChanged(draft.schedule.savedFilters, draft.schedule.filters))
    ) {
      const parsedFilters = parseWebhookFilterDrafts(draft.schedule.filters, m);
      if ("error" in parsedFilters) {
        Dialog.alert(gt`Invalid filter`, parsedFilters.error);
        return;
      }
    }
    if (draft.schedule.mode === "webhook" && schedule === null) {
      Dialog.alert(
        gt`Invalid webhook settings`,
        gt`Each dedupe key must contain a valid request placeholder. The coalesce window must be whole seconds from 10 to 3600, or blank.`,
      );
      return;
    }
    if (
      !draft.title.trim() ||
      !draft.prompt.trim() ||
      !draft.projectId ||
      !draft.modelSelection ||
      !schedule ||
      (draft.workspace === "existing_worktree" && !draft.checkoutPath.trim())
    ) {
      Dialog.alert(
        gt`Incomplete task`,
        gt`Add a name, prompt, project, model, valid schedule, and checkout path if needed.`,
      );
      return;
    }
    if (!projects.some((project) => project.id === draft.projectId)) {
      Dialog.alert(gt`Project unavailable`, gt`Choose a project in this environment.`);
      return;
    }
    const input: ScheduledTaskUpsertInput = {
      ...(draft.task ? { id: draft.task.id, requireExisting: true } : {}),
      title: draft.title.trim(),
      prompt: draft.prompt.trim(),
      projectId: draft.projectId,
      modelSelection: withImplicitFastModeSelection(draft.modelSelection, config?.providers ?? []),
      schedule,
      enabled: draft.enabled,
      threadId: draft.threadId,
      // A thread bound elsewhere during the edit is not the user's to drop.
      ...(draft.threadId === null && base?.threadId != null ? { unbindThread: true } : {}),
      ...(offersThreadModes ? { threadMode: draft.threadMode } : {}),
      ...(draft.sendMode === (draft.task?.sendMode ?? "queue") ? {} : { sendMode: draft.sendMode }),
      workspaceStrategy:
        draft.workspace === "root"
          ? { type: "root" }
          : draft.workspace === "existing_worktree"
            ? { type: "existing_worktree", worktreePath: draft.checkoutPath.trim() }
            : {
                type: "worktree",
                baseRef: worktreeBaseRef,
                startFromOrigin: draft.startFromOrigin,
              },
      // Tasks have no mode picker; a mode above the administrator's ceiling is refused.
      runtimeMode:
        clampManagedRuntimeMode(config?.managedPolicy, draft.runtimeMode) ?? draft.runtimeMode,
      interactionMode: draft.task?.interactionMode ?? "default",
      ...(offersGateScripts ? { gateScript: draft.gateScript.trim() || null } : {}),
      creationSource: draft.task?.creationSource ?? "mobile",
    };
    submissionPending.current = true;
    setSaving(true);
    const result = await upsert({ environmentId, input });
    setSaving(false);
    submissionPending.current = false;
    if (result._tag === "Failure") {
      failure(gt`Could not save task`, result);
      return;
    }
    onSaved(result.value.task);
  };

  return (
    <View className="gap-5">
      <View
        className="gap-5"
        pointerEvents={saving ? "none" : "auto"}
        accessibilityElementsHidden={saving}
        importantForAccessibility={saving ? "no-hide-descendants" : "auto"}
      >
        {taskMissing ? (
          <Text className="px-1 text-base text-danger-foreground">
            <T>This task no longer exists.</T>
          </Text>
        ) : null}

        {environmentUnavailable ? (
          <Text className="px-1 text-base text-danger-foreground">
            <T>This environment is disconnected. Reconnect before saving.</T>
          </Text>
        ) : null}
        <SettingsSection>
          <SettingsSelectRow
            label={gt`Runs on`}
            value={environmentLabel}
            valueIcon={
              <EnvironmentMachineSymbol
                kind={resolveEnvironmentMachineKind(config)}
                size={18}
                tintColorClassName="accent-foreground-muted"
              />
            }
            actions={
              draft.task || saving || dictationPending
                ? []
                : availableTargets.map((target) => ({
                    id: target.environmentId,
                    title: target.label,
                    image:
                      ENVIRONMENT_MACHINE_SYMBOLS[
                        resolveEnvironmentMachineKind(target.serverConfig)
                      ],
                    state: target.environmentId === environmentId ? "on" : undefined,
                  }))
            }
            onSelect={(id) => {
              const target = availableTargets.find((entry) => entry.environmentId === id);
              if (target) onChangeEnvironment(target);
            }}
          />
        </SettingsSection>
        <SettingsSection title={gt({ context: "section heading for a scheduled task" })`Task`}>
          <FormField
            label={gt`Name`}
            disabled={saving}
            value={draft.title}
            placeholder={gt`Check for issues`}
            onChange={(title) => setDraft((current) => ({ ...current, title }))}
          />
          {promptField}
        </SettingsSection>

        <SettingsSection title={gt({ context: "section heading: project and model" })`Context`}>
          <SettingsSelectRow
            label={gt`Project`}
            value={
              projects.find((project) => project.id === draft.projectId)?.title ??
              (projects.length ? gt`Choose project` : gt`No projects available`)
            }
            actions={projects.map((project) => ({
              id: project.id,
              title: project.title,
              state: project.id === draft.projectId ? "on" : undefined,
            }))}
            onSelect={(id) => {
              const project = projects.find((item) => item.id === id);
              if (!project) return;
              setEnvironmentDraft((current) => {
                const selectedProvider = config?.providers.find(
                  (provider) => provider.instanceId === current.modelSelection?.instanceId,
                );
                const keepsExplicitModel =
                  current.modelSelectionIsExplicit &&
                  (current.modelSelection === null ||
                    !config?.settings ||
                    (selectedProvider
                      ? resolveReportedProviderEnabled(
                          config.settings,
                          project.id,
                          selectedProvider,
                        )
                      : resolveProjectProviderInstanceEnabled(
                          config.settings,
                          project.id,
                          current.modelSelection.instanceId,
                        )));
                return {
                  ...changeDraftProject(current, project.id),
                  modelSelection: keepsExplicitModel
                    ? current.modelSelection
                    : scheduledTaskDefaultModel(config, project),
                  modelSelectionIsExplicit: keepsExplicitModel,
                };
              });
            }}
          />
          <PickerRow
            label={gt`Model`}
            borderTop
            value={
              modelOptions.find(
                (option) =>
                  option.selection.instanceId === shownSelection?.instanceId &&
                  option.selection.model === shownSelection?.model,
              )?.label ??
              shownSelection?.model ??
              (modelOptions.length ? gt`Choose model` : gt`No models available`)
            }
            onPress={() => navigation.navigate("SettingsScheduledTaskModel")}
            // The saved selection only seeds new threads; bound runs ignore it.
            disabled={
              saving || dictationPending || environmentUnavailable || draft.threadId !== null
            }
          />
        </SettingsSection>

        {offersThreadModes || draft.threadMode !== "new_thread" ? (
          <SettingsSection
            title={gt`Destination`}
            footer={
              draft.threadMode === "new_thread"
                ? gt`Each run starts a new thread.`
                : draft.threadMode === "continue"
                  ? draft.threadId === null
                    ? gt`Runs continue one conversation. The first run starts the thread. Deleting it also deletes this task.`
                    : gt`Runs continue one conversation. Deleting it also deletes this task.`
                  : draft.threadId === null
                    ? gt`Runs share one thread, each in a fresh session without earlier runs' context. The first run starts the thread. Deleting it also deletes this task.`
                    : gt`Runs share one thread, each in a fresh session without earlier runs' context. Deleting it also deletes this task.`
            }
          >
            {offersThreadModes ? (
              <SettingsSelectRow
                label={gt`Runs go to`}
                value={m(THREAD_MODE_LABELS[draft.threadMode])}
                actions={(Object.keys(THREAD_MODE_LABELS) as ScheduledTaskThreadMode[]).map(
                  (mode) => ({
                    id: mode,
                    title: m(THREAD_MODE_LABELS[mode]),
                    state: draft.threadMode === mode ? "on" : undefined,
                  }),
                )}
                onSelect={(id) => {
                  if (id === "new_thread")
                    setDraft((current) => ({ ...unbindDraftFromThread(current), threadMode: id }));
                  else if (id === "continue" || id === "fresh_session")
                    setDraft((current) => ({ ...current, threadMode: id }));
                }}
              />
            ) : null}
            {draft.threadMode !== "new_thread" ? (
              <PickerRow
                label={gt`Thread`}
                borderTop={offersThreadModes}
                value={destinationLabel}
                onPress={() => navigation.navigate("SettingsScheduledTaskThread")}
                // Without thread modes there is no way back to a new thread each run, so stay read-only.
                disabled={
                  !offersThreadModes ||
                  !draft.projectId ||
                  saving ||
                  dictationPending ||
                  environmentUnavailable
                }
              />
            ) : null}
          </SettingsSection>
        ) : null}

        {draft.threadMode === "continue" &&
        config?.environment.capabilities.scheduledTaskSendMode === true ? (
          <SettingsSection
            title={gt`Thread`}
            footer={m(SCHEDULED_TASK_SEND_MODE_COPY[draft.sendMode].description)}
          >
            <SettingsSelectRow
              label={gt({ context: "how a scheduled task sends its prompt" })`Delivery`}
              value={m(SCHEDULED_TASK_SEND_MODE_COPY[draft.sendMode].label)}
              actions={
                saving || dictationPending
                  ? []
                  : SCHEDULED_TASK_SEND_MODES.map((mode) => ({
                      id: mode,
                      title: m(SCHEDULED_TASK_SEND_MODE_COPY[mode].label),
                      state: mode === draft.sendMode ? "on" : undefined,
                    }))
              }
              onSelect={(id) => {
                const mode = SCHEDULED_TASK_SEND_MODES.find((candidate) => candidate === id);
                if (mode) setDraft((current) => ({ ...current, sendMode: mode }));
              }}
            />
          </SettingsSection>
        ) : null}

        <SettingsSection title={gt`Workspace`}>
          <SettingsSelectRow
            label={gt`Run in`}
            value={
              draft.workspace === "worktree"
                ? gt`New worktree`
                : draft.workspace === "root"
                  ? gt`Project checkout`
                  : gt`Specific checkout`
            }
            actions={[
              {
                id: "worktree",
                title: gt`New worktree`,
                state: draft.workspace === "worktree" ? "on" : undefined,
              },
              {
                id: "root",
                title: gt`Project checkout`,
                state: draft.workspace === "root" ? "on" : undefined,
              },
              {
                id: "existing_worktree",
                title: gt`Specific checkout`,
                state: draft.workspace === "existing_worktree" ? "on" : undefined,
              },
            ]}
            onSelect={(id) => {
              if (id === "worktree" || id === "root" || id === "existing_worktree")
                setDraft((current) => ({ ...current, workspace: id }));
            }}
          />
          {draft.workspace === "worktree" ? (
            <PickerRow
              label={gt`Base branch`}
              value={resolveNewTaskBranchLabel(
                {
                  branchName: automaticBaseRefLoading ? null : worktreeBaseRef,
                  startFromOrigin: draft.startFromOrigin,
                  workspaceMode: "worktree",
                },
                m,
              )}
              borderTop
              disabled={!draft.projectId || saving || dictationPending || environmentUnavailable}
              onPress={() => navigation.navigate("SettingsScheduledTaskBranch")}
            />
          ) : null}
          {draft.workspace === "existing_worktree" ? (
            <FormField
              label={gt`Checkout path`}
              disabled={saving}
              value={draft.checkoutPath}
              borderTop
              onChange={(checkoutPath) =>
                setEnvironmentDraft((current) => ({
                  ...current,
                  checkoutPath: resolvePastedPath(current.checkoutPath, checkoutPath),
                }))
              }
            />
          ) : null}
        </SettingsSection>

        <SettingsSection title={gt({ context: "noun, section heading" })`Schedule`}>
          <View className="px-4 py-3">
            <SegmentedControl
              variant="card"
              options={[
                { value: "fixed_time", label: gt`At a time` },
                // Older servers reject one-time schedules on save.
                ...(offersOnce || draft.schedule.mode === "once"
                  ? [
                      {
                        value: "once" as const,
                        label: gt({ context: "one-time schedule option" })`Once`,
                      },
                    ]
                  : []),
                { value: "interval", label: gt`Interval` },
                ...(webhookDenial === undefined || draft.schedule.mode === "webhook"
                  ? [{ value: "webhook" as const, label: gt`On webhook` }]
                  : []),
              ]}
              selected={draft.schedule.mode}
              onSelect={(mode) => {
                setTimePickerOpen(false);
                setRunAtPicker(null);
                setDraft((current) => ({
                  ...current,
                  prompt:
                    mode === "webhook" && !current.prompt.trim()
                      ? DEFAULT_WEBHOOK_PROMPT
                      : current.prompt,
                  schedule: {
                    ...current.schedule,
                    mode,
                    runAt:
                      mode === "once" && !current.schedule.runAt
                        ? nextLocalHour(Date.now()).toISOString()
                        : current.schedule.runAt,
                  },
                }));
              }}
            />
          </View>
          {draft.schedule.mode === "fixed_time" ? (
            <>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  runAtZone
                    ? gt`Time, ${{ time: formatTime(draft.schedule.timeOfDay) }} ${{ zone: runAtZone }}`
                    : gt`Time, ${{ time: formatTime(draft.schedule.timeOfDay) }}`
                }
                onPress={() => setTimePickerOpen((open) => !open)}
                className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3 active:opacity-70"
              >
                <Text textRole="body" className="text-foreground">
                  {gt({ context: "time of day" })`Time`}
                </Text>
                <Text
                  textRole="footnote"
                  className="min-w-0 flex-1 text-right text-foreground-muted"
                >
                  {formatTime(draft.schedule.timeOfDay)}
                  {runAtZone ? ` ${runAtZone}` : ""}
                </Text>
                <SymbolView
                  name="chevron.right"
                  size={14}
                  tintColorClassName="accent-chevron"
                  type="monochrome"
                />
              </Pressable>
              {timePickerOpen ? (
                <DateTimePicker
                  value={timePickerValue(draft.schedule.timeOfDay)}
                  mode="time"
                  display={Platform.OS === "ios" ? "spinner" : "default"}
                  onDismiss={() => setTimePickerOpen(false)}
                  onValueChange={(_, selected) => {
                    if (Platform.OS === "android") setTimePickerOpen(false);
                    setDraft((current) => ({
                      ...current,
                      schedule: { ...current.schedule, timeOfDay: timeOfDayValue(selected) },
                    }));
                  }}
                />
              ) : null}
              <SettingsSelectRow
                label={gt({ context: "noun, which days a task repeats on" })`Repeat`}
                value={repeatLabel(draft.schedule.weekdays, m, locale)}
                borderTop
                actions={[
                  {
                    id: "every_day",
                    title: gt`Every day`,
                    state: draft.schedule.weekdays.length === 7 ? "on" : undefined,
                  },
                  {
                    id: "weekdays",
                    title: gt`Weekdays`,
                    state: isWeekdays(draft.schedule.weekdays) ? "on" : undefined,
                  },
                  ...DAYS.map((day) => ({
                    id: String(day.index),
                    title: weekdayShortLabel(day.index, locale),
                    attributes: { keepsMenuPresented: true },
                    state: draft.schedule.weekdays.includes(day.index)
                      ? ("on" as const)
                      : undefined,
                  })),
                ]}
                onSelect={(id) => {
                  setDraft((current) => {
                    const weekdays =
                      id === "every_day"
                        ? [0, 1, 2, 3, 4, 5, 6]
                        : id === "weekdays"
                          ? [1, 2, 3, 4, 5]
                          : (() => {
                              const day = DAYS.find((item) => String(item.index) === id);
                              if (!day) return current.schedule.weekdays;
                              return current.schedule.weekdays.includes(day.index)
                                ? current.schedule.weekdays.filter((index) => index !== day.index)
                                : [...current.schedule.weekdays, day.index].sort((a, b) => a - b);
                            })();
                    return { ...current, schedule: { ...current.schedule, weekdays } };
                  });
                }}
              />
            </>
          ) : draft.schedule.mode === "webhook" && webhookDenial !== undefined && draft.enabled ? (
            <Text className="border-t border-border-subtle px-4 py-3 text-sm text-foreground-muted">
              {gt`${{ reason: webhookDenial }} Switch the task to a timer, or turn it off, to save it.`}
            </Text>
          ) : draft.schedule.mode === "once" ? (
            (["date", "time"] as const).map((field) => {
              const runAt = new Date(draft.schedule.runAt);
              const label = field === "date" ? formatRunAtDate(runAt) : formatRunAtTime(runAt);
              return (
                <View key={field}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={
                      field === "date" ? gt`Date, ${{ date: label }}` : gt`Time, ${{ time: label }}`
                    }
                    onPress={() => setRunAtPicker((open) => (open === field ? null : field))}
                    className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3 active:opacity-70"
                  >
                    <Text textRole="body" className="text-foreground">
                      {field === "date" ? gt`Date` : gt({ context: "time of day" })`Time`}
                    </Text>
                    <Text
                      textRole="footnote"
                      className="min-w-0 flex-1 text-right text-foreground-muted"
                    >
                      {label}
                    </Text>
                    <SymbolView
                      name="chevron.right"
                      size={14}
                      tintColorClassName="accent-chevron"
                      type="monochrome"
                    />
                  </Pressable>
                  {runAtPicker === field ? (
                    <DateTimePicker
                      value={runAt}
                      mode={field}
                      display={Platform.OS === "ios" ? "spinner" : "default"}
                      onDismiss={() => setRunAtPicker(null)}
                      onValueChange={(_, selected) => {
                        // Android shows a dialog that closes on pick; iOS stays inline.
                        if (Platform.OS === "android") setRunAtPicker(null);
                        setDraft((current) => ({
                          ...current,
                          schedule: { ...current.schedule, runAt: selected.toISOString() },
                        }));
                      }}
                    />
                  ) : null}
                </View>
              );
            })
          ) : draft.schedule.mode === "webhook" ? (
            <>
              <WebhookScheduleDetails
                environmentId={environmentId}
                // Use the live row for rotated URLs; hide the URL once a loaded list no longer contains the task.
                task={
                  tasks.data
                    ? (tasks.data.tasks.find((task) => task.id === draft.task?.id) ?? null)
                    : draft.task
                }
                disabled={!canOperate || saving || environmentUnavailable}
              />
              <FormField
                label={gt`Skip requests older than (minutes)`}
                value={draft.schedule.maxDeliveryAgeMinutes}
                placeholder={gt`Run every request`}
                keyboardType="number-pad"
                disabled={saving}
                borderTop
                onChange={(maxDeliveryAgeMinutes) =>
                  setDraft((current) => ({
                    ...current,
                    schedule: { ...current.schedule, maxDeliveryAgeMinutes },
                  }))
                }
              />
              <WebhookFilterRows
                filters={draft.schedule.filters}
                disabled={saving}
                onChange={(update) =>
                  setDraft((current) => ({
                    ...current,
                    schedule: { ...current.schedule, filters: update(current.schedule.filters) },
                  }))
                }
              />
              <FormField
                label={gt`Duplicate request key`}
                value={draft.schedule.replayKey}
                placeholder="{{headers.delivery-id}}"
                verbatim
                disabled={saving}
                borderTop
                onChange={(replayKey) =>
                  setDraft((current) => ({
                    ...current,
                    schedule: { ...current.schedule, replayKey },
                  }))
                }
              />
              <Text className="px-4 pb-3 text-sm text-foreground-muted">
                <T>Requests with the same key run only once within 7 days.</T>
              </Text>
              <FormField
                label={gt`Coalesce key template`}
                value={draft.schedule.coalesceKey}
                placeholder="{{body.id}}"
                verbatim
                disabled={saving}
                borderTop
                onChange={(coalesceKey) =>
                  setDraft((current) => ({
                    ...current,
                    schedule: { ...current.schedule, coalesceKey },
                  }))
                }
              />
              <FormField
                label={gt`Coalesce window (seconds, 10–3600)`}
                value={draft.schedule.coalesceWindowSeconds}
                placeholder="120"
                keyboardType="number-pad"
                disabled={saving}
                borderTop
                onChange={(coalesceWindowSeconds) =>
                  setDraft((current) => ({
                    ...current,
                    schedule: { ...current.schedule, coalesceWindowSeconds },
                  }))
                }
              />
              <Text className="px-4 pb-3 text-sm text-foreground-muted">
                <T>
                  Coalescing runs the latest payload when the window from the first delivery closes.
                  Empty keys run normally.
                </T>
              </Text>
              <PickerRow
                label={gt`Signature`}
                value={webhookSignatureSummary(
                  draft.schedule,
                  tasks.data?.tasks.find((task) => task.id === draft.task?.id)?.webhook
                    ?.hasSecret === true,
                  m,
                )}
                disabled={saving}
                borderTop
                onPress={() => navigation.navigate("SettingsScheduledTaskSignature")}
              />
            </>
          ) : (
            <>
              <FormField
                label={gt`Minutes between runs`}
                value={draft.schedule.intervalMinutes}
                keyboardType="decimal-pad"
                disabled={saving}
                borderTop
                onChange={(intervalMinutes) =>
                  setDraft((current) => ({
                    ...current,
                    schedule: { ...current.schedule, intervalMinutes },
                  }))
                }
              />
              {!(parseIntervalMinutes(draft.schedule.intervalMinutes) >= 1) ? (
                <Text className="px-4 pb-3 text-sm text-danger-foreground">
                  <T>Intervals must be at least 1 minute. Update this interval before saving.</T>
                </Text>
              ) : draft.task?.schedule.type === "interval" &&
                draft.task.schedule.everyMs < 60_000 ? (
                <Text className="px-4 pb-3 text-sm text-foreground-muted">
                  <T>
                    This task previously ran more than once per minute. Saving requires an interval
                    of at least 1 minute.
                  </T>
                </Text>
              ) : null}
              {offersStartTime ? (
                <>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Start time, ${{ time: startTimeLabel }}`}
                    disabled={saving}
                    onPress={() => {
                      // The iOS spinner has no confirm step, so opening it picks the time it shows.
                      if (Platform.OS === "ios" && !draft.schedule.startTime) {
                        setStartTime(DEFAULT_START_TIME);
                      }
                      setTimePickerOpen((open) => !open);
                    }}
                    className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3 active:opacity-70"
                  >
                    <Text textRole="body" className="text-foreground">
                      {gt`Start time`}
                    </Text>
                    <Text
                      textRole="footnote"
                      className="min-w-0 flex-1 text-right text-foreground-muted"
                    >
                      {startTimeLabel}
                    </Text>
                    <SymbolView
                      name="chevron.right"
                      size={14}
                      tintColorClassName="accent-chevron"
                      type="monochrome"
                    />
                  </Pressable>
                  {timePickerOpen ? (
                    <DateTimePicker
                      value={timePickerValue(draft.schedule.startTime || DEFAULT_START_TIME)}
                      mode="time"
                      display={Platform.OS === "ios" ? "spinner" : "default"}
                      onDismiss={() => setTimePickerOpen(false)}
                      onValueChange={(_, selected) => {
                        if (Platform.OS === "android") setTimePickerOpen(false);
                        setStartTime(timeOfDayValue(selected));
                      }}
                    />
                  ) : null}
                  {draft.schedule.startTime ? (
                    <Pressable
                      accessibilityRole="button"
                      disabled={saving}
                      onPress={() => {
                        setTimePickerOpen(false);
                        setStartTime("");
                      }}
                      className="min-h-14 justify-center border-t border-border-subtle px-4 py-3 active:opacity-70"
                    >
                      <Text textRole="body" className="text-foreground">
                        {gt`Remove start time`}
                      </Text>
                    </Pressable>
                  ) : null}
                  <Text
                    className={
                      startTimeProblem === null
                        ? "px-4 pb-3 text-sm text-foreground-muted"
                        : "px-4 pb-3 text-sm text-danger-foreground"
                    }
                  >
                    {m(startTimeProblem ?? startTimeHint(draft.schedule.startTime))}
                  </Text>
                </>
              ) : null}
            </>
          )}
          {offersGateScripts && draft.schedule.mode !== "webhook" ? (
            <>
              <FormField
                label={gt`Gate script (optional)`}
                value={draft.gateScript}
                placeholder={scheduledTaskGateScriptExample(config.environment.platform.os)}
                verbatim
                disabled={saving}
                borderTop
                onChange={(gateScript) => setDraft((current) => ({ ...current, gateScript }))}
              />
              <Text className="px-4 pb-3 text-sm text-foreground-muted">
                <T>Runs before each scheduled run. The agent starts only if it exits 0.</T>
              </Text>
            </>
          ) : null}
          <View className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3">
            <Text textRole="body" className="min-w-0 flex-1 text-foreground">
              {gt({ context: "switch label, whether the task runs" })`Enabled`}
            </Text>
            <ThemedSwitch
              accessibilityLabel={gt`Task enabled`}
              value={draft.enabled}
              onValueChange={(enabled) => setDraft((current) => ({ ...current, enabled }))}
            />
          </View>
        </SettingsSection>
        {draft.schedule.mode === "fixed_time" ? (
          <Text className="px-2 text-sm text-foreground-muted">
            <T>Time uses the environment's time zone, which may differ from your phone's.</T>
          </Text>
        ) : null}
      </View>
      <Button
        tone="primary"
        fullWidth
        loading={saving}
        disabled={
          !canOperate ||
          dictationPending ||
          taskMissing ||
          environmentUnavailable ||
          automaticBaseRefLoading ||
          // The server refuses an enabled webhook task under this policy.
          (draft.enabled && draft.schedule.mode === "webhook" && webhookDenial !== undefined)
        }
        onPress={() => void save()}
        label={saving ? gt`Saving…` : draft.task ? gt`Save changes` : gt`Create task`}
      />
    </View>
  );
}

function WebhookScheduleDetails({
  environmentId,
  task,
  disabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask | null;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const [rotating, setRotating] = useState(false);
  const rotate = useAtomCommand(serverEnvironment.rotateScheduledTaskWebhookToken, {
    label: "scheduled task rotate webhook token",
    reportFailure: false,
  });
  const preparedConnection = usePreparedConnection(environmentId);
  const httpBaseUrl =
    preparedConnection._tag === "Some" ? preparedConnection.value.httpBaseUrl : null;
  const webhook = task?.schedule.type === "webhook" ? task.webhook : undefined;
  const resolved = webhook ? webhookAddress(webhook, httpBaseUrl, m) : null;
  const publicUrl = webhook?.url != null;
  const canReadLink = useEnvironmentScope(environmentId, AuthRelayReadScope);
  const link = useEnvironmentQuery(
    publicUrl && canReadLink ? cloudLinkStateAtom(environmentId) : null,
  ).data;
  const note = publicUrl
    ? m(webhookHoldNote(link === null ? undefined : (link.holdWebhooksWhileOffline ?? false)))
    : (resolved?.note ?? null);
  return (
    <View className="gap-2 border-t border-border-subtle px-4 py-3">
      <Text className="text-sm text-foreground-muted">
        {gt`The prompt can use ${{ body: "{{body.a.b}}" }}, ${{ headers: "{{headers.name}}" }}, ${{ query: "{{query.name}}" }}, ${{ wholeBody: "{{body}}" }} and ${{ request: "{{request}}" }}. The filled-in prompt is all the agent sees.`}
      </Text>
      {task === null || resolved === null ? (
        <Text className="text-sm text-foreground-muted">
          <T>Save the task to get its webhook URL.</T>
        </Text>
      ) : (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Copy webhook URL`}
            accessibilityHint={gt`Copies the URL to the clipboard`}
            disabled={!resolved.copyable}
            onPress={() => void tryCopyTextWithHaptic(resolved.address)}
            className="gap-1 active:opacity-70"
          >
            <Text textRole="body" className="text-foreground">
              {resolved.copyable ? gt`Webhook URL` : gt`Webhook path`}
            </Text>
            <Text className="text-sm text-foreground-muted" numberOfLines={2} selectable>
              {resolved.address}
            </Text>
          </Pressable>
          {note !== null ? <Text className="text-sm text-foreground-muted">{note}</Text> : null}
          {publicUrl ? (
            <Button
              label={gt`Change in Sharing & access`}
              tone="text"
              size="compact"
              onPress={() =>
                pushSettingsPage(navigation, "SettingsAccess", { scope: environmentId })
              }
            />
          ) : null}
          <Button
            label={rotating ? gt`Rotating…` : gt`Rotate URL`}
            tone="danger"
            disabled={disabled || rotating}
            onPress={() =>
              Dialog.alert(gt`Rotate URL?`, gt`The current URL stops working immediately.`, [
                { text: gt`Cancel`, style: "cancel" },
                {
                  text: gt({ context: "verb, replace the webhook URL" })`Rotate`,
                  style: "destructive",
                  onPress: () => {
                    setRotating(true);
                    void rotate({ environmentId, input: { id: task.id } }).then(async (result) => {
                      setRotating(false);
                      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
                        Dialog.alert(
                          gt`Could not rotate URL`,
                          atomCommandFailureMessage(result, await getMessages()),
                        );
                      }
                    });
                  },
                },
              ])
            }
            loading={rotating}
          />
        </>
      )}
    </View>
  );
}

/** Every task of the environments in the filter, each once. */
function TaskList({
  environments,
  now,
  projects,
  onEdit,
  onUseTemplate,
}: {
  readonly environments: readonly SettingsTarget[];
  readonly now: number;
  /** The selected project's checkouts; null lists every task. */
  readonly projects: Parameters<typeof scheduledTaskList>[2];
  readonly onEdit: (environment: SettingsTarget, task: ScheduledTask) => void;
  readonly onUseTemplate: (environment: SettingsTarget, template: ScheduledTaskTemplate) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const live = useAtomValue(
    serverEnvironment.scheduledTasksLiveAcross(
      JSON.stringify(environments.map((environment) => environment.environmentId)),
    ),
  );
  const { rows, failures, loading, empty } = scheduledTaskList(environments, live, projects);
  const permitted = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  // The form's environment picker moves an example elsewhere.
  const templateEnvironment = environments.find((entry) => permitted.has(entry.environmentId));
  return (
    <>
      <SettingsSection separated>
        {failures.map(({ environment, failure }) => (
          <ListRow
            key={`failed:${environment.environmentId}`}
            label={environment.label}
            problem={gt`Could not load tasks`}
            onPress={() => Dialog.alert(environment.label, scheduledTaskListProblem(failure, m))}
          />
        ))}
        {rows.map(({ environment, task, timeZone }) => (
          <TaskRow
            key={`${environment.environmentId}:${task.id}`}
            environmentId={environment.environmentId}
            environmentLabel={environments.length > 1 ? environment.label : null}
            task={task}
            timeZone={timeZone}
            now={now}
            onEdit={() => onEdit(environment, task)}
          />
        ))}
        {loading ? (
          <Text key="loading" className="p-4 text-base text-foreground-muted">
            <T>Loading tasks…</T>
          </Text>
        ) : rows.length === 0 && failures.length === 0 ? (
          <Text key="empty" className="p-4 text-base text-foreground-muted">
            {projects === null ? gt`No scheduled tasks yet.` : gt`No tasks in this project.`}
          </Text>
        ) : null}
      </SettingsSection>
      {empty && templateEnvironment !== undefined ? (
        <SettingsSection title={gt`Start from an example`} separated>
          {SCHEDULED_TASK_TEMPLATES.map((template) => (
            <ListRow
              key={template.id}
              label={m(template.title)}
              description={m(template.badge)}
              onPress={() => onUseTemplate(templateEnvironment, template)}
            />
          ))}
        </SettingsSection>
      ) : null}
    </>
  );
}

function TaskRow({
  environmentId,
  environmentLabel,
  task,
  timeZone,
  now,
  onEdit,
}: {
  readonly environmentId: EnvironmentId;
  /** Null while the list shows one environment, which leaves the line to the next run. */
  readonly environmentLabel: string | null;
  readonly task: ScheduledTask;
  readonly timeZone: string | undefined;
  readonly now: number;
  readonly onEdit: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const schedule = describeSchedule(task, timeZone, m, locale);
  const lastRun = scheduledTaskLastRun(task);
  const canOperate = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const setEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "scheduled task enabled",
    reportFailure: false,
  });
  const runNow = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "scheduled task run",
    reportFailure: false,
  });
  const remove = useAtomCommand(serverEnvironment.deleteScheduledTask, {
    label: "scheduled task delete",
    reportFailure: false,
  });
  const selectDetail = useSelectWorkspaceDetail();
  const navigation = useNavigation();
  const failure = (title: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      void getMessages().then((resolveMessage) => {
        Dialog.alert(title, atomCommandFailureMessage(result, resolveMessage));
      });
    }
  };

  const act = async (action: "run" | "toggle" | "delete") => {
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    const result =
      action === "run"
        ? await runNow({ environmentId, input: { id: task.id } })
        : action === "toggle"
          ? await setEnabled({ environmentId, input: { id: task.id, enabled: !task.enabled } })
          : await remove({ environmentId, input: { id: task.id } });
    failure(
      action === "run"
        ? gt`Could not run task`
        : action === "toggle"
          ? gt`Could not update task`
          : gt`Could not delete task`,
      result,
    );
  };

  return (
    <View className="flex-row items-start gap-1 px-4 py-3">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={[
          gt`Edit ${{ title: task.title }}`,
          ...(environmentLabel === null ? [] : [environmentLabel]),
          ...(lastRun === null ? [] : [m(lastRun.label)]),
        ].join(", ")}
        onPress={onEdit}
        className="min-w-0 flex-1 gap-1 active:opacity-70"
      >
        <View className="flex-row items-center gap-2">
          <Text textRole="body" className="min-w-0 flex-1 text-foreground" numberOfLines={1}>
            {task.title}
          </Text>
          {lastRun === null ? null : (
            <Text
              className={
                lastRun.failed
                  ? "shrink-0 text-sm text-danger-foreground"
                  : "shrink-0 text-sm text-foreground-muted"
              }
            >
              {m(lastRun.label)}
            </Text>
          )}
        </View>
        {environmentLabel !== null ? (
          <View className="flex-row gap-1">
            <Text className="shrink text-sm text-foreground-muted" numberOfLines={1}>
              {environmentLabel}
            </Text>
            <Text className="max-w-[85%] shrink-0 text-sm text-foreground-muted" numberOfLines={1}>
              {`· ${scheduledTaskScheduleLine(task, schedule, m)}`}
            </Text>
          </View>
        ) : (
          <Text className="text-sm text-foreground-muted" numberOfLines={1}>
            {task.blockedByPolicy ??
              (!task.enabled
                ? gt`${{ schedule }} · Paused`
                : task.nextRunAt
                  ? gt`${{ schedule }} · ${{ nextRun: formatNextScheduledTaskRun(task.nextRunAt, now, m) }}`
                  : schedule)}
          </Text>
        )}
      </Pressable>
      <Menu
        actions={[
          ...(lastRun?.error ? [{ id: "error", title: gt`Show last error` }] : []),
          ...(task.blockedByPolicy ? [{ id: "blocked", title: gt`Why it can't run` }] : []),
          { id: "edit", title: gt`Edit` },
          ...(task.threadId !== null && scheduledTaskThreadMode(task) !== "new_thread"
            ? [{ id: "thread", title: gt`Open thread` }]
            : []),
          {
            id: "toggle",
            title: task.enabled ? gt`Pause` : gt`Resume`,
            attributes: { disabled: !canOperate },
          },
          ...(task.schedule.type === "webhook"
            ? [{ id: "deliveries", title: gt`Deliveries` }]
            : [{ id: "run", title: gt`Run now`, attributes: { disabled: !canOperate } }]),
          {
            id: "delete",
            title: gt`Delete`,
            attributes: { destructive: true, disabled: !canOperate },
          },
        ]}
        onPressAction={({ nativeEvent }) => {
          const action = nativeEvent.event;
          if (action === "error") {
            Dialog.alert(gt`Last run failed`, lastRun?.error ?? "");
          } else if (action === "blocked") {
            Dialog.alert(task.title, task.blockedByPolicy);
          } else if (action === "deliveries") {
            navigation.navigate("SettingsScheduledTaskDeliveries", {
              environmentId,
              taskId: task.id,
            });
          } else if (action === "edit") {
            onEdit();
          } else if (action === "thread" && task.threadId !== null) {
            selectDetail({
              name: "Thread",
              params: {
                environmentId: String(environmentId),
                threadId: String(task.threadId),
              },
            });
          } else if (action === "delete") {
            Dialog.alert(gt`Delete task?`, task.title, [
              { text: gt`Cancel`, style: "cancel" },
              {
                text: gt`Delete`,
                style: "destructive",
                onPress: () => void act("delete"),
              },
            ]);
          } else if (action === "toggle" || action === "run") {
            void act(action);
          }
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Actions for ${{ title: task.title }}`}
          className="h-11 w-11 items-center justify-center"
        >
          <SymbolView
            name="ellipsis"
            size={18}
            tintColorClassName="accent-icon"
            type="monochrome"
          />
        </Pressable>
      </Menu>
    </View>
  );
}
