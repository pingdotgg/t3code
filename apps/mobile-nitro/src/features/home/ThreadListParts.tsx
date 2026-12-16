import type { HomeProjectScope } from "@t3tools/client-runtime/state/home-project-scopes";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import {
  THREAD_LIST_SETTLED_PAGE_COUNT,
  type ProjectFolderDot,
  type ThreadListGroupHeading,
} from "@t3tools/client-runtime/state/thread-list";
import { flattenThemeColor, themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import { msg, plural, part } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { ContextMenu, type MenuEntry } from "../../ui/ContextMenu.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay, type MenuItem } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ProjectFavicon } from "../../ui/ProjectFavicon.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme, type Theme } from "../../ui/theme.ts";
import { renameThreadGroup, ungroupThreadGroup } from "./threadGroupActions.ts";
import { SCREEN_ROW_EDGE_INSET } from "./ThreadListRow.tsx";
import { SPACING_STEP } from "./ThreadRowLines.tsx";

const SHELF_LABELS = {
  working: msg({ context: "thread list section" })`Working`,
  snoozed: msg({ context: "thread list section" })`Snoozed`,
  settled: msg({ context: "thread list section" })`Settled`,
} as const;

// apps/mobile's sidebar pane: an 8 pt list gutter plus 0.75 rem (10.5 pt) of row padding.
const SIDEBAR_EDGE_INSET = 18.5;
// apps/mobile's `px-5`, where the shelf and show-more rows start on a phone.
const SCREEN_EDGE_INSET = 5 * SPACING_STEP;
export const SHELF_MIN_HEIGHT = 8 * SPACING_STEP;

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
        gap: 2 * SPACING_STEP,
        minHeight: SHELF_MIN_HEIGHT,
        paddingLeft: props.sidebarPane === true ? SIDEBAR_EDGE_INSET : SCREEN_EDGE_INSET,
        paddingRight: props.sidebarPane === true ? SIDEBAR_EDGE_INSET : SCREEN_EDGE_INSET,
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

const GROUP_MENU_ACTION_IDS = { rename: "group:rename", ungroup: "group:ungroup" } as const;
const GROUP_HEADER_MIN_HEIGHT = Platform.OS === "android" ? 48 : 44;
const GROUP_CHEVRON_LAYOUT = { width: 20, alignItems: "flex-start" as const };
const GROUP_TITLE_LAYOUT = { flex: 1 } as const;
const GROUP_DOT_LAYOUT = { width: 6, height: 6 } as const;
const GROUP_WAKE_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: SPACING_STEP,
};
const GROUP_PR_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 0.5 * SPACING_STEP,
};
const GROUP_COUNT_LAYOUT = { minWidth: 3 * SPACING_STEP } as const;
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
  gap: 2 * SPACING_STEP,
  paddingRight: SPACING_STEP,
};

/** apps/mobile's ThreadListGroupHeader: toggles a group's rows, and long press or ⋯ edits it. */
export function ThreadGroupHeader(props: {
  readonly heading: ThreadListGroupHeading;
  readonly sharedWakeLabelText: string | undefined;
  /** Every machine under the heading lets this connection change its threads. */
  readonly canEdit: boolean;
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
  const renameTitle = m(msg("Rename group"));
  const ungroupTitle = m(msg("Ungroup threads"));
  const contextMenuItems: ReadonlyArray<MenuEntry> = [
    {
      id: GROUP_MENU_ACTION_IDS.rename,
      title: renameTitle,
      systemImage: "pencil",
      disabled: !props.canEdit,
    },
    {
      id: GROUP_MENU_ACTION_IDS.ungroup,
      title: ungroupTitle,
      systemImage: "list.bullet.indent",
      disabled: !props.canEdit,
      destructive: true,
    },
  ];
  const overflowMenuItems: ReadonlyArray<MenuItem> = contextMenuItems.map((entry) => ({
    id: entry.id,
    title: entry.title,
    group: "",
    on: false,
    ...(entry.systemImage === undefined ? {} : { systemImage: entry.systemImage }),
    ...(entry.disabled === undefined ? {} : { disabled: entry.disabled }),
    ...(entry.destructive === undefined ? {} : { destructive: entry.destructive }),
  }));
  const handleMenuAction = (id: string) => {
    if (id === GROUP_MENU_ACTION_IDS.rename) void renameThreadGroup(heading.group);
    if (id === GROUP_MENU_ACTION_IDS.ungroup) void ungroupThreadGroup(heading.group);
  };
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        marginTop: SPACING_STEP,
        paddingLeft: sidebarPane ? 20 : SCREEN_ROW_EDGE_INSET,
        paddingRight: sidebarPane ? 12 : SPACING_STEP,
      }}
    >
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
  readonly onToggle: () => void;
  readonly onNewThread?: (() => void) | undefined;
  readonly sidebarPane?: boolean;
}) {
  const theme = useTheme();
  const project = props.scope.representative;
  const sidebarPane = props.sidebarPane === true;
  const titleColor = sidebarPane ? theme.drawerForeground : theme.foreground;
  const mutedColor = sidebarPane ? theme.drawerForegroundMuted : theme.muted;
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        marginTop: 2 * SPACING_STEP,
        paddingLeft: sidebarPane ? SIDEBAR_EDGE_INSET : SCREEN_EDGE_INSET,
        paddingRight: sidebarPane ? 10 : 3 * SPACING_STEP,
      }}
    >
      <Pressable
        onPress={props.onToggle}
        layout={{
          flex: 1,
          minHeight: 10 * SPACING_STEP,
          flexDirection: "row",
          alignItems: "center",
          gap: 2 * SPACING_STEP,
          paddingRight: 2 * SPACING_STEP,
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
      {props.onNewThread === undefined ? null : (
        <Pressable
          onPress={props.onNewThread}
          layout={{
            width: 8 * SPACING_STEP,
            height: 10 * SPACING_STEP,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon name="plus" size={14} color={mutedColor} />
        </Pressable>
      )}
      <Pressable
        onPress={props.onToggle}
        layout={{
          width: 7 * SPACING_STEP,
          height: 10 * SPACING_STEP,
          alignItems: "center",
          justifyContent: "center",
        }}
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

// apps/mobile's `pl-[45px]`, under its folder rows' titles.
const FOLDER_MORE_EDGE_INSET = Platform.OS === "android" ? 45 : 48;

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
        gap: 2 * SPACING_STEP,
        minHeight: 9 * SPACING_STEP,
        paddingLeft: sidebarPane ? SIDEBAR_EDGE_INSET + 28 : FOLDER_MORE_EDGE_INSET,
        paddingRight: sidebarPane ? SIDEBAR_EDGE_INSET : SCREEN_EDGE_INSET,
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
        gap: 2.5 * SPACING_STEP,
        minHeight: 9 * SPACING_STEP,
        paddingLeft: props.sidebarPane === true ? SIDEBAR_EDGE_INSET : SCREEN_EDGE_INSET,
        paddingRight: props.sidebarPane === true ? SIDEBAR_EDGE_INSET : SCREEN_EDGE_INSET,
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
  const insets = useSafeArea("top", "bottom", "left", "right");
  return (
    <View
      layout={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        paddingTop: insets.top,
        paddingBottom: insets.bottom,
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
