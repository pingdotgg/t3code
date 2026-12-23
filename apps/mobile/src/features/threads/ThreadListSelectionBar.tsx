import { useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  resolveThreadListSnoozeMenuSelection,
  resolveThreadListSnoozePresets,
} from "@t3tools/client-runtime/state/thread-list";
import type { SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import {
  areAllVisibleThreadsSelected,
  beginThreadSelectionDelete,
  enterThreadSelection,
  exitThreadSelection,
  finishThreadSelectionDelete,
  pruneThreadSelection,
  resolveBulkThreadActions,
  threadSelectionKey,
  toggleSelectAllThreads,
  toggleThreadSelection,
  type BulkThreadActionsPlan,
  type ThreadSelectionState,
} from "@t3tools/client-runtime/state/thread-selection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import * as Haptics from "expo-haptics";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useEffect, useState, type ReactNode } from "react";
import { Platform, Pressable, View } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { GlassSurface } from "../../components/ui/GlassSurface";
import { Menu } from "../../components/ui/Menu";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { useHardwareBack } from "../../lib/backHandler";
import { cn } from "../../lib/cn";
import { useStableCallback } from "../../lib/useStableCallback";
import { MOBILE_SHAPE } from "../../lib/designTokens";
import {
  DEFAULT_THREAD_ROW_PERMISSIONS,
  type ThreadRowPermissions,
} from "../../state/thread-row-permissions";
import { environmentThreadShells } from "../../state/threads";
import { useSuppressAndroidHomeFab } from "../home/FabScrollContext";
import {
  useHardwareKeyboardCommand,
  type HardwareKeyboardCommand,
} from "../keyboard/hardwareKeyboardCommands";
import { CustomSnoozeSheet } from "./CustomSnoozeSheet";
import {
  addThreadsToNewGroup,
  joinThreadGroup,
  removeThreadsFromGroup,
} from "./threadGroupActions";

export interface BulkThreadListHandlers {
  readonly settleThreads: (threads: ReadonlyArray<EnvironmentThreadShell>) => Promise<number>;
  readonly unsettleThreads: (threads: ReadonlyArray<EnvironmentThreadShell>) => Promise<number>;
  readonly snoozeThreads: (
    threads: ReadonlyArray<EnvironmentThreadShell>,
    snoozedUntil: string,
  ) => Promise<number>;
  readonly unsnoozeThreads: (threads: ReadonlyArray<EnvironmentThreadShell>) => Promise<number>;
  readonly pinThreads: (threads: ReadonlyArray<EnvironmentThreadShell>) => Promise<number>;
  readonly unpinThreads: (threads: ReadonlyArray<EnvironmentThreadShell>) => Promise<number>;
  readonly regenerateThreadTitles: (
    threads: ReadonlyArray<EnvironmentThreadShell>,
  ) => Promise<number>;
  readonly markThreadsUnread: (threads: ReadonlyArray<EnvironmentThreadShell>) => Promise<number>;
  readonly archiveThreads: (threads: ReadonlyArray<EnvironmentThreadShell>) => Promise<number>;
  readonly confirmDeleteThreads: (
    threads: ReadonlyArray<EnvironmentThreadShell>,
    onDeleted?: (deletedKeys: ReadonlySet<string>) => void,
    onSettled?: (deletedKeys: ReadonlySet<string>) => void,
  ) => void;
}

export interface ThreadListSelectionEnvironments {
  readonly settlementEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly pinningEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly titleRegenerationEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly snoozePresetsByEnvironmentId: ReadonlyMap<
    EnvironmentId,
    ReadonlyArray<SnoozePresetSetting> | undefined
  >;
}

export function useThreadListSelection(input: {
  readonly selection: ThreadSelectionState;
  readonly onSelectionChange: (
    next: ThreadSelectionState | ((current: ThreadSelectionState) => ThreadSelectionState),
  ) => void;
  readonly visibleThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly active: boolean;
  readonly now: string;
  readonly listEnvironments: ThreadListSelectionEnvironments;
  readonly rowPermissionsByEnvironmentId: ReadonlyMap<EnvironmentId, ThreadRowPermissions>;
  readonly resolvedSnoozePresets: ReadonlyMap<EnvironmentId, ReadonlyArray<SnoozePreset>>;
  readonly queuedThreadKeys: ReadonlySet<string>;
  readonly actions: BulkThreadListHandlers;
  readonly onBeforeEnterSelection?: () => void;
}): {
  readonly selectionMode: boolean;
  readonly selectedThreadKeys: ReadonlySet<string>;
  readonly startSelection: (thread?: EnvironmentThreadShell) => void;
  readonly toggleSelection: (thread: EnvironmentThreadShell) => void;
  readonly cancelSelection: () => void;
  readonly selectionBar: ReactNode;
} {
  const m = useMessages();

  const { active, selection, onSelectionChange } = input;
  const visibleKeys = input.visibleThreads.map(threadSelectionKey);
  const visibleKeySet = new Set(visibleKeys);
  const effectiveSelection = active
    ? pruneThreadSelection(selection, visibleKeySet)
    : selection.active
      ? exitThreadSelection()
      : selection;
  const selectionMode = effectiveSelection.active;
  const deleting = effectiveSelection.active && effectiveSelection.phase === "deleting";
  const selectedThreadKeys = effectiveSelection.active
    ? effectiveSelection.selectedKeys
    : EMPTY_KEY_SET;
  const selectedThreads = selectionMode
    ? input.visibleThreads.filter((thread) => selectedThreadKeys.has(threadSelectionKey(thread)))
    : EMPTY_THREADS;
  const allVisibleSelected = areAllVisibleThreadsSelected(effectiveSelection, visibleKeys);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists selection pruning to parent-owned state when threads leave the visible list (e.g. shelf collapse)
  useEffect(() => {
    if (!active || effectiveSelection === selection) return;
    onSelectionChange((current) => pruneThreadSelection(current, visibleKeySet));
  }, [active, effectiveSelection, onSelectionChange, selection, visibleKeySet]);

  const plan = resolveBulkThreadActions({
    threads: selectedThreads,
    now: input.now,
    settlementEnvironmentIds: input.listEnvironments.settlementEnvironmentIds,
    snoozeEnvironmentIds: input.listEnvironments.snoozeEnvironmentIds,
    pinningEnvironmentIds: input.listEnvironments.pinningEnvironmentIds,
    titleRegenerationEnvironmentIds: input.listEnvironments.titleRegenerationEnvironmentIds,
    canOperateEnvironment: (environmentId) =>
      (input.rowPermissionsByEnvironmentId.get(environmentId) ?? DEFAULT_THREAD_ROW_PERMISSIONS)
        .canOperateThread,
    isTriageAllowed: (environmentId) => {
      const permissions =
        input.rowPermissionsByEnvironmentId.get(environmentId) ?? DEFAULT_THREAD_ROW_PERMISSIONS;
      return permissions.canOperateThread || permissions.triageOnly;
    },
    queuedThreadKeys: input.queuedThreadKeys,
  });

  const cancelSelection = useStableCallback(() => {
    if (deleting) return;
    input.onSelectionChange(exitThreadSelection());
  });
  const startSelection = useStableCallback((thread?: EnvironmentThreadShell) => {
    if (deleting) return;
    input.onBeforeEnterSelection?.();
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    input.onSelectionChange(
      enterThreadSelection(thread === undefined ? undefined : threadSelectionKey(thread)),
    );
  });
  const toggleSelection = useStableCallback((thread: EnvironmentThreadShell) => {
    if (!selectionMode || deleting) return;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    input.onSelectionChange((current) =>
      toggleThreadSelection(
        pruneThreadSelection(current, visibleKeySet),
        threadSelectionKey(thread),
      ),
    );
  });
  const toggleSelectAll = useStableCallback(() => {
    if (!selectionMode || deleting) return;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    input.onSelectionChange((current) => toggleSelectAllThreads(current, visibleKeys));
  });
  const finishDelete = useStableCallback((deletedKeys: ReadonlySet<string>) => {
    input.onSelectionChange((current) =>
      finishThreadSelectionDelete(current, deletedKeys, visibleKeySet),
    );
  });

  useSuppressAndroidHomeFab(selectionMode);
  useHardwareBack(selectionMode && input.active && !deleting, () => {
    cancelSelection();
    return true;
  });
  const handleDismissSelectionCommand = useStableCallback(() => {
    if (!selectionMode || !input.active || deleting) return false;
    cancelSelection();
    return true;
  });
  useHardwareKeyboardCommand(
    selectionMode && input.active && !deleting ? SELECTION_DISMISS_COMMANDS : NO_HARDWARE_COMMANDS,
    handleDismissSelectionCommand,
  );

  const snoozeEnvironmentId = plan.snooze[0]?.environmentId;
  const snoozePresetSettings =
    snoozeEnvironmentId === undefined
      ? undefined
      : input.listEnvironments.snoozePresetsByEnvironmentId.get(snoozeEnvironmentId);
  const snoozePresets =
    snoozeEnvironmentId === undefined
      ? EMPTY_PRESETS
      : (input.resolvedSnoozePresets.get(snoozeEnvironmentId) ??
        resolveThreadListSnoozePresets(
          { secondary: "snooze", now: input.now, presets: snoozePresetSettings },
          m,
        ));

  const handleSettle = () => {
    if (deleting || plan.settle.length === 0) return;
    cancelSelection();
    void input.actions.settleThreads(plan.settle);
  };
  const handleUnsettle = () => {
    if (deleting || plan.unsettle.length === 0) return;
    cancelSelection();
    void input.actions.unsettleThreads(plan.unsettle);
  };
  const handleSnooze = (snoozedUntil: string) => {
    if (deleting || plan.snooze.length === 0) return;
    cancelSelection();
    void input.actions.snoozeThreads(plan.snooze, snoozedUntil);
  };
  const handleUnsnooze = () => {
    if (deleting || plan.unsnooze.length === 0) return;
    cancelSelection();
    void input.actions.unsnoozeThreads(plan.unsnooze);
  };
  const handlePin = () => {
    if (deleting || plan.pin.length === 0) return;
    cancelSelection();
    void input.actions.pinThreads(plan.pin);
  };
  const handleUnpin = () => {
    if (deleting || plan.unpin.length === 0) return;
    cancelSelection();
    void input.actions.unpinThreads(plan.unpin);
  };
  const handleRegenerateTitles = () => {
    if (deleting || plan.regenerateTitle.length === 0) return;
    cancelSelection();
    void input.actions.regenerateThreadTitles(plan.regenerateTitle);
  };
  const handleMarkUnread = () => {
    if (deleting || plan.markUnread.length === 0) return;
    cancelSelection();
    void input.actions.markThreadsUnread(plan.markUnread);
  };
  const groupThreads = selectedThreads.every(
    (thread) => input.rowPermissionsByEnvironmentId.get(thread.environmentId)?.canGroupThreads,
  )
    ? selectedThreads
    : EMPTY_THREADS;
  const handleGroup = (event: string) => {
    if (deleting || groupThreads.length === 0) return;
    cancelSelection();
    if (event === "group:new") addThreadsToNewGroup(groupThreads, m);
    else if (event === "group:remove") removeThreadsFromGroup(groupThreads, m);
    else joinThreadGroup(groupThreads, event.slice("group:join:".length), m);
  };
  const handleArchive = () => {
    if (deleting || plan.archive.length === 0) return;
    cancelSelection();
    void input.actions.archiveThreads(plan.archive);
  };
  const handleDelete = () => {
    if (deleting || plan.delete.length === 0) return;
    input.onSelectionChange((current) => beginThreadSelectionDelete(current));
    input.actions.confirmDeleteThreads(plan.delete, undefined, finishDelete);
  };

  const selectionBar = selectionMode ? (
    <ThreadListSelectionBar
      plan={plan}
      groupThreads={groupThreads}
      selectedCount={selectedThreads.length}
      visibleCount={input.visibleThreads.length}
      allVisibleSelected={allVisibleSelected}
      busy={deleting}
      snoozePresets={snoozePresets}
      snoozePresetSettings={snoozePresetSettings}
      onCancel={cancelSelection}
      onToggleSelectAll={toggleSelectAll}
      onSettle={handleSettle}
      onUnsettle={handleUnsettle}
      onSnooze={handleSnooze}
      onUnsnooze={handleUnsnooze}
      onPin={handlePin}
      onUnpin={handleUnpin}
      onRegenerateTitles={handleRegenerateTitles}
      onMarkUnread={handleMarkUnread}
      onGroup={handleGroup}
      onArchive={handleArchive}
      onDelete={handleDelete}
    />
  ) : null;

  return {
    selectionMode,
    selectedThreadKeys,
    startSelection,
    toggleSelection,
    cancelSelection,
    selectionBar,
  };
}

const EMPTY_KEY_SET: ReadonlySet<string> = new Set();
const EMPTY_THREADS: ReadonlyArray<EnvironmentThreadShell> = [];
const EMPTY_PRESETS: ReadonlyArray<SnoozePreset> = [];
const SELECTION_DISMISS_COMMANDS: ReadonlyArray<HardwareKeyboardCommand> = [
  "back",
  "paletteDismiss",
];
const NO_HARDWARE_COMMANDS: ReadonlyArray<HardwareKeyboardCommand> = [];

function ThreadListSelectionBar(props: {
  readonly plan: BulkThreadActionsPlan;
  /** The selected threads, or none when a machine among them can't group threads. */
  readonly groupThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly selectedCount: number;
  readonly visibleCount: number;
  readonly allVisibleSelected: boolean;
  readonly busy: boolean;
  readonly snoozePresets: ReadonlyArray<SnoozePreset>;
  readonly snoozePresetSettings: ReadonlyArray<SnoozePresetSetting> | undefined;
  readonly onCancel: () => void;
  readonly onToggleSelectAll: () => void;
  readonly onSettle: () => void;
  readonly onUnsettle: () => void;
  readonly onSnooze: (snoozedUntil: string) => void;
  readonly onUnsnooze: () => void;
  readonly onPin: () => void;
  readonly onUnpin: () => void;
  readonly onRegenerateTitles: () => void;
  readonly onMarkUnread: () => void;
  readonly onGroup: (event: string) => void;
  readonly onArchive: () => void;
  readonly onDelete: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const { colorScheme } = useControlTheme();
  const [customSnoozeOpen, setCustomSnoozeOpen] = useState(false);
  const { plan, groupThreads, selectedCount, busy } = props;
  const joinableGroups = useAtomValue(environmentThreadShells.listedThreadGroupsAtom).filter(
    (group) => groupThreads.some((thread) => thread.group?.id !== group.id),
  );
  const grouped = groupThreads.some((thread) => thread.group);
  const groupTitle = grouped
    ? gt({ context: "submenu, moves a thread into another thread group" })`Move to group`
    : gt({ context: "submenu, adds a thread to a thread group" })`Add to group`;
  const borderRadius = Platform.OS === "ios" ? 24 : MOBILE_SHAPE.toast;

  const isSubset = (targetCount: number) =>
    selectedCount > 0 && targetCount > 0 && targetCount < selectedCount;

  const snoozePresetActions: MenuAction[] = [
    ...props.snoozePresets.map((preset) => ({
      id: `snooze:${preset.id}`,
      title: preset.label,
      subtitle: preset.whenLabel,
    })),
    { id: "snooze:custom", title: gt({ context: "custom snooze time" })`Custom…` },
  ];

  const handleSnoozeEvent = (event: string) => {
    if (event === "snooze:custom") {
      setCustomSnoozeOpen(true);
      return;
    }
    const selection = resolveThreadListSnoozeMenuSelection({
      event,
      displayedPresets: props.snoozePresets,
      now: new Date(),
      presets: props.snoozePresetSettings,
      resolve: m,
    });
    if (selection._tag === "selected") {
      props.onSnooze(selection.preset.snoozedUntil);
    } else if (selection._tag === "expired") {
      Dialog.alert(
        gt`Could not snooze thread`,
        gt`That snooze time has passed. Choose another time.`,
      );
    }
  };

  const settleLabel = isSubset(plan.settle.length)
    ? gt`Settle (${{ count: plan.settle.length }})`
    : gt({ context: "verb, thread action" })`Settle`;
  const unsettleLabel = isSubset(plan.unsettle.length)
    ? gt`Un-settle (${{ count: plan.unsettle.length }})`
    : gt({ context: "verb, thread action" })`Un-settle`;
  const archiveLabel = isSubset(plan.archive.length)
    ? gt`Archive (${{ count: plan.archive.length }})`
    : gt({ context: "verb, thread action" })`Archive`;
  const snoozeLabel = isSubset(plan.snooze.length)
    ? gt`Snooze (${{ count: plan.snooze.length }})`
    : gt({ context: "verb, thread action" })`Snooze`;
  const wakeLabel = isSubset(plan.unsnooze.length)
    ? gt`Wake (${{ count: plan.unsnooze.length }})`
    : gt({ context: "verb, thread action" })`Wake`;
  const pinLabel = isSubset(plan.pin.length)
    ? gt`Pin (${{ count: plan.pin.length }})`
    : gt({ context: "verb, thread action" })`Pin`;
  const unpinLabel = isSubset(plan.unpin.length)
    ? gt`Unpin (${{ count: plan.unpin.length }})`
    : gt({ context: "verb, thread action" })`Unpin`;
  const regenerateTitlesLabel = isSubset(plan.regenerateTitle.length)
    ? gt`Regenerate titles (${{ count: plan.regenerateTitle.length }})`
    : gt`Regenerate titles`;
  const markUnreadLabel = isSubset(plan.markUnread.length)
    ? gt`Mark unread (${{ count: plan.markUnread.length }})`
    : gt`Mark unread`;
  const deleteLabel = isSubset(plan.delete.length)
    ? gt`Delete (${{ count: plan.delete.length }})`
    : gt({ context: "verb, thread action" })`Delete`;

  const primaryMeta: {
    readonly label: string;
    readonly icon: AppSymbolName;
    readonly disabled: boolean;
    readonly onPress: () => void;
  } =
    plan.primaryAction === "unsettle"
      ? {
          label: unsettleLabel,
          icon: "arrow.uturn.backward",
          disabled: busy || plan.unsettle.length === 0,
          onPress: props.onUnsettle,
        }
      : plan.primaryAction === "archive"
        ? {
            label: archiveLabel,
            icon: "archivebox",
            disabled: busy || plan.archive.length === 0,
            onPress: props.onArchive,
          }
        : {
            label: settleLabel,
            icon: "checkmark",
            disabled: busy || plan.settle.length === 0,
            onPress: props.onSettle,
          };

  const secondaryIsWake = plan.secondaryAction === "unsnooze";
  const snoozeEnabled = !busy && plan.snooze.length > 0;
  const secondaryLabel = secondaryIsWake ? wakeLabel : snoozeLabel;

  const moreMenuActions: MenuAction[] = [
    ...(plan.primaryAction !== "unsettle" && plan.unsettle.length > 0
      ? [{ id: "unsettle", title: unsettleLabel, image: "arrow.uturn.backward" }]
      : []),
    ...(!secondaryIsWake && plan.unsnooze.length > 0
      ? [{ id: "unsnooze", title: wakeLabel, image: "clock" }]
      : []),
    ...(secondaryIsWake && plan.snooze.length > 0
      ? [
          {
            id: "snooze",
            title: snoozeLabel,
            image: "clock",
            subactions: snoozePresetActions,
          },
        ]
      : []),
    ...(plan.pin.length > 0 ? [{ id: "pin", title: pinLabel, image: "pin" }] : []),
    ...(plan.unpin.length > 0 ? [{ id: "unpin", title: unpinLabel, image: "pin.slash" }] : []),
    ...(plan.regenerateTitle.length > 0
      ? [{ id: "regenerate-title", title: regenerateTitlesLabel, image: "arrow.clockwise" }]
      : []),
    ...(plan.markUnread.length > 0
      ? [{ id: "mark-unread", title: markUnreadLabel, image: "envelope.badge" }]
      : []),
    ...(groupThreads.length === 0
      ? []
      : joinableGroups.length === 0
        ? [{ id: "group:new", title: `${groupTitle}…`, image: "list.bullet.indent" }]
        : [
            {
              id: "group-menu",
              title: groupTitle,
              image: "list.bullet.indent",
              subactions: [
                ...joinableGroups.map(({ id, name }) => ({ id: `group:join:${id}`, title: name })),
                { id: "group:new", title: gt`New group…`, image: "plus" },
              ],
            },
          ]),
    ...(grouped ? [{ id: "group:remove", title: gt`Remove from group`, image: "minus" }] : []),
    ...(plan.primaryAction !== "archive" && plan.archive.length > 0
      ? [{ id: "archive", title: archiveLabel, image: "archivebox" }]
      : []),
    ...(plan.delete.length > 0
      ? [
          {
            id: "delete",
            title: deleteLabel,
            image: "trash",
            attributes: { destructive: true },
          },
        ]
      : []),
  ];

  const handleMoreAction = ({
    nativeEvent,
  }: {
    readonly nativeEvent: { readonly event: string };
  }) => {
    const event = nativeEvent.event;
    if (event === "unsettle") props.onUnsettle();
    else if (event === "unsnooze") props.onUnsnooze();
    else if (event === "pin") props.onPin();
    else if (event === "unpin") props.onUnpin();
    else if (event === "regenerate-title") props.onRegenerateTitles();
    else if (event === "mark-unread") props.onMarkUnread();
    else if (event === "archive") props.onArchive();
    else if (event === "delete") props.onDelete();
    else if (event.startsWith("group:")) props.onGroup(event);
    else if (event.startsWith("snooze:")) handleSnoozeEvent(event);
  };

  const countLabel =
    selectedCount === 0
      ? gt`Select threads`
      : gt`${plural(
          { count: selectedCount },
          {
            one: part`${{ count: selectedCount }} selected`,
            other: part`${{ count: selectedCount }} selected`,
          },
        )}`;

  const secondaryButtonFace = (enabled: boolean) => (
    <View
      className={cn(
        "min-h-[44px] flex-row items-center justify-center gap-1.5 rounded-full px-3.5",
        enabled ? "border border-secondary-border bg-secondary" : "bg-subtle-strong",
      )}
    >
      <SymbolView
        name="clock"
        size={15}
        tintColorClassName={enabled ? "accent-secondary-foreground" : "accent-foreground-muted"}
        type="monochrome"
        weight="semibold"
      />
      <AppText
        textRole="footnote"
        numberOfLines={1}
        className={cn(
          "min-w-0 shrink font-t3-medium",
          enabled ? "text-secondary-foreground" : "text-foreground-muted",
        )}
      >
        {secondaryLabel}
      </AppText>
    </View>
  );

  const moreButtonFace = (enabled: boolean) => (
    <View
      className={cn(
        "h-[44px] w-[44px] items-center justify-center rounded-full",
        enabled ? "border border-secondary-border bg-secondary" : "bg-subtle-strong",
      )}
    >
      <SymbolView
        name="ellipsis"
        size={18}
        tintColorClassName={enabled ? "accent-secondary-foreground" : "accent-foreground-muted"}
        type="monochrome"
        weight="semibold"
      />
    </View>
  );

  const surface = (
    <GlassSurface
      chrome={Platform.OS === "ios" && colorScheme === "dark" ? "none" : undefined}
      tintColor={Platform.OS === "ios" ? null : undefined}
      className={Platform.OS === "ios" ? "bg-transparent" : undefined}
      style={{ borderRadius }}
    >
      <View className="px-3 pb-3 pt-2">
        <View className="flex-row items-center gap-2">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Cancel selection`}
            accessibilityState={{ disabled: busy }}
            disabled={busy}
            hitSlop={4}
            onPress={props.onCancel}
            className="h-10 w-10 items-center justify-center rounded-full active:bg-subtle"
            style={{ opacity: busy ? 0.45 : 1 }}
          >
            <SymbolView
              name="xmark"
              size={16}
              tintColorClassName="accent-icon"
              type="monochrome"
              weight="semibold"
            />
          </Pressable>
          <View className="min-w-0 flex-1" accessibilityLiveRegion="polite">
            <AppText
              textRole="footnote"
              numberOfLines={1}
              className="font-t3-semibold text-foreground"
            >
              {countLabel}
            </AppText>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={props.allVisibleSelected ? gt`Deselect all` : gt`Select all`}
            accessibilityState={{ disabled: busy || props.visibleCount === 0 }}
            disabled={busy || props.visibleCount === 0}
            hitSlop={4}
            onPress={props.onToggleSelectAll}
            className="min-h-10 items-center justify-center rounded-full px-2.5 active:bg-subtle"
            style={{ opacity: busy || props.visibleCount === 0 ? 0.45 : 1 }}
          >
            <AppText
              textRole="footnote"
              numberOfLines={1}
              className="font-t3-medium text-primary-text"
            >
              {props.allVisibleSelected ? gt`Deselect all` : gt`Select all`}
            </AppText>
          </Pressable>
        </View>
        <View className="mb-2.5 mt-1 h-px bg-border-subtle" />
        <View className="flex-row items-center gap-2">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={primaryMeta.label}
            accessibilityState={{ disabled: primaryMeta.disabled }}
            disabled={primaryMeta.disabled}
            onPress={primaryMeta.onPress}
            className={cn(
              "min-h-[44px] flex-1 flex-row items-center justify-center gap-1.5 rounded-full px-3.5 active:opacity-75",
              primaryMeta.disabled ? "bg-subtle-strong" : "bg-primary",
            )}
          >
            <SymbolView
              name={primaryMeta.icon}
              size={15}
              tintColorClassName={
                primaryMeta.disabled ? "accent-foreground-muted" : "accent-primary-foreground"
              }
              type="monochrome"
              weight="semibold"
            />
            <AppText
              textRole="footnote"
              numberOfLines={1}
              className={cn(
                "min-w-0 shrink font-t3-medium",
                primaryMeta.disabled ? "text-foreground-muted" : "text-primary-foreground",
              )}
            >
              {primaryMeta.label}
            </AppText>
          </Pressable>

          {secondaryIsWake ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={secondaryLabel}
              accessibilityState={{ disabled: busy || plan.unsnooze.length === 0 }}
              disabled={busy || plan.unsnooze.length === 0}
              onPress={props.onUnsnooze}
              className="flex-1 active:opacity-75"
            >
              {secondaryButtonFace(!busy && plan.unsnooze.length > 0)}
            </Pressable>
          ) : snoozeEnabled ? (
            <Menu
              accessibilityLabel={secondaryLabel}
              title={gt`Snooze until`}
              actions={snoozePresetActions}
              onPressAction={({ nativeEvent }) => handleSnoozeEvent(nativeEvent.event)}
              style={{ flex: 1 }}
            >
              {secondaryButtonFace(true)}
            </Menu>
          ) : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={secondaryLabel}
              accessibilityState={{ disabled: true }}
              disabled
              className="flex-1"
            >
              {secondaryButtonFace(false)}
            </Pressable>
          )}

          {!busy && moreMenuActions.length > 0 ? (
            <Menu
              accessibilityLabel={gt`More actions`}
              actions={moreMenuActions}
              onPressAction={handleMoreAction}
            >
              {moreButtonFace(true)}
            </Menu>
          ) : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`More actions`}
              accessibilityState={{ disabled: true }}
              disabled
            >
              {moreButtonFace(false)}
            </Pressable>
          )}
        </View>
      </View>
    </GlassSurface>
  );

  return (
    <>
      {customSnoozeOpen ? (
        <CustomSnoozeSheet
          onClose={() => setCustomSnoozeOpen(false)}
          onSnooze={(snoozedUntil) => {
            setCustomSnoozeOpen(false);
            props.onSnooze(snoozedUntil);
          }}
        />
      ) : null}
      {Platform.OS === "ios" ? (
        <View
          style={{
            borderRadius,
            boxShadow: [
              {
                offsetX: 0,
                offsetY: 0,
                blurRadius: 8,
                color: colorScheme === "dark" ? "rgba(0, 0, 0, 0.22)" : "rgba(0, 0, 0, 0.08)",
              },
            ],
          }}
        >
          {surface}
        </View>
      ) : (
        surface
      )}
    </>
  );
}
