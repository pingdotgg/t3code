import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useEffect, useRef, useState } from "react";
import { useNavigation } from "react-nitro-navigation";
import type { StackNavigationProp } from "react-nitro-navigation";
import {
  createListDataSource,
  List,
  type ListRenderers,
  Text,
  useSafeAreaInsets,
  View,
} from "react-nitro-renderer";

import type { RootRoutes } from "../../routes.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { environmentProjects, environmentThreadShells, warmThread } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { type Theme, useChipColors, useTheme } from "../../ui/theme.ts";
import { relativeTime, threadRowStatus, type ThreadRowTone } from "./threadRowStatus.ts";

type Rows = {
  thread: { readonly thread: EnvironmentThreadShell; readonly nowMs: number };
  empty: { readonly connected: boolean };
};

const byRecent = (left: EnvironmentThreadShell, right: EnvironmentThreadShell) =>
  Date.parse(right.updatedAt) - Date.parse(left.updatedAt);

function toneColor(theme: Theme, tone: ThreadRowTone): string {
  switch (tone) {
    case "done":
      return theme.done;
    case "working":
      return theme.working;
    case "warning":
      return theme.warning;
    case "danger":
      return theme.danger;
    case "muted":
      return theme.secondary;
  }
}

function initials(title: string): string {
  const words = title.split(/[\s_\-./]+/).filter((word) => word.length > 0);
  const letters =
    words.length > 1 ? `${words[0]![0]}${words[1]![0]}` : (words[0]?.slice(0, 2) ?? "?");
  return letters.toUpperCase();
}

function ProjectChip(props: { readonly title: string }) {
  const colors = useChipColors(props.title);
  return (
    <View
      layout={{ width: 22, height: 22, justifyContent: "center", alignItems: "center" }}
      style={{ background: colors.background, cornerRadius: 6 }}
    >
      <Text fontSize={10} fontWeight="bold" color={colors.foreground}>
        {initials(props.title)}
      </Text>
    </View>
  );
}

function ThreadRow(props: Rows["thread"]) {
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<RootRoutes>>();
  const { thread } = props;
  const project = useAtomValue(
    environmentProjects.projectAtom({
      environmentId: thread.environmentId,
      projectId: thread.projectId,
    }),
  );
  const status = threadRowStatus(thread);
  const projectTitle = project?.title ?? "Project";
  const releaseWarm = useRef<(() => void) | null>(null);
  const release = () => {
    releaseWarm.current?.();
    releaseWarm.current = null;
  };
  return (
    <Pressable
      onPressStart={() => {
        release();
        releaseWarm.current = warmThread({
          environmentId: thread.environmentId,
          threadId: thread.id,
        });
      }}
      onPressCancel={release}
      onPress={() => {
        navigation.push("Thread", {
          environmentId: thread.environmentId,
          threadId: thread.id,
          title: thread.title,
          subtitle: projectTitle,
        });
        // The thread screen's readers hold the subscription by then.
        setTimeout(release, 1000);
      }}
      layout={{ paddingLeft: 16, paddingRight: 16 }}
      style={{ background: theme.screen }}
    >
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          paddingTop: 14,
          paddingBottom: 14,
        }}
      >
        <ProjectChip title={projectTitle} />
        <Text
          fontSize={16}
          color={theme.foreground}
          numberOfLines={1}
          ellipsizeMode="tail"
          layout={{ flex: 1 }}
        >
          {thread.title}
        </Text>
        {status === null ? (
          <Text fontSize={14} color={theme.secondary}>
            {relativeTime(thread.updatedAt, props.nowMs)}
          </Text>
        ) : (
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <Icon name={status.icon} size={15} color={toneColor(theme, status.tone)} />
            {status.label === null ? null : (
              <Text fontSize={14} fontWeight="semibold" color={toneColor(theme, status.tone)}>
                {status.label}
              </Text>
            )}
          </View>
        )}
      </View>
      <View layout={{ height: 1, marginLeft: 32 }} style={{ background: theme.separator }} />
    </Pressable>
  );
}

function EmptyState(props: Rows["empty"]) {
  const theme = useTheme();
  return (
    <View
      layout={{ paddingTop: 120, paddingLeft: 32, paddingRight: 32, alignItems: "center", gap: 8 }}
    >
      <Icon name="bubble.left.and.bubble.right" size={34} color={theme.tertiary} />
      <Text fontSize={17} fontWeight="semibold" color={theme.foreground} layout={{ marginTop: 8 }}>
        {props.connected ? "No chats yet" : "No environments connected"}
      </Text>
      <Text fontSize={15} color={theme.secondary} numberOfLines={0}>
        {props.connected
          ? "Threads you start on your machines show up here."
          : "Add an environment in Settings to load projects and chats."}
      </Text>
    </View>
  );
}

const renderers: ListRenderers<Rows> = {
  thread: ({ item }) => <ThreadRow thread={item.data.thread} nowMs={item.data.nowMs} />,
  empty: ({ item }) => <EmptyState connected={item.data.connected} />,
};

export function HomeScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const threads = useAtomValue(environmentThreadShells.navigationThreadShellsAtom);
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const [rows] = useState(() =>
    createListDataSource<Rows>({
      isContentEqualByType: {
        thread: (left, right) =>
          left.data.thread === right.data.thread &&
          Math.floor(left.data.nowMs / 60_000) === Math.floor(right.data.nowMs / 60_000),
      },
    }),
  );

  // The native List owns its rows outside React.
  useEffect(() => {
    const nowMs = Date.now();
    const listed = threads.filter((thread) => thread.archivedAt === null).toSorted(byRecent);
    rows.replaceData(
      listed.length === 0
        ? [{ type: "empty", key: "empty", data: { connected: catalog.entries.size > 0 } }]
        : listed.map((thread) => ({
            type: "thread" as const,
            key: `${thread.environmentId}:${thread.id}`,
            data: { thread, nowMs },
          })),
    );
  }, [catalog.entries.size, rows, threads]);

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingTop: insets.top + 12,
          paddingLeft: 20,
          paddingRight: 20,
          paddingBottom: 12,
        }}
      >
        <Text fontSize={28} fontWeight="bold" color={theme.foreground}>
          T3
        </Text>
        <Text fontSize={28} color={theme.secondary} layout={{ marginLeft: -2 }}>
          Code
        </Text>
        <View
          layout={{
            paddingLeft: 6,
            paddingRight: 6,
            paddingTop: 2,
            paddingBottom: 2,
            marginLeft: 4,
          }}
          style={{ background: theme.groupedCard, cornerRadius: 6 }}
        >
          <Text fontSize={10} fontWeight="bold" color={theme.secondary}>
            NITRO
          </Text>
        </View>
      </View>
      <List
        dataSource={rows}
        renderers={renderers}
        estimatedItemSize={51}
        contentPadding={{ bottom: insets.bottom + 16 }}
        layout={{ flex: 1 }}
      />
    </View>
  );
}
