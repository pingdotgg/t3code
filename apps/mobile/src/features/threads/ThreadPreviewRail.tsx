import { useAtomValue } from "@effect/atom-react";
import { LegendList } from "@legendapp/list/react-native";
import {
  threadListPreviews,
  type ThreadListPreview,
  type ThreadListPreviewInput,
  threadHasUnseenCompletion,
  resolveThreadListRowStatus,
} from "@t3tools/client-runtime/state/thread-list";
import { projectMonogram } from "@t3tools/shared/projectMonogram";
import { useMessages } from "gt-react-native";
import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from "react";
import { Platform, Pressable, View } from "react-native";
import { useDerivedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { cn } from "../../lib/cn";
import type { PendingNewTask } from "../../state/pending-new-tasks-model";
import { staleThreadRowEnvironmentIdsAtom } from "../../state/threads";
import {
  useWorkspaceContentWidth,
  useWorkspaceSettledContentWidth,
  WorkspaceContentWidthContext,
  WorkspaceSettledContentWidthContext,
} from "../layout/workspace-content-width";
import { useWorkspacePaneState } from "../layout/adaptive-workspace-context";
import { ThreadGroupIcon } from "./ThreadGroupEditSheet";
import { FOLDER_DOT_CLASS_NAME, threadRowStatusLabel } from "./thread-list-items";

const EMPTY: readonly ThreadListPreview[] = [];
const PreviewRows = createContext(EMPTY);
const PreviewTarget = createContext<((rows: readonly ThreadListPreview[]) => void) | null>(null);

export function ThreadPreviewProvider(props: {
  readonly enabled: boolean;
  readonly children: ReactNode;
}) {
  const { panes, sidebarToggleable } = useWorkspacePaneState();
  const enabled =
    props.enabled &&
    sidebarToggleable &&
    !panes.primarySidebarVisible &&
    !panes.primarySidebarSuppressedByAuxiliary;
  const [rows, setRows] = useState(EMPTY);
  return (
    <PreviewTarget.Provider value={enabled ? setRows : null}>
      <PreviewRows.Provider value={enabled ? rows : EMPTY}>{props.children}</PreviewRows.Provider>
    </PreviewTarget.Provider>
  );
}

export function useThreadPreviews(
  active: boolean,
  {
    items,
    selectedThreadKey,
    isPendingTaskSelected,
    jumpHintByKey,
    onOpen,
    onToggleGroup,
  }: ThreadListPreviewInput<PendingNewTask>,
) {
  const publish = useContext(PreviewTarget);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native split puts the list and its preview strip in separate view hierarchies
  useLayoutEffect(() => {
    if (!active || !publish) return;
    publish(
      threadListPreviews({
        items,
        selectedThreadKey,
        isPendingTaskSelected,
        jumpHintByKey,
        onOpen,
        onToggleGroup,
      }),
    );
    return () => publish(EMPTY);
  }, [
    active,
    publish,
    items,
    selectedThreadKey,
    isPendingTaskSelected,
    jumpHintByKey,
    onOpen,
    onToggleGroup,
  ]);
}

export function useThreadPreviewsEnabled() {
  return useContext(PreviewTarget) !== null;
}

function PreviewButton({ item }: { readonly item: ThreadListPreview }) {
  const m = useMessages();
  const { heading, title, selected, row, hint } = item;
  const thread = row?.thread;
  const syncing = useAtomValue(
    staleThreadRowEnvironmentIdsAtom,
    (ids) => thread && ids.has(thread.environmentId),
  );
  const status = thread && resolveThreadListRowStatus(thread);
  const badge =
    thread &&
    status &&
    threadRowStatusLabel(status, {
      goalActive: thread.goal?.status === "active",
      unread: status === "ready" && !syncing && threadHasUnseenCompletion(thread),
    });
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={badge?.label ? `${title}, ${m(badge.label)}` : title}
      accessibilityState={heading ? { expanded: !heading.collapsed } : { selected }}
      className="h-12 items-center justify-center active:opacity-60"
      onPress={item.onPress}
    >
      {row?.outline ? (
        <View
          className="absolute left-1 top-0 w-px bg-drawer-border"
          style={{ bottom: row.groupEnd ? 24 : 0 }}
        />
      ) : null}
      <View
        className={cn(
          "size-9 items-center justify-center rounded-xl",
          selected ? "bg-thread-selected" : "bg-secondary",
        )}
      >
        {heading?.group.icon ? (
          <ThreadGroupIcon icon={heading.group.icon} size={22} />
        ) : (
          <AppText
            numberOfLines={1}
            className={cn(
              "text-sm font-t3-medium",
              selected ? "text-thread-selected-foreground" : "text-secondary-foreground",
            )}
          >
            {projectMonogram(title)}
          </AppText>
        )}
      </View>
      {heading ? (
        <View className="absolute right-0 items-center rounded-full bg-drawer">
          <AppText className="text-xs text-drawer-foreground-muted">
            {`${heading.count}${heading.partial ? "+" : ""}`}
          </AppText>
          <SymbolView
            name={heading.collapsed ? "chevron.right" : "chevron.down"}
            size={10}
            tintColorClassName="accent-drawer-foreground-muted"
          />
        </View>
      ) : null}
      {heading?.dot ? (
        <View
          className={cn(
            "absolute bottom-1 left-2 size-2 rounded-full",
            FOLDER_DOT_CLASS_NAME[heading.dot],
          )}
        />
      ) : null}
      {hint ? (
        <AppText className="absolute right-1 top-0 rounded-md bg-secondary text-xs text-secondary-foreground">
          {hint}
        </AppText>
      ) : badge ? (
        <View
          className={cn(
            "absolute bottom-0.5 right-1",
            status !== "approval" && "rounded-full bg-drawer",
          )}
        >
          <SymbolView name={badge.icon} size={15} tintColorClassName={badge.iconTintClassName} />
        </View>
      ) : null}
    </Pressable>
  );
}

const RAIL_WIDTH = 60;

function PreviewRail({ rows }: { readonly rows: readonly ThreadListPreview[] }) {
  const insets = useSafeAreaInsets();
  return (
    <View className="border-r border-drawer-border bg-drawer" style={{ width: RAIL_WIDTH }}>
      {/* oxlint-disable-next-line t3code/require-registered-list-scroll -- The conversation owns the screen's header scroll view even while the previews are visible. */}
      <LegendList
        scrollsToTop={false}
        data={rows}
        keyExtractor={(item) => item.key}
        estimatedItemSize={48}
        keyboardShouldPersistTaps="handled"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={
          Platform.OS === "ios"
            ? { paddingVertical: 6 }
            : { paddingTop: insets.top + 6, paddingBottom: insets.bottom + 6 }
        }
        renderItem={({ item }) => <PreviewButton item={item} />}
      />
    </View>
  );
}

export function ThreadPreviewDetail(props: {
  readonly children: ReactNode;
  readonly active?: boolean;
}) {
  const rows = useContext(PreviewRows);
  const visible = props.active !== false && rows.length > 0;
  const width = visible ? RAIL_WIDTH : 0;
  const settled = useWorkspaceSettledContentWidth();
  const animated = useWorkspaceContentWidth();
  const adjusted = useDerivedValue(() => Math.max(0, (animated?.value ?? 0) - width));
  return (
    <View className="flex-1 flex-row">
      {visible ? <PreviewRail rows={rows} /> : null}
      <View className="flex-1">
        <WorkspaceContentWidthContext value={animated ? adjusted : null}>
          <WorkspaceSettledContentWidthContext value={settled === null ? null : settled - width}>
            {props.children}
          </WorkspaceSettledContentWidthContext>
        </WorkspaceContentWidthContext>
      </View>
    </View>
  );
}
