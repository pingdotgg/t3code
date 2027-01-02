import { useAtomValue } from "@effect/atom-react";
import { scheduledTaskDestinationRows } from "@t3tools/client-runtime/scheduled-task-destination";
import {
  scheduledTaskBaseBranches,
  scheduledTaskWorktreeBaseRef,
} from "@t3tools/client-runtime/scheduled-task-worktree";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { quietThreadShellList } from "@t3tools/client-runtime/state/threads";
import { appendBranchPageCursor, summarizeBranchRefPages } from "@t3tools/client-runtime/state/vcs";
import {
  trimAsciiWhitespace,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { VcsListRefsInput, VcsRef } from "@t3tools/contracts/git";
import { sanitizeNewRefName } from "@t3tools/shared/git";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useEffect, useMemo, useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { formatQueryError } from "../../state/forge.ts";
import { useThreadSearch } from "../../state/threadList.ts";
import {
  environmentProjects,
  environmentThreadShells,
  threadFamilies,
} from "../../state/threads.ts";
import { vcsEnvironment } from "../../state/vcs.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard } from "../../ui/uikit.ts";
import { ListMessage, TextButton } from "../forge/ForgeUI.tsx";
import { ChoiceRow, Note, SettingsPage, ToggleRow } from "./controls.tsx";
import { scheduledTaskEditorAtom, updateScheduledTaskEditorDraft } from "./scheduledTaskDraft.ts";

const NO_THREAD_SHELL = Atom.make(null);
const NO_THREAD_FAMILY = Atom.make(AsyncResult.initial<never, never>());
const PAGE_SIZE = 100;
const FIRST_PAGE: ReadonlyArray<number | undefined> = [undefined];
const NO_BRANCHES: ReadonlyArray<VcsRef> = [];
const NO_PAGES = Atom.make(summarizeBranchRefPages<unknown>([]));

export function useScheduledTaskThread(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
) {
  const shell = useAtomValue(
    environmentId !== null && threadId !== null
      ? environmentThreadShells.quietThreadShellAtom({ environmentId, threadId })
      : NO_THREAD_SHELL,
  );
  // The shell can omit older settled threads; their family read still carries the row.
  const family = useAtomValue(
    environmentId !== null && threadId !== null && shell === null
      ? threadFamilies.familyAtom(environmentId, threadId)
      : NO_THREAD_FAMILY,
  );
  return (
    shell ??
    AsyncResult.getOrElse(family, () => null)?.threads.find((row) => row.id === threadId) ??
    null
  );
}

export function useScheduledTaskDestinationLabel(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): string {
  const m = useMessages();
  const thread = useScheduledTaskThread(environmentId, threadId);
  if (environmentId === null || threadId === null) return m(msg("Started by the first run"));
  return thread?.title.trim() || m(msg`Thread ${{ id: threadId }}`);
}

function branchBadge(
  branch: VcsRef,
  project: EnvironmentProject | null,
  m: MessageResolver,
): string | undefined {
  if (branch.current) {
    return m(msg({ context: "branch badge, the checked-out branch" })`current`);
  }
  if (branch.worktreePath && branch.worktreePath !== project?.workspaceRoot) {
    return m(msg({ context: "branch badge, checked out in another worktree" })`worktree`);
  }
  if (branch.isRemote) {
    return m(msg({ context: "branch badge, a remote-tracking branch" })`remote`);
  }
  if (branch.isDefault) {
    return m(msg({ context: "branch badge, the repository default branch" })`default`);
  }
  return undefined;
}

export function useScheduledTaskBranches(
  environmentId: EnvironmentId | null,
  cwd: string | null,
  query: string,
  m?: MessageResolver,
  refKind?: VcsListRefsInput["refKind"],
) {
  const targetKey =
    environmentId === null || cwd === null || cwd === ""
      ? null
      : JSON.stringify([environmentId, cwd, query, refKind]);
  const [pagination, setPagination] = useState<{
    readonly targetKey: string | null;
    readonly cursors: ReadonlyArray<number | undefined>;
  }>({ targetKey, cursors: FIRST_PAGE });
  const cursors = pagination.targetKey === targetKey ? pagination.cursors : FIRST_PAGE;
  const pagesAtom = useMemo(
    () =>
      environmentId === null || cwd === null || cwd === ""
        ? NO_PAGES
        : Atom.make((get) =>
            summarizeBranchRefPages(
              cursors.map((cursor) =>
                get(
                  vcsEnvironment.listRefs({
                    environmentId,
                    input: {
                      cwd,
                      limit: PAGE_SIZE,
                      ...(refKind === undefined ? {} : { refKind }),
                      ...(query.length > 0 ? { query } : {}),
                      ...(cursor === undefined ? {} : { cursor }),
                    },
                  }),
                ),
              ),
            ),
          ),
    [cursors, cwd, environmentId, query, refKind],
  );
  const pages = useAtomValue(pagesAtom);
  const nextCursor = pages.loadingMore ? null : (pages.data?.nextCursor ?? null);
  return {
    branches: pages.data?.refs ?? NO_BRANCHES,
    loaded: pages.data !== null,
    loading: pages.loadingInitial || pages.loadingMore,
    error: pages.failed !== undefined ? formatQueryError(pages.failed.cause, m) : null,
    loadMore:
      targetKey === null || nextCursor === null
        ? null
        : () =>
            setPagination((current) => {
              const currentCursors = current.targetKey === targetKey ? current.cursors : FIRST_PAGE;
              return {
                targetKey,
                cursors: appendBranchPageCursor(currentCursors, nextCursor),
              };
            }),
  };
}

function MoreRow(props: { readonly onLoad: () => void }) {
  const m = useMessages();
  useEffect(() => {
    props.onLoad();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- once per mounted footer
  }, []);
  return <TextButton label={m(msg("Load more"))} onPress={props.onLoad} />;
}

function MissingDraft() {
  const m = useMessages();
  return (
    <SettingsPage>
      <Note>{m(msg("Open a scheduled task form first."))}</Note>
    </SettingsPage>
  );
}

export function ScheduledTaskBranchScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation();
  const session = useAtomValue(scheduledTaskEditorAtom);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const [query, setQuery] = useState("");
  const sanitizedQuery = sanitizeNewRefName(query);

  const project =
    session === null
      ? null
      : (projects.find(
          (entry) =>
            entry.environmentId === session.environmentId && entry.id === session.draft.projectId,
        ) ?? null);
  const pages = useScheduledTaskBranches(
    session?.environmentId ?? null,
    project?.workspaceRoot ?? null,
    sanitizedQuery,
    m,
    "local",
  );
  // The editor already loaded this page to save an automatic base, so it also shows first.
  const automaticBaseRef = session !== null && !trimAsciiWhitespace(session.draft.baseRef);
  const firstPage = useScheduledTaskBranches(
    session?.environmentId ?? null,
    automaticBaseRef ? (project?.workspaceRoot ?? null) : null,
    "",
    m,
  );

  if (session === null) return <MissingDraft />;

  const visibleBranches = scheduledTaskBaseBranches(
    pages.loaded || sanitizedQuery.length > 0 ? pages.branches : firstPage.branches,
    query,
  );
  const selectedBranchName =
    !automaticBaseRef || sanitizedQuery.length > 0 || !firstPage.loaded
      ? session.draft.baseRef
      : scheduledTaskWorktreeBaseRef("", firstPage.branches);

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(msg("Base branch")) }}
        search={{ placeholder: m(msg("Find a branch")), onChange: setQuery, debounceMs: 150 }}
      />
      <ScrollPage lazy paddingTop={12} paddingBottom={24}>
        <View key="origin" layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 12 }}>
          <GroupedSection
            footer={m(msg("Fetches the base branch and starts the worktree from its remote."))}
          >
            <ToggleRow
              title={m(msg("Start from remote"))}
              value={session.draft.startFromOrigin}
              onChange={(startFromOrigin) =>
                updateScheduledTaskEditorDraft((current) => ({ ...current, startFromOrigin }))
              }
            />
          </GroupedSection>
        </View>
        {visibleBranches.length === 0 ? (
          <ListMessage
            key="empty"
            icon="arrow.triangle.branch"
            title={
              pages.loading
                ? m(msg("Loading branches…"))
                : project === null
                  ? m(msg("This project is no longer available."))
                  : pages.error !== null
                    ? m(msg("Couldn't load branches"))
                    : sanitizedQuery.length > 0
                      ? m(msg("No matching branches"))
                      : m(msg("No branches found"))
            }
            {...(pages.error !== null ? { detail: pages.error } : {})}
          />
        ) : (
          visibleBranches.map((branch) => {
            const subtitle = branchBadge(branch, project, m);
            const selected = branch.name === selectedBranchName;
            return (
              <Pressable
                key={branch.name}
                onPress={() => {
                  dismissKeyboard();
                  updateScheduledTaskEditorDraft((current) => ({
                    ...current,
                    baseRef: branch.name,
                  }));
                  navigation.goBack();
                }}
              >
                <View
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 12,
                    minHeight: 52,
                    paddingLeft: 20,
                    paddingRight: 20,
                    paddingTop: 6,
                    paddingBottom: 6,
                  }}
                >
                  <Icon name="arrow.triangle.branch" size={16} color={theme.iconMuted} />
                  <View layout={{ flex: 1, gap: 2 }}>
                    <Text
                      fontSize={16}
                      color={theme.foreground}
                      numberOfLines={1}
                      iosRenderer="label"
                      ellipsizeMode="tail"
                    >
                      {branch.name}
                    </Text>
                    {subtitle === undefined ? null : (
                      <Text fontSize={12} color={theme.muted} numberOfLines={1} iosRenderer="label">
                        {subtitle}
                      </Text>
                    )}
                  </View>
                  {selected ? <Icon name="checkmark" size={16} color={theme.icon} /> : null}
                </View>
              </Pressable>
            );
          })
        )}
        {visibleBranches.length > 0 && pages.error !== null ? (
          <Text
            key="page-error"
            fontSize={13}
            color={theme.secondary}
            numberOfLines={0}
            layout={{ paddingLeft: 20, paddingRight: 20, paddingTop: 4, paddingBottom: 8 }}
          >
            {pages.error}
          </Text>
        ) : null}
        {pages.loadMore === null ? null : (
          <MoreRow key={`more:${pages.branches.length}`} onLoad={pages.loadMore} />
        )}
      </ScrollPage>
    </View>
  );
}

// Only this screen reads it, so it reseeds from live rows each time the screen opens.
const destinationThreadShellsAtom = quietThreadShellList(
  environmentThreadShells.visibleThreadShellsAtom,
);

export function ScheduledTaskThreadScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation();
  const session = useAtomValue(scheduledTaskEditorAtom);
  const shells = useAtomValue(destinationThreadShellsAtom);
  const [query, setQuery] = useState("");

  const environmentId = session?.environmentId ?? null;
  const projectId = session?.draft.projectId ?? null;
  const threadId = session?.draft.threadId ?? null;
  const currentLabel = useScheduledTaskDestinationLabel(environmentId, threadId);

  useThreadSearch(
    environmentId !== null && projectId !== null ? [environmentId] : [],
    query,
    environmentId === null || projectId === null
      ? { titlesOnly: true }
      : { titlesOnly: true, projectIdsByEnvironment: { [environmentId]: [projectId] } },
  );

  if (session === null) return <MissingDraft />;

  const rows = scheduledTaskDestinationRows(shells, {
    environmentId,
    projectId,
    current: threadId === null ? null : { id: threadId, title: currentLabel },
    query,
    untitledTitle: m(msg("Untitled thread")),
  });

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(msg("Destination")) }}
        search={{
          placeholder: m(msg("Search threads, including older ones")),
          onChange: setQuery,
          debounceMs: 150,
        }}
      />
      <ScrollPage paddingTop={16} paddingBottom={28} gap={16}>
        {rows.length === 0 ? (
          <ListMessage key="empty" icon="bubble.left" title={m(msg("No matching threads"))} />
        ) : (
          <View key="list" layout={{ paddingLeft: 16, paddingRight: 16 }}>
            <GroupedSection>
              {rows.map((row) => (
                <ChoiceRow
                  key={row.id}
                  title={row.title}
                  selected={row.id === threadId}
                  onPress={() => {
                    dismissKeyboard();
                    if (row.id !== threadId) {
                      updateScheduledTaskEditorDraft((current) => ({
                        ...current,
                        threadId: row.id,
                        // A live update can switch the task to a new thread each run while this is open.
                        threadMode:
                          current.threadMode === "new_thread" ? "continue" : current.threadMode,
                      }));
                    }
                    navigation.goBack();
                  }}
                />
              ))}
            </GroupedSection>
          </View>
        )}
      </ScrollPage>
    </View>
  );
}
