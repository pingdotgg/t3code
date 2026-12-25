import type { HomeProjectScope } from "@t3tools/client-runtime/state/home-project-scopes";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import {
  THREAD_LIST_SETTLED_PAGE_COUNT,
  resolveThreadListSnoozeMenuSelection,
  resolveThreadListSnoozePresets,
  type ProjectFolderDot,
  type ThreadListGroupHeading,
} from "@t3tools/client-runtime/state/thread-list";
import { threadGroupPinnable } from "@t3tools/client-runtime/state/thread-groups";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { flattenThemeColor, themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import { msg, plural, part } from "gt-i18n";
import { useNavigation, type StackNavigationProp } from "nitro-ui-navigation";
import type { DetailRoutes } from "../../routes.ts";
import { Platform } from "nitro-ui-core";
import { useMemo, useRef } from "react";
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
import { runThreadGroupHeadingAction, ungroupThreadGroup } from "./threadGroupActions.ts";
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

type FolderDotStyles = Record<
  ProjectFolderDot,
  { readonly background: string; readonly cornerRadius: 3 }
>;

const folderDotStylesCache = new WeakMap<Theme, FolderDotStyles>();

export function folderDotStyles(theme: Theme): FolderDotStyles {
  let styles = folderDotStylesCache.get(theme);
  if (styles === undefined) {
    styles = {
      attention: { background: FOLDER_DOT_COLOR.attention(theme), cornerRadius: 3 },
      failed: { background: FOLDER_DOT_COLOR.failed(theme), cornerRadius: 3 },
      unread: { background: FOLDER_DOT_COLOR.unread(theme), cornerRadius: 3 },
      working: { background: FOLDER_DOT_COLOR.working(theme), cornerRadius: 3 },
    };
    folderDotStylesCache.set(theme, styles);
  }
  return styles;
}

const GROUP_MENU_ACTION_IDS = {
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
    if (snoozed) return [...leadingEntries, wakeEntry, ...editEntries];
    const presets = resolveThreadListSnoozePresets(
      { secondary: "snooze", now: new Date().toISOString(), presets: props.snoozePresetSettings },
      m,
    );
    shownSnoozePresets.current = presets;
    return [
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
            <View layout={GROUP_DOT_LAYOUT} style={folderDotStyles(theme)[heading.dot]} />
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

const FOLDER_MENU_ACTION_IDS = {
  newThread: "folder:new-thread",
  filter: "folder:filter",
  toggle: "folder:toggle",
  toggleAll: "folder:toggle-all",
  pin: "folder:pin",
} as const;
const FOLDER_HEADER_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  marginTop: 8,
  paddingLeft: 20,
  paddingRight: 12,
};
const SIDEBAR_FOLDER_HEADER_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  marginTop: 8,
  paddingLeft: SIDEBAR_EDGE_INSET,
  paddingRight: 10,
};
const FOLDER_PRESSABLE_LAYOUT = {
  minHeight: GROUP_HEADER_MIN_HEIGHT,
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 8,
  paddingRight: 8,
};
const FOLDER_NEW_THREAD_LAYOUT = {
  width: GROUP_HEADER_MIN_HEIGHT,
  height: GROUP_HEADER_MIN_HEIGHT,
  alignItems: "center" as const,
  justifyContent: "center" as const,
};
const FOLDER_CHEVRON_LAYOUT = {
  width: 36,
  height: GROUP_HEADER_MIN_HEIGHT,
  alignItems: "center" as const,
  justifyContent: "center" as const,
};
const FOLDER_TITLE_WRAP_LAYOUT = {
  flex: 1,
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 6,
};
const FOLDER_TITLE_TEXT_LAYOUT = { flexShrink: 1 } as const;

export function ProjectFolderHeader(props: {
  readonly scope: HomeProjectScope;
  readonly collapsed: boolean;
  readonly hiddenCount: number;
  readonly dot: ProjectFolderDot | null;
  readonly disabled?: boolean;
  readonly onToggle: () => void;
  readonly onNewThread?: (() => void) | undefined;
  readonly filteredToProject?: boolean | undefined;
  readonly onFilterToProject?: (() => void) | undefined;
  readonly getAllFoldersCollapsed?: (() => boolean) | undefined;
  readonly onToggleAllFolders?: (() => void) | undefined;
  readonly onTogglePinProject?: (() => void) | undefined;
  readonly sidebarPane?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const project = props.scope.representative;
  const fallbackProjects = useMemo(
    () => groupIconFallbacks(props.scope.projects, project),
    [props.scope.projects, project],
  );
  const sidebarPane = props.sidebarPane === true;
  const titleColor = sidebarPane ? theme.drawerForeground : theme.foreground;
  const mutedColor = sidebarPane ? theme.drawerForegroundMuted : theme.muted;
  const contextMenuItems = (): ReadonlyArray<MenuEntry> => {
    const entries: MenuEntry[] = [];
    if (props.onNewThread !== undefined) {
      entries.push({
        id: FOLDER_MENU_ACTION_IDS.newThread,
        title: m(msg("New thread")),
        systemImage: "plus",
      });
    }
    if (props.onFilterToProject !== undefined) {
      entries.push({
        id: FOLDER_MENU_ACTION_IDS.filter,
        title: props.filteredToProject ? m(msg("Show all projects")) : m(msg("Filter to project")),
        systemImage:
          props.filteredToProject === true
            ? "line.3.horizontal.decrease.circle.fill"
            : "line.3.horizontal.decrease",
      });
    }
    entries.push({
      id: FOLDER_MENU_ACTION_IDS.toggle,
      title: props.collapsed ? m(msg("Expand folder")) : m(msg("Collapse folder")),
      systemImage: props.collapsed ? "chevron.down" : "chevron.up",
      disabled: props.disabled === true,
    });
    if (props.onToggleAllFolders !== undefined) {
      const allFoldersCollapsed = props.getAllFoldersCollapsed?.() ?? false;
      entries.push({
        id: FOLDER_MENU_ACTION_IDS.toggleAll,
        title: allFoldersCollapsed ? m(msg("Expand all folders")) : m(msg("Collapse all folders")),
        systemImage: allFoldersCollapsed
          ? "arrow.up.left.and.arrow.down.right"
          : "arrow.down.right.and.arrow.up.left",
        disabled: props.disabled === true,
      });
    }
    if (props.onTogglePinProject !== undefined) {
      entries.push({
        id: FOLDER_MENU_ACTION_IDS.pin,
        title: props.scope.pinned ? m(msg("Unpin project")) : m(msg("Pin project")),
        systemImage: props.scope.pinned ? "pin.slash" : "pin",
      });
    }
    return entries;
  };
  const handleMenuAction = (id: string) => {
    switch (id) {
      case FOLDER_MENU_ACTION_IDS.newThread:
        props.onNewThread?.();
        return;
      case FOLDER_MENU_ACTION_IDS.filter:
        props.onFilterToProject?.();
        return;
      case FOLDER_MENU_ACTION_IDS.toggle:
        if (props.disabled !== true) props.onToggle();
        return;
      case FOLDER_MENU_ACTION_IDS.toggleAll:
        if (props.disabled !== true) props.onToggleAllFolders?.();
        return;
      case FOLDER_MENU_ACTION_IDS.pin:
        props.onTogglePinProject?.();
        return;
    }
  };
  return (
    <View layout={sidebarPane ? SIDEBAR_FOLDER_HEADER_LAYOUT : FOLDER_HEADER_LAYOUT}>
      <ContextMenu items={contextMenuItems} onSelect={handleMenuAction} layout={GROUP_TITLE_LAYOUT}>
        <Pressable
          onPress={props.onToggle}
          disabled={props.disabled === true}
          layout={FOLDER_PRESSABLE_LAYOUT}
        >
          <ProjectFavicon
            environmentId={project.environmentId}
            projectTitle={project.title}
            workspaceRoot={project.workspaceRoot}
            faviconPath={project.faviconPath}
            projectIcon={project.projectIcon}
            size={20}
            fallbackProjects={fallbackProjects}
          />
          <View layout={FOLDER_TITLE_WRAP_LAYOUT}>
            <Text
              fontSize={16}
              fontWeight="medium"
              color={titleColor}
              numberOfLines={1}
              iosRenderer="label"
              layout={FOLDER_TITLE_TEXT_LAYOUT}
            >
              {props.scope.title}
            </Text>
            {props.scope.pinned ? <Icon name="pin" size={11} color={mutedColor} /> : null}
          </View>
          {props.dot !== null ? (
            <View layout={GROUP_DOT_LAYOUT} style={folderDotStyles(theme)[props.dot]} />
          ) : null}
          {props.collapsed && props.hiddenCount > 0 ? (
            <Text fontSize={12} color={mutedColor}>
              {String(props.hiddenCount)}
            </Text>
          ) : null}
        </Pressable>
      </ContextMenu>
      {props.onNewThread === undefined ? null : (
        <Pressable
          onPress={props.onNewThread}
          accessibilityTitle={m(msg`New thread in ${{ project: props.scope.title }}`)}
          layout={FOLDER_NEW_THREAD_LAYOUT}
        >
          <Icon name="plus" size={14} color={mutedColor} />
        </Pressable>
      )}
      <Pressable
        onPress={props.onToggle}
        disabled={props.disabled === true}
        accessibilityTitle={
          props.collapsed
            ? m(msg`Open ${{ title: props.scope.title }}`)
            : m(msg`Close ${{ title: props.scope.title }}`)
        }
        layout={FOLDER_CHEVRON_LAYOUT}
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
