import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { projectMonogram } from "@t3tools/shared/projectMonogram";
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

import type { DetailRoutes } from "../../routes.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentProjects, environmentThreadShells, warmThread } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { MenuChips } from "../../ui/MenuChips.tsx";
import { type FilterGroup, filterGroup, NavigationBar } from "../../ui/NavigationBar.tsx";
import { settingsTargetsAtom } from "../settings/EnvironmentPicker.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { projectChipColors, type Theme, useTheme } from "../../ui/theme.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { relativeTime, threadRowStatus, type ThreadRowTone } from "./threadRowStatus.ts";

type Rows = {
  chips: { readonly groups: ReadonlyArray<FilterGroup> };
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

/** apps/mobile's project chip: the project's own emoji or monogram, else an automatic monogram. */
function ProjectChip(props: {
  readonly title: string;
  readonly icon: EnvironmentProject["projectIcon"] | undefined;
}) {
  const icon = props.icon ?? null;
  const colors = projectChipColors(
    props.title,
    icon !== null && "color" in icon ? icon.color : undefined,
  );
  const text =
    icon?.kind === "emoji"
      ? icon.emoji
      : icon?.kind === "monogram"
        ? icon.text
        : projectMonogram(props.title);
  return (
    <View
      layout={{ width: 22, height: 22, justifyContent: "center", alignItems: "center" }}
      style={{
        background: icon?.kind === "emoji" ? "transparent" : colors.background,
        cornerRadius: 6,
      }}
    >
      <Text fontSize={icon?.kind === "emoji" ? 15 : 10} fontWeight="bold" color={colors.foreground}>
        {text}
      </Text>
    </View>
  );
}

function ThreadRow(props: Rows["thread"]) {
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { thread } = props;
  const project = useAtomValue(
    environmentProjects.projectAtom({
      environmentId: thread.environmentId,
      projectId: thread.projectId,
    }),
  );
  const status = threadRowStatus(thread);
  const projectTitle = project?.title ?? "Project";
  const config = useAtomValue(serverEnvironment.configValueAtom(thread.environmentId));
  const driver =
    config?.providers.find((provider) => provider.instanceId === thread.modelSelection?.instanceId)
      ?.driver ?? null;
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
        <ProjectChip title={projectTitle} icon={project?.projectIcon} />
        <Text
          fontSize={16}
          color={theme.foreground}
          numberOfLines={1}
          ellipsizeMode="tail"
          layout={{ flex: 1 }}
        >
          {thread.title}
        </Text>
        <View layout={{ alignItems: "flex-end", gap: 5 }}>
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
          {driver === null ? null : <ProviderIcon driver={driver} size={13} />}
        </View>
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
  chips: ({ item }) => <MenuChips groups={item.data.groups} />,
  thread: ({ item }) => <ThreadRow thread={item.data.thread} nowMs={item.data.nowMs} />,
  empty: ({ item }) => <EmptyState connected={item.data.connected} />,
};

export function HomeScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const threads = useAtomValue(environmentThreadShells.navigationThreadShellsAtom);
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const [query, setQuery] = useState("");
  const targets = useAtomValue(settingsTargetsAtom);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  // apps/mobile's list chips: one machine or all, one project (by title, across machines) or all.
  const [environmentFilter, setEnvironmentFilter] = useState<string>("all");
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const projectTitles = [
    ...new Set(
      projects
        .filter(
          (project) => environmentFilter === "all" || project.environmentId === environmentFilter,
        )
        .map((project) => project.title),
    ),
  ].toSorted((left, right) => left.localeCompare(right));
  const projectTitleOf = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project.title]),
  );
  const chipGroups = [
    filterGroup(
      "Environments",
      [
        { value: "all", label: "All environments" },
        ...targets.map((target) => ({
          value: target.environmentId as string,
          label: target.label,
        })),
      ],
      environmentFilter,
      (value) => {
        setEnvironmentFilter(value);
        setProjectFilter("all");
      },
    ),
    filterGroup(
      "Projects",
      [
        { value: "all", label: "All projects" },
        ...projectTitles.map((title) => ({ value: title, label: title })),
      ],
      projectFilter,
      setProjectFilter,
    ),
  ];
  const chipsKey = `${environmentFilter}:${projectFilter}:${targets.length}:${projectTitles.join("|")}`;
  const [rows] = useState(() =>
    createListDataSource<Rows>({
      isContentEqualByType: {
        chips: (left, right) => left.key === right.key,
        thread: (left, right) =>
          left.data.thread === right.data.thread &&
          Math.floor(left.data.nowMs / 60_000) === Math.floor(right.data.nowMs / 60_000),
      },
    }),
  );

  // The native List owns its rows outside React.
  useEffect(() => {
    const nowMs = Date.now();
    const needle = query.trim().toLocaleLowerCase();
    const listed = threads
      .filter(
        (thread) =>
          thread.archivedAt === null &&
          (environmentFilter === "all" || thread.environmentId === environmentFilter) &&
          (projectFilter === "all" ||
            projectTitleOf.get(`${thread.environmentId}:${thread.projectId}`) === projectFilter) &&
          (needle === "" || thread.title.toLocaleLowerCase().includes(needle)),
      )
      .toSorted(byRecent);
    const chips =
      catalog.entries.size > 0
        ? [{ type: "chips" as const, key: `chips:${chipsKey}`, data: { groups: chipGroups } }]
        : [];
    rows.replaceData([
      ...chips,
      ...(listed.length === 0
        ? [{ type: "empty" as const, key: "empty", data: { connected: catalog.entries.size > 0 } }]
        : listed.map((thread) => ({
            type: "thread" as const,
            key: `${thread.environmentId}:${thread.id}`,
            data: { thread, nowMs },
          }))),
    ]);
  });

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: "T3 Code", brand: true }}
        search={{ placeholder: "Search chats", onChange: setQuery }}
        railCompose
      />
      <List
        dataSource={rows}
        renderers={renderers}
        estimatedItemSize={51}
        contentPadding={{
          left: insets.left,
          right: insets.right,
          top: insets.top + 4,
          bottom: insets.bottom + 16,
        }}
        layout={{ flex: 1 }}
      />
    </View>
  );
}
