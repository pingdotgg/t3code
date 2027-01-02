import { foldSearchText } from "@t3tools/shared/path";
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { createOrchestrationEnvironmentAtoms } from "@t3tools/client-runtime/state/orchestration";
import { orderPinnedEnvironmentsFirst } from "@t3tools/client-runtime/state/presentation";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  scopeProject,
  scopeThreadShell,
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  type ArchivedSnapshotEntry,
  createArchivedThreadSnapshotsAtomFamily,
  makeArchivedThreadsEnvironmentKey,
} from "@t3tools/client-runtime/state/threads";
import { threadSearchSubject } from "@t3tools/client-runtime/state/thread-search";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  foldSearchQuery,
  projectSearchPathTerm,
  rankSearchItems,
  scoreThreadSearch,
} from "@t3tools/shared/paletteSearch";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import { Fragment, useEffect, useState } from "react";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { m as mNow, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { useEnvironmentSymbol } from "../../state/environmentSymbol.ts";
import { environmentPresentations, environmentShell } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope, serverEnvironment } from "../../state/server.ts";
import { environmentThreadShells, threadEnvironment } from "../../state/threads.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { type SwipeActionSpec, SwipeActions } from "../../ui/SwipeActions.tsx";
import { filterGroup, filterMenu, NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { rem, useTextRoles } from "../../ui/typography.ts";
import { chooseOption, confirmAlert, showAlert } from "../../ui/uikit.ts";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { Note, SETTINGS_SECTION_GAP, SettingsPage } from "./controls.tsx";

const orchestration = createOrchestrationEnvironmentAtoms(connectionAtomRuntime, {
  shellState: environmentShell.stateValueAtom,
});

const archivedSnapshotAtom = (environmentId: EnvironmentId) =>
  orchestration.archivedShellSnapshot({ environmentId, input: {} });

const archivedSnapshotsAtom = createArchivedThreadSnapshotsAtomFamily({
  getSnapshotAtom: archivedSnapshotAtom,
  hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
  hiddenThreadKeysAtom: environmentThreadShells.hiddenThreadKeysAtom,
  liveThreadRefsAtom: environmentThreadShells.threadRefsAtom,
  anyEnvironmentHidingAtom: environmentThreadShells.anyEnvironmentHidingAtom,
  labelPrefix: "nitro:archived-thread-snapshots",
});

type SortOrder = "newest" | "oldest";

interface ArchivedGroup {
  readonly key: string;
  readonly project: EnvironmentProject;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
}

function archiveTimestamp(thread: EnvironmentThreadShell): number {
  const timestamp = Date.parse(thread.archivedAt ?? thread.updatedAt);
  return Number.isNaN(timestamp) ? 0 : timestamp;
}

/** apps/mobile's buildArchivedThreadGroups: archived threads by project, newest or oldest first. */
function archivedGroups(input: {
  readonly snapshots: ReadonlyArray<ArchivedSnapshotEntry>;
  readonly labels: ReadonlyMap<EnvironmentId, string>;
  readonly environmentId: EnvironmentId | null;
  readonly query: string;
  readonly sortOrder: SortOrder;
}): ReadonlyArray<ArchivedGroup> {
  const query = foldSearchText(input.query.trim());
  const foldedQuery = foldSearchQuery(input.query);
  const matches = (value: string | null | undefined) =>
    value != null && foldSearchText(value).includes(query);
  const timestampOrder = input.sortOrder === "newest" ? Order.flip(Order.Number) : Order.Number;
  const groups: ArchivedGroup[] = [];
  for (const entry of input.snapshots) {
    if (input.environmentId !== null && input.environmentId !== entry.environmentId) continue;
    const byProject = new Map<string, EnvironmentThreadShell[]>();
    for (const thread of entry.snapshot.threads) {
      if (thread.archivedAt === null) continue;
      const threads = byProject.get(thread.projectId) ?? [];
      threads.push(scopeThreadShell(entry.environmentId, thread));
      byProject.set(thread.projectId, threads);
    }
    for (const rawProject of entry.snapshot.projects) {
      const project = scopeProject(entry.environmentId, rawProject);
      const threads = byProject.get(project.id) ?? [];
      const groupMatches =
        query === "" ||
        matches(project.title) ||
        matches(projectSearchPathTerm(project.workspaceRoot)) ||
        matches(input.labels.get(entry.environmentId));
      const kept = groupMatches
        ? threads
        : rankSearchItems(threads, (thread, options) =>
            scoreThreadSearch(foldedQuery, threadSearchSubject(thread, null), 0, {
              ...options,
              picks: false,
            }),
          ).map(({ item }) => item);
      if (kept.length === 0) continue;
      groups.push({
        key: `${project.environmentId}:${project.id}`,
        project,
        threads: Arr.sort(
          kept,
          Order.mapInput(
            Order.Struct({ timestamp: timestampOrder, title: Order.String, id: Order.String }),
            (thread: EnvironmentThreadShell) => ({
              timestamp: archiveTimestamp(thread),
              title: thread.title,
              id: thread.id,
            }),
          ),
        ),
      });
    }
  }
  return Arr.sort(
    groups,
    Order.mapInput(
      Order.Struct({ timestamp: timestampOrder, title: Order.String, key: Order.String }),
      (group: ArchivedGroup) => ({
        timestamp: group.threads[0] ? archiveTimestamp(group.threads[0]) : 0,
        title: group.project.title,
        key: group.key,
      }),
    ),
  );
}

async function runThreadAction(
  action: "unarchive" | "delete" | "offload" | "restore",
  thread: EnvironmentThreadShell,
): Promise<boolean> {
  if (!readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope)) return false;
  const target = {
    environmentId: thread.environmentId,
    input: { threadId: thread.id },
  };
  if (action === "offload" || action === "restore") {
    const result = await runAtomCommand(
      appAtomRegistry,
      action === "offload"
        ? serverEnvironment.offloadArchivedThread
        : serverEnvironment.restoreRemoteArchivedThread,
      target,
    );
    if (result._tag === "Success") {
      appAtomRegistry.refresh(archivedSnapshotAtom(thread.environmentId));
      return true;
    }
    const failure = squashAtomCommandFailure(result);
    const message =
      failure instanceof Error && failure.message.trim() !== ""
        ? (errorDisplayMessage(failure, mNow) ?? failure.message)
        : action === "offload"
          ? mNow(msg("The thread could not be offloaded."))
          : mNow(msg("The thread could not be restored."));
    void showAlert(
      action === "offload"
        ? mNow(msg("Could not offload thread"))
        : mNow(msg("Could not restore thread")),
      message,
    );
    return false;
  }
  const result = await runAtomCommand(
    appAtomRegistry,
    action === "unarchive" ? threadEnvironment.unarchive : threadEnvironment.delete,
    target,
  );
  if (result._tag === "Success") {
    appAtomRegistry.refresh(archivedSnapshotAtom(thread.environmentId));
    return true;
  }
  const failure = squashAtomCommandFailure(result);
  const message =
    failure instanceof Error && failure.message.trim() !== ""
      ? (errorDisplayMessage(failure, mNow) ?? failure.message)
      : action === "unarchive"
        ? mNow(msg("The thread could not be unarchived."))
        : mNow(msg("The thread could not be deleted."));
  void showAlert(
    action === "unarchive"
      ? mNow(msg("Could not unarchive thread"))
      : mNow(msg("Could not delete thread")),
    message,
  );
  return false;
}

async function confirmDelete(thread: EnvironmentThreadShell): Promise<boolean> {
  const confirmed = await confirmAlert({
    title: mNow(msg("Delete thread?")),
    message: mNow(
      msg`“${{ title: thread.title }}” will be permanently deleted, including its terminal history.`,
    ),
    confirmTitle: mNow(msg({ context: "verb, confirms deleting a thread" })`Delete`),
    destructive: true,
  });
  return confirmed && (await runThreadAction("delete", thread));
}

function remoteCanRestore(thread: EnvironmentThreadShell): boolean {
  return (
    thread.remoteArchive?.state === "offloaded" ||
    (thread.remoteArchive?.state === "failed" && thread.remoteArchive.operation === "restore")
  );
}

function remoteCanOffload(thread: EnvironmentThreadShell): boolean {
  return (
    thread.remoteArchive == null ||
    (thread.remoteArchive.state === "failed" && thread.remoteArchive.operation === "offload")
  );
}

async function openThreadActions(thread: EnvironmentThreadShell): Promise<void> {
  const restore = remoteCanRestore(thread);
  const offload = remoteCanOffload(thread);
  const pendingRemote =
    thread.remoteArchive?.state === "offloading" || thread.remoteArchive?.state === "restoring";
  const actions: ReadonlyArray<{
    readonly action: "unarchive" | "offload" | "restore" | "delete";
    readonly title: string;
  }> = [
    ...(restore
      ? [{ action: "restore" as const, title: mNow(msg("Restore from remote")) }]
      : pendingRemote
        ? []
        : [
            {
              action: "unarchive" as const,
              title: mNow(msg({ context: "verb, swipe action" })`Unarchive`),
            },
          ]),
    ...(!restore && !pendingRemote && offload
      ? [{ action: "offload" as const, title: mNow(msg("Offload to remote")) }]
      : []),
    { action: "delete", title: mNow(msg({ context: "verb, thread action" })`Delete`) },
  ];
  const index = await chooseOption(
    thread.title,
    actions.map((entry) => ({ title: entry.title, selected: false })),
  );
  const chosen = index < 0 ? undefined : actions[index];
  if (chosen === undefined) return;
  if (chosen.action === "delete") await confirmDelete(thread);
  else await runThreadAction(chosen.action, thread);
}

function swipeActions(
  thread: EnvironmentThreadShell,
  m: MessageResolver,
): ReadonlyArray<SwipeActionSpec> {
  const restore = remoteCanRestore(thread);
  const offload = remoteCanOffload(thread);
  const pendingRemote =
    thread.remoteArchive?.state === "offloading" || thread.remoteArchive?.state === "restoring";
  return [
    ...(restore
      ? [
          {
            id: "restore",
            title: m(msg("Restore from remote")),
            accessibilityLabel: m(msg`Restore ${{ title: thread.title }} from remote storage`),
            systemImage: "arrow.down.circle",
            tone: "primary" as const,
            fullSwipe: "close" as const,
          },
        ]
      : pendingRemote
        ? []
        : [
            {
              id: "unarchive",
              title: m(msg({ context: "verb, swipe action" })`Unarchive`),
              accessibilityLabel: m(msg`Unarchive ${{ title: thread.title }}`),
              systemImage: "arrow.uturn.backward",
              tone: "primary" as const,
            },
            ...(offload
              ? [
                  {
                    id: "offload",
                    title: m(msg("Offload to remote")),
                    accessibilityLabel: m(
                      msg`Offload ${{ title: thread.title }} to remote storage`,
                    ),
                    systemImage: "arrow.up.circle",
                    tone: "primary" as const,
                    fullSwipe: "close" as const,
                  },
                ]
              : []),
          ]),
    {
      id: "delete",
      title: m(msg({ context: "verb, swipe action that deletes a thread" })`Delete`),
      accessibilityLabel: m(msg`Delete ${{ title: thread.title }}`),
      systemImage: "trash",
      tone: "danger",
    },
  ];
}

/** A row of an archived project's card, cut at the card's rounded ends. */
function ArchivedThreadRow(props: {
  readonly thread: EnvironmentThreadShell;
  readonly environmentLabel: string | undefined;
  readonly first: boolean;
  readonly last: boolean;
  readonly nowMs: number;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { thread } = props;
  const subtitle = [props.environmentLabel, thread.branch].filter((part): part is string =>
    Boolean(part),
  );
  const key = `${thread.environmentId}:${thread.id}`;
  const row = (
    <GroupedRow
      icon="archivebox.fill"
      iconColor={theme.iconMuted}
      title={thread.title}
      {...(subtitle.length === 0 ? {} : { subtitle: subtitle.join(" · ") })}
      detail={formatCompactRelativeTime(thread.archivedAt ?? thread.updatedAt, m, props.nowMs)}
      onPress={() => void openThreadActions(thread)}
    />
  );
  const radius = Platform.OS === "android" ? 28 : 24;
  return (
    <View layout={{ paddingBottom: props.last ? SETTINGS_SECTION_GAP : 0 }}>
      <View
        layout={{ overflow: "hidden" }}
        style={{
          background: theme.groupedCard,
          cornerRadius: props.first || props.last ? radius : 0,
          maskedCorners: [
            ...(props.first ? (["topLeft", "topRight"] as const) : []),
            ...(props.last ? (["bottomLeft", "bottomRight"] as const) : []),
          ],
        }}
      >
        {readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope) ? (
          <SwipeActions
            actions={swipeActions(thread, m)}
            resetKey={key}
            background={theme.groupedCard}
            onAction={async (id) => {
              if (id === "unarchive" || id === "offload" || id === "restore") {
                return runThreadAction(id, thread);
              }
              return confirmDelete(thread);
            }}
          >
            {row}
          </SwipeActions>
        ) : (
          row
        )}
      </View>
    </View>
  );
}

/** apps/mobile's Archive page: archived threads on every saved environment, with unarchive. */
export function ArchiveScreen() {
  const theme = useTheme();
  const size = useTextRoles();
  const m = useMessages();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const [query, setQuery] = useState("");
  const [environmentId, setEnvironmentId] = useState<EnvironmentId | null>(null);
  const [sortOrder, setSortOrder] = useState<SortOrder>("newest");
  const environments = orderPinnedEnvironmentsFirst(
    Arr.sort(
      [...presentations.values()]
        .filter((item) => item.entry.enabled && item.connection.phase === "connected")
        .map((item) => ({
          environmentId: item.entry.target.environmentId,
          label: item.entry.target.label,
          pinned: item.entry.pinned === true,
        })),
      Order.mapInput(Order.String, (entry: { readonly label: string }) =>
        entry.label.toLocaleLowerCase(),
      ),
    ),
    (entry) => entry.pinned,
  );
  const activeEnvironmentId = environments.some((entry) => entry.environmentId === environmentId)
    ? environmentId
    : null;
  const environmentIds = environments.map((entry) => entry.environmentId);
  const environmentKey = makeArchivedThreadsEnvironmentKey(environmentIds);
  const archive = useAtomValue(archivedSnapshotsAtom(environmentKey));
  const labels = new Map(environments.map((entry) => [entry.environmentId, entry.label]));
  const groups = archivedGroups({
    snapshots: archive.snapshots,
    labels,
    environmentId: activeEnvironmentId,
    query,
    sortOrder,
  });
  const filtered = query.trim() !== "" || activeEnvironmentId !== null;

  const refresh = () => {
    for (const id of environmentIds) appAtomRegistry.refresh(archivedSnapshotAtom(id));
  };
  const [openedWith] = useState(environmentIds);
  // Refetches each archive when the page opens, as apps/mobile does on focus.
  useEffect(() => {
    for (const id of openedWith) appAtomRegistry.refresh(archivedSnapshotAtom(id));
  }, [openedWith]);

  const symbolOf = useEnvironmentSymbol();
  const menu = filterMenu([
    filterGroup(
      m(msg({ context: "filter menu heading" })`Environment`),
      [
        { value: "all", label: m(msg("All environments")) },
        ...environments.map((entry) => ({
          value: entry.environmentId,
          label: entry.label,
          systemImage: symbolOf(entry.environmentId),
        })),
      ],
      activeEnvironmentId ?? "all",
      (value) => setEnvironmentId(value === "all" ? null : (value as EnvironmentId)),
    ),
    filterGroup(
      m(msg("Sort by archived date")),
      [
        { value: "newest", label: m(msg("Newest first")) },
        { value: "oldest", label: m(msg("Oldest first")) },
      ],
      sortOrder,
      setSortOrder,
    ),
  ]);
  const nowMs = useNowMinuteMs();

  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        search={{ placeholder: m(msg("Search archived threads")), onChange: setQuery }}
        filters={menu}
      />
      <SettingsPage
        lazy
        gap={0}
        refreshControl={{ refreshing: archive.isLoading && groups.length > 0, onRefresh: refresh }}
      >
        {archive.error === null ? null : (
          <View key="error" layout={{ paddingBottom: SETTINGS_SECTION_GAP }}>
            <GroupedSection title={m(msg("Could not load every archive"))}>
              <GroupedRow title={archive.error} tint={theme.danger} />
              <GroupedRow icon="arrow.clockwise" title={m(msg("Try again"))} onPress={refresh} />
            </GroupedSection>
          </View>
        )}
        {groups.length === 0 ? (
          archive.isLoading ? (
            <Note key="loading">{m(msg("Loading archive..."))}</Note>
          ) : (
            <View key="empty" layout={{ alignItems: "center", gap: 6, paddingTop: 48 }}>
              <Text fontSize={17} fontWeight="semibold" color={theme.foreground}>
                {filtered ? m(msg("No matching threads")) : m(msg("No archived threads"))}
              </Text>
              <Text fontSize={15} color={theme.secondary}>
                {filtered
                  ? m(msg("Try another search or environment."))
                  : m(msg("Threads you archive will appear here."))}
              </Text>
            </View>
          )
        ) : (
          groups.map((group) => {
            const environmentLabel = labels.get(group.project.environmentId);
            // One List cell per row, so a large archive only mounts the rows on screen.
            return (
              <Fragment key={group.key}>
                <Text
                  key="title"
                  fontSize={size("footnote")}
                  fontWeight="medium"
                  color={theme.muted}
                  layout={{
                    paddingLeft: Platform.OS === "android" ? 16 : rem(0.5),
                    paddingBottom: rem(0.5),
                  }}
                >
                  {environmentLabel === undefined
                    ? group.project.title
                    : `${group.project.title} · ${environmentLabel}`}
                </Text>
                {group.threads.map((thread, index) => (
                  <ArchivedThreadRow
                    key={`${thread.environmentId}:${thread.id}`}
                    thread={thread}
                    environmentLabel={environmentLabel}
                    first={index === 0}
                    last={index === group.threads.length - 1}
                    nowMs={nowMs}
                  />
                ))}
              </Fragment>
            );
          })
        )}
      </SettingsPage>
    </View>
  );
}
