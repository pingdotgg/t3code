import type { HomeProjectScope } from "@t3tools/client-runtime/state/home-project-scopes";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import {
  THREAD_LIST_SETTLED_PAGE_COUNT,
  resolveThreadListSnoozeMenuSelection,
  resolveThreadListSnoozePresets,
  type ProjectFolderDot,
  type ThreadListGroupHeading,
} from "@t3tools/client-runtime/state/thread-list";
import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import {
  threadGroupPinnable,
  type ThreadGroupDestination,
} from "@t3tools/client-runtime/state/thread-groups";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { flattenThemeColor, themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import { msg, plural, part } from "gt-i18n";
import { useNavigation, type StackNavigationProp } from "nitro-ui-navigation";
import type { DetailRoutes } from "../../routes.ts";
import { Platform } from "nitro-ui-core";
import { useRef } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { ContextMenu, type MenuEntry } from "../../ui/ContextMenu.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay, type MenuItem } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ProjectFavicon } from "../../ui/ProjectFavicon.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme, type Theme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
import { ThreadGroupIcon, ThreadGroupTint } from "./ThreadGroupEditSheet.tsx";
import {
  chooseNewThreadInGroup,
  runThreadGroupHeadingAction,
  startNewThreadInGroup,
  ungroupThreadGroup,
} from "./threadGroupActions.ts";
import { chooseCustomSnooze } from "./threadListActions.ts";

const SHELF_LABELS = {
  working: msg({ context: "thread list section" })`Working`,
  snoozed: msg({ context: "thread list section" })`Snoozed`,
  settled: msg({ context: "thread list section" })`Settled`,
} as const;

// apps/mobile's sidebar pane: an 8 pt list gutter plus 0.75 rem (10.5 pt) of row padding.
const SIDEBAR_EDGE_INSET = 18.5;
export const SHELF_MIN_HEIGHT = 32;

/** apps/mobile's ThreadListShelfHeader: a label, the shelf's count, and a disclosure chevron. */
export function ShelfHeader(props: {
  readonly kind: keyof typeof SHELF_LABELS;
  readonly count: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  /** On the split view's drawer surface, where apps/mobile uses the drawer's own roles. */
  readonly sidebarPane?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const color = props.sidebarPane === true ? theme.drawerForegroundMuted : theme.muted;
  return (
    <Pressable
      onPress={props.onToggle}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: SHELF_MIN_HEIGHT,
        paddingLeft: props.sidebarPane === true ? SIDEBAR_EDGE_INSET : 20,
        paddingRight: props.sidebarPane === true ? SIDEBAR_EDGE_INSET : 20,
      }}
    >
      <Text
        fontSize={13}
        fontWeight="medium"
        color={color}
        numberOfLines={1}
        iosRenderer="core-text"
        layout={{ flex: 1 }}
      >
        {m(SHELF_LABELS[props.kind])}
      </Text>
      <Text fontSize={13} color={color}>
        {String(props.count)}
      </Text>
      <Icon name={props.expanded ? "chevron.down" : "chevron.right"} size={12} color={color} />
    </Pressable>
  );
}

const FOLDER_DOT_COLOR: Record<ProjectFolderDot, (theme: Theme) => string> = {
  attention: (theme) => theme.warningForeground,
  failed: (theme) => theme.danger,
  unread: (theme) => theme.online,
  working: (theme) => theme.working,
};

const GROUP_MENU_ACTION_IDS = {
  newThread: "group:new-thread",
  edit: "group:edit",
  ungroup: "group:ungroup",
  pin: "group:pin",
  settle: "group:settle",
  wake: "group:wake",
  snooze: "group:snooze",
  snoozeCustom: "snooze:custom",
} as const;
const GROUP_HEADER_MIN_HEIGHT = Platform.OS === "android" ? 48 : 44;
const GROUP_CHEVRON_LAYOUT = { width: 20, alignItems: "flex-start" as const };
const GROUP_TITLE_LAYOUT = { flex: 1 } as const;
const GROUP_DOT_LAYOUT = { width: 6, height: 6 } as const;
const GROUP_WAKE_LAYOUT = { flexDirection: "row" as const, alignItems: "center" as const, gap: 4 };
const GROUP_PR_LAYOUT = { flexDirection: "row" as const, alignItems: "center" as const, gap: 2 };
const GROUP_COUNT_LAYOUT = { minWidth: 12 } as const;
const GROUP_OVERFLOW_LAYOUT = {
  width: GROUP_HEADER_MIN_HEIGHT,
  height: GROUP_HEADER_MIN_HEIGHT,
  alignItems: "center" as const,
  justifyContent: "center" as const,
};
const GROUP_PRESSABLE_LAYOUT = {
  minHeight: GROUP_HEADER_MIN_HEIGHT,
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 8,
  paddingRight: 4,
};

/**
 * apps/mobile's ThreadListGroupHeader: toggles a group's rows, and long press or ⋯ pins, settles,
 * snoozes or edits it.
 */
export function ThreadGroupHeader(props: {
  readonly heading: ThreadListGroupHeading;
  readonly sharedWakeLabelText: string | undefined;
  /** Every machine under the heading lets this connection change its threads. */
  readonly canEdit: boolean;
  /** Every machine under the heading supports pinning and lets this connection change threads. */
  readonly canPin: boolean;
  /** Every machine under the heading supports settling and lets this connection triage. */
  readonly canSettle: boolean;
  /** Every machine under the heading supports snoozing and lets this connection triage. */
  readonly canSnooze: boolean;
  /** The snooze presets of the heading's first machine. */
  readonly snoozePresetSettings: ReadonlyArray<SnoozePresetSetting> | undefined;
  /** The projects and machines a new thread in the group can start in. */
  readonly newThreadDestinations: ReadonlyArray<ThreadGroupDestination>;
  readonly onToggle: () => void;
  readonly sidebarPane?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { heading } = props;
  const sidebarPane = props.sidebarPane === true;
  const titleColor = sidebarPane ? theme.drawerForeground : theme.foreground;
  const mutedColor = sidebarPane ? theme.drawerForegroundMuted : theme.muted;
  const inactiveNameColor = flattenThemeColor(themeColorWithAlpha(titleColor, 0.25), mutedColor);
  const countLabel = `${heading.count}${heading.partial ? "+" : ""}`;
  const pullRequestLabel = `${heading.pullRequestCount}${heading.partial ? "+" : ""}`;
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const settled = heading.section === "settled";
  const snoozed = heading.section === "snoozed";
  const pinned = heading.section === "pinned";
  const snoozeTitle = m(msg("Snooze group"));
  const customSnoozeTitle = m(msg({ context: "custom snooze time" })`Custom…`);
  // Resolved when the long-press menu opens, so the presets' times are current there.
  const shownSnoozePresets = useRef<ReturnType<typeof resolveThreadListSnoozePresets>>([]);
  const newThreadTitle = m(msg("New thread in group"));
  const leadingEntries: ReadonlyArray<MenuEntry> = [
    ...(threadGroupPinnable(heading.section)
      ? [
          {
            id: GROUP_MENU_ACTION_IDS.pin,
            title: pinned ? m(msg("Unpin group")) : m(msg("Pin group")),
            systemImage: pinned ? "pin.slash" : "pin",
            disabled: !props.canPin,
          },
        ]
      : []),
    {
      id: GROUP_MENU_ACTION_IDS.settle,
      title: settled ? m(msg("Reopen group")) : m(msg("Settle group")),
      systemImage: settled ? "arrow.uturn.backward" : "checkmark",
      disabled: !props.canSettle,
    },
  ];
  const editEntries: ReadonlyArray<MenuEntry> = [
    {
      id: GROUP_MENU_ACTION_IDS.edit,
      title: m(msg("Edit group")),
      systemImage: "pencil",
      disabled: !props.canEdit,
    },
    {
      id: GROUP_MENU_ACTION_IDS.ungroup,
      title: m(msg("Ungroup threads")),
      systemImage: "list.bullet.indent",
      disabled: !props.canEdit,
      destructive: true,
    },
  ];
  const wakeEntry: MenuEntry = {
    id: GROUP_MENU_ACTION_IDS.wake,
    title: m(msg("Wake group")),
    systemImage: "clock",
    disabled: !props.canSnooze,
  };
  // The long-press menu lists the snooze presets in a submenu.
  const contextMenuItems = (): ReadonlyArray<MenuEntry> => {
    const destinations = props.newThreadDestinations;
    const newThreadEntry: MenuEntry =
      destinations.length > 1
        ? {
            id: GROUP_MENU_ACTION_IDS.newThread,
            title: newThreadTitle,
            systemImage: "square.and.pencil",
            children: destinations.map(({ projectRef, projectLabel, environmentLabel }) => ({
              id: `${GROUP_MENU_ACTION_IDS.newThread}:${scopedProjectKey(projectRef)}`,
              title: projectLabel,
              ...(environmentLabel === null ? {} : { subtitle: environmentLabel }),
            })),
          }
        : {
            id: `${GROUP_MENU_ACTION_IDS.newThread}:${destinations[0] ? scopedProjectKey(destinations[0].projectRef) : ""}`,
            title: newThreadTitle,
            systemImage: "square.and.pencil",
            disabled: destinations.length === 0,
          };
    if (snoozed) return [newThreadEntry, ...leadingEntries, wakeEntry, ...editEntries];
    const presets = resolveThreadListSnoozePresets(
      { secondary: "snooze", now: new Date().toISOString(), presets: props.snoozePresetSettings },
      m,
    );
    shownSnoozePresets.current = presets;
    return [
      newThreadEntry,
      ...leadingEntries,
      {
        id: GROUP_MENU_ACTION_IDS.snooze,
        title: snoozeTitle,
        systemImage: "clock",
        disabled: !props.canSnooze,
        children: [
          // Native submenus do not inherit the parent's disabled state.
          ...presets.map((preset) => ({
            id: `snooze:${preset.id}`,
            title: preset.label,
            subtitle: preset.whenLabel,
            disabled: !props.canSnooze,
          })),
          {
            id: GROUP_MENU_ACTION_IDS.snoozeCustom,
            title: customSnoozeTitle,
            disabled: !props.canSnooze,
          },
        ],
      },
      ...editEntries,
    ];
  };
  // The ⋯ menu has no submenus, so its Snooze group asks for a custom time, as the selection bar's More menu does.
  const overflowMenuItems: ReadonlyArray<MenuItem> = [
    {
      id: GROUP_MENU_ACTION_IDS.newThread,
      title: newThreadTitle,
      systemImage: "square.and.pencil",
      disabled: props.newThreadDestinations.length === 0,
    },
    ...leadingEntries,
    snoozed
      ? wakeEntry
      : {
          id: GROUP_MENU_ACTION_IDS.snoozeCustom,
          title: m(msg("Snooze group…")),
          systemImage: "clock",
          disabled: !props.canSnooze,
        },
    ...editEntries,
  ].map((entry) => ({
    id: entry.id,
    title: entry.title,
    group: "",
    on: false,
    ...(entry.systemImage === undefined ? {} : { systemImage: entry.systemImage }),
    ...(entry.disabled === undefined ? {} : { disabled: entry.disabled }),
    ...(entry.destructive === undefined ? {} : { destructive: entry.destructive }),
  }));
  const handleMenuAction = (id: string) => {
    if (id === GROUP_MENU_ACTION_IDS.newThread) {
      void chooseNewThreadInGroup(heading.group, props.newThreadDestinations);
      return;
    }
    if (id.startsWith(`${GROUP_MENU_ACTION_IDS.newThread}:`)) {
      // An open menu keeps its items while the destinations change: look the project up, not a row.
      const key = id.slice(GROUP_MENU_ACTION_IDS.newThread.length + 1);
      const destination = props.newThreadDestinations.find(
        (entry) => scopedProjectKey(entry.projectRef) === key,
      );
      if (destination) startNewThreadInGroup(heading.group, destination);
      return;
    }
    if (id === GROUP_MENU_ACTION_IDS.edit) navigation.push("ThreadGroupEdit", heading.group);
    if (id === GROUP_MENU_ACTION_IDS.ungroup) void ungroupThreadGroup(heading.group);
    if (id === GROUP_MENU_ACTION_IDS.pin && props.canPin) {
      void runThreadGroupHeadingAction(heading, "pin");
    }
    if (id === GROUP_MENU_ACTION_IDS.settle && props.canSettle) {
      void runThreadGroupHeadingAction(heading, "settle");
    }
    if (id === GROUP_MENU_ACTION_IDS.wake && props.canSnooze) {
      void runThreadGroupHeadingAction(heading, "wake");
    }
    if (!props.canSnooze) return;
    if (id === GROUP_MENU_ACTION_IDS.snoozeCustom) {
      void chooseCustomSnooze().then((snoozedUntil) => {
        if (snoozedUntil !== undefined) void runThreadGroupHeadingAction(heading, { snoozedUntil });
      });
      return;
    }
    const selection = resolveThreadListSnoozeMenuSelection({
      event: id,
      displayedPresets: shownSnoozePresets.current,
      now: new Date(),
      presets: props.snoozePresetSettings,
      resolve: m,
    });
    if (selection._tag === "selected") {
      void runThreadGroupHeadingAction(heading, { snoozedUntil: selection.preset.snoozedUntil });
    } else if (selection._tag === "expired") {
      alert(
        m(msg("Could not snooze group")),
        m(msg("That snooze time has passed. Choose another time.")),
      );
    }
  };
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        marginTop: 4,
        paddingLeft: 20,
        paddingRight: sidebarPane ? 12 : 4,
      }}
    >
      {heading.group.icon && heading.group.icon.kind !== "emoji" ? (
        <ThreadGroupTint
          color={heading.group.icon.color}
          heading
          end={heading.collapsed && !heading.active}
        />
      ) : null}
      <ContextMenu items={contextMenuItems} onSelect={handleMenuAction} layout={GROUP_TITLE_LAYOUT}>
        <Pressable onPress={props.onToggle} layout={GROUP_PRESSABLE_LAYOUT}>
          {/* As wide as a row's project icon, so the name starts where row titles do. */}
          <View layout={GROUP_CHEVRON_LAYOUT}>
            <Icon
              name={heading.collapsed ? "chevron.right" : "chevron.down"}
              size={12}
              color={mutedColor}
            />
          </View>
          {heading.group.icon ? <ThreadGroupIcon icon={heading.group.icon} size={18} /> : null}
          <Text
            fontSize={14}
            fontWeight="medium"
            color={heading.active ? titleColor : inactiveNameColor}
            numberOfLines={1}
            iosRenderer="core-text"
            layout={GROUP_TITLE_LAYOUT}
          >
            {heading.group.name}
          </Text>
          {heading.dot !== null ? (
            <View
              layout={GROUP_DOT_LAYOUT}
              style={{ background: FOLDER_DOT_COLOR[heading.dot](theme), cornerRadius: 3 }}
            />
          ) : null}
          {props.sharedWakeLabelText !== undefined ? (
            <View layout={GROUP_WAKE_LAYOUT}>
              <Icon name="clock" size={11} color={theme.working} />
              <Text fontSize={12} color={theme.working} numberOfLines={1} iosRenderer="core-text">
                {props.sharedWakeLabelText}
              </Text>
            </View>
          ) : null}
          {heading.pullRequestCount > 0 ? (
            <View layout={GROUP_PR_LAYOUT}>
              <Icon name="pull-request" size={11} color={mutedColor} />
              <Text fontSize={12} color={mutedColor} numberOfLines={1} iosRenderer="core-text">
                {pullRequestLabel}
              </Text>
            </View>
          ) : null}
          <Text
            fontSize={12}
            color={mutedColor}
            textAlign="center"
            numberOfLines={1}
            iosRenderer="core-text"
            layout={GROUP_COUNT_LAYOUT}
          >
            {countLabel}
          </Text>
        </Pressable>
      </ContextMenu>
      <View layout={GROUP_OVERFLOW_LAYOUT}>
        <Icon name="ellipsis" size={14} color={mutedColor} />
        <MenuOverlay
          items={overflowMenuItems}
          onSelect={handleMenuAction}
          accessibilityTitle={m(msg`Group actions for ${{ name: heading.group.name }}`)}
        />
      </View>
    </View>
  );
}

export function ProjectFolderHeader(props: {
  readonly scope: HomeProjectScope;
  readonly collapsed: boolean;
  readonly hiddenCount: number;
  readonly dot: ProjectFolderDot | null;
  readonly workingCount: number;
  readonly onToggle: () => void;
  readonly onShowWorking: () => void;
  readonly onNewThread?: (() => void) | undefined;
  readonly sidebarPane?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const project = props.scope.representative;
  const sidebarPane = props.sidebarPane === true;
  const titleColor = sidebarPane ? theme.drawerForeground : theme.foreground;
  const mutedColor = sidebarPane ? theme.drawerForegroundMuted : theme.muted;
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        marginTop: 8,
        paddingLeft: sidebarPane ? SIDEBAR_EDGE_INSET : 20,
        paddingRight: sidebarPane ? 10 : 12,
      }}
    >
      <Pressable
        onPress={props.onToggle}
        layout={{
          flex: 1,
          minHeight: 40,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingRight: 8,
        }}
      >
        <ProjectFavicon
          environmentId={project.environmentId}
          projectTitle={project.title}
          workspaceRoot={project.workspaceRoot}
          faviconPath={project.faviconPath}
          projectIcon={project.projectIcon}
          size={20}
          fallbackProjects={groupIconFallbacks(props.scope.projects, project)}
        />
        <Text
          fontSize={16}
          fontWeight="medium"
          color={titleColor}
          numberOfLines={1}
          iosRenderer="label"
          layout={{ flex: 1 }}
        >
          {props.scope.title}
        </Text>
        {props.dot !== null ? (
          <View
            layout={{ width: 6, height: 6 }}
            style={{ background: FOLDER_DOT_COLOR[props.dot](theme), cornerRadius: 3 }}
          />
        ) : null}
        {props.collapsed && props.hiddenCount > 0 ? (
          <Text fontSize={12} color={mutedColor}>
            {String(props.hiddenCount)}
          </Text>
        ) : null}
      </Pressable>
      {props.collapsed && props.workingCount > 0 ? (
        <Pressable
          onPress={props.onShowWorking}
          accessibilityTitle={m(msg`${{ count: props.workingCount }} working`)}
          layout={{
            height: 40,
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            paddingLeft: 4,
            paddingRight: 4,
          }}
        >
          <Icon name="circle.dashed" size={13} color={theme.working} />
          <Text fontSize={12} fontWeight="medium" color={theme.working}>
            {String(props.workingCount)}
          </Text>
        </Pressable>
      ) : null}
      {props.onNewThread === undefined ? null : (
        <Pressable
          onPress={props.onNewThread}
          accessibilityTitle={m(msg`New thread in ${{ project: props.scope.title }}`)}
          layout={{ width: 32, height: 40, alignItems: "center", justifyContent: "center" }}
        >
          <Icon name="plus" size={14} color={mutedColor} />
        </Pressable>
      )}
      <Pressable
        onPress={props.onToggle}
        accessibilityTitle={
          props.collapsed
            ? m(msg`Open ${{ title: props.scope.title }}`)
            : m(msg`Close ${{ title: props.scope.title }}`)
        }
        layout={{ width: 28, height: 40, alignItems: "center", justifyContent: "center" }}
      >
        <Icon
          name={props.collapsed ? "chevron.right" : "chevron.down"}
          size={12}
          color={mutedColor}
        />
      </Pressable>
    </View>
  );
}

export function ProjectFolderMoreRow(props: {
  readonly hiddenCount: number;
  readonly onPress: () => void;
  readonly sidebarPane?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const sidebarPane = props.sidebarPane === true;
  const color = sidebarPane ? theme.drawerForegroundMuted : theme.muted;
  const count = props.hiddenCount;
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: 36,
        paddingLeft: sidebarPane ? SIDEBAR_EDGE_INSET + 28 : 48,
        paddingRight: sidebarPane ? SIDEBAR_EDGE_INSET : 20,
      }}
    >
      <Icon name={count === 0 ? "chevron.up" : "chevron.down"} size={13} color={color} />
      <Text fontSize={14} color={color} layout={{ flex: 1 }}>
        {count > 0
          ? m(
              msg`${plural({ count }, { one: part`Show ${{ count }} more`, other: part`Show ${{ count }} more` })}`,
            )
          : m(msg("Show less"))}
      </Text>
    </Pressable>
  );
}

/** An open folder's note that some of its threads wait in the Working section. */
export function ProjectFolderWorkingRow(props: {
  readonly count: number;
  readonly onPress: () => void;
  readonly sidebarPane?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const sidebarPane = props.sidebarPane === true;
  const count = props.count;
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "flex-end",
        gap: 4,
        minHeight: SHELF_MIN_HEIGHT,
        paddingLeft: sidebarPane ? SIDEBAR_EDGE_INSET + 28 : 48,
        paddingRight: sidebarPane ? SIDEBAR_EDGE_INSET : 20,
      }}
    >
      <Icon name="circle.dashed" size={13} color={theme.working} />
      <Text fontSize={12} fontWeight="medium" color={theme.working} numberOfLines={1}>
        {m(msg`${{ count }} working`)}
      </Text>
    </Pressable>
  );
}

/** A project's label over its threads in boring mode's Working section. */
export function WorkingProjectLabel(props: {
  readonly scope: HomeProjectScope;
  readonly sidebarPane?: boolean;
}) {
  const theme = useTheme();
  const project = props.scope.representative;
  const sidebarPane = props.sidebarPane === true;
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        minHeight: 28,
        marginTop: 4,
        paddingLeft: sidebarPane ? SIDEBAR_EDGE_INSET : 20,
        paddingRight: sidebarPane ? SIDEBAR_EDGE_INSET : 20,
      }}
    >
      <ProjectFavicon
        environmentId={project.environmentId}
        projectTitle={project.title}
        workspaceRoot={project.workspaceRoot}
        faviconPath={project.faviconPath}
        projectIcon={project.projectIcon}
        size={14}
        fallbackProjects={groupIconFallbacks(props.scope.projects, project)}
      />
      <Text
        fontSize={12}
        fontWeight="medium"
        color={sidebarPane ? theme.drawerForegroundMuted : theme.muted}
        numberOfLines={1}
        layout={{ flex: 1 }}
      >
        {props.scope.title}
      </Text>
    </View>
  );
}

/** apps/mobile's ThreadListShowMoreRow under the Settled shelf: the next page of settled rows. */
export function ShowMoreRow(props: {
  readonly hiddenCount: number;
  /** Older settled threads are loading, or their last read failed. */
  readonly state?: "loading" | "failed" | undefined;
  readonly onPress: () => void;
  readonly sidebarPane?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const color = props.sidebarPane === true ? theme.drawerForegroundMuted : theme.muted;
  const count = Math.min(props.hiddenCount, THREAD_LIST_SETTLED_PAGE_COUNT);
  return (
    <Pressable
      onPress={() => {
        if (props.state !== "loading") props.onPress();
      }}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        minHeight: 36,
        paddingLeft: props.sidebarPane === true ? SIDEBAR_EDGE_INSET : 20,
        paddingRight: props.sidebarPane === true ? SIDEBAR_EDGE_INSET : 20,
      }}
    >
      <Icon name="chevron.down" size={14} color={color} />
      <Text fontSize={14} color={color} layout={{ flex: 1 }}>
        {props.state === "loading"
          ? m(msg({ context: "older threads are loading" })`Loading`)
          : props.state === "failed"
            ? m(msg`Could not load older threads. Retry`)
            : m(
                msg`${plural({ count }, { one: part`Show ${{ count }} more`, other: part`Show ${{ count }} more` })}`,
              )}
      </Text>
    </Pressable>
  );
}

/** apps/mobile's EmptyState card, under the filters when the list has nothing to show. */
export function ListEmptyCard(props: { readonly title: string; readonly detail: string }) {
  const theme = useTheme();
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8 }}>
      <View
        layout={{ padding: 20 }}
        style={{ background: theme.card, borderColor: theme.border, cornerRadius: 22 }}
      >
        <Text fontSize={18} fontWeight="bold" color={theme.foreground}>
          {props.title}
        </Text>
        <Text
          fontSize={14}
          lineHeight={22}
          color={theme.muted}
          numberOfLines={0}
          layout={{ marginTop: 8 }}
        >
          {props.detail}
        </Text>
      </View>
    </View>
  );
}

/** apps/mobile's plain EmptyState, centered, for a workspace with no threads to list. */
export function HomeEmptyState(props: {
  readonly title: string;
  readonly detail: string;
  /** Shows a spinner below, while environments or the first snapshot load. */
  readonly loading?: boolean;
  readonly action?: { readonly label: string; readonly onPress: () => void };
  readonly sidebarPane?: boolean;
}) {
  const theme = useTheme();
  const insets = useSafeArea("top", "left", "right");
  const bottomInset = useBottomInset();
  return (
    <View
      layout={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        paddingTop: insets.top,
        paddingBottom: bottomInset,
        paddingLeft: insets.left + 32,
        paddingRight: insets.right + 32,
      }}
      style={{ background: props.sidebarPane === true ? theme.drawer : theme.screen }}
    >
      <View layout={{ alignSelf: "stretch", maxWidth: 430, alignItems: "center", padding: 32 }}>
        <Text
          fontSize={21}
          lineHeight={28}
          fontWeight="bold"
          color={theme.foreground}
          textAlign="center"
          numberOfLines={0}
        >
          {props.title}
        </Text>
        <Text
          fontSize={16}
          lineHeight={23}
          color={theme.muted}
          textAlign="center"
          numberOfLines={0}
          layout={{ marginTop: 8 }}
        >
          {props.detail}
        </Text>
        {props.loading === true ? (
          <ActivityIndicator layout={{ marginTop: 16, width: 24, height: 24 }} />
        ) : null}
        {props.action === undefined ? null : (
          <Pressable
            onPress={props.action.onPress}
            layout={{
              marginTop: 20,
              height: 44,
              paddingLeft: 20,
              paddingRight: 20,
              justifyContent: "center",
            }}
            style={{ background: theme.primary, cornerRadius: 22 }}
          >
            <Text fontSize={16} fontWeight="semibold" color={theme.primaryForeground}>
              {props.action.label}
            </Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}
