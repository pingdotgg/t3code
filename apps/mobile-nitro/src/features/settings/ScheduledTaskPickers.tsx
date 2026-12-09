import { useAtomValue } from "@effect/atom-react";
import { scheduledTaskBaseBranches, scheduledTaskWorktreeBaseRef } from "@t2code/client-runtime/scheduled-task-worktree";
import type { EnvironmentProject } from "@t2code/client-runtime/state/shell";
import { trimAsciiWhitespace, type EnvironmentId, type ThreadId } from "@t2code/contracts/baseSchemas";
import type { VcsListRefsResult, VcsRef } from "@t2code/contracts/git";
import { sanitizeNewRefName } from "@t2code/shared/git";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { filterSearchableThreads, threadTitleMatchesQuery } from "@t2code/client-runtime/state/thread-search";
import { msg } from "gt-i18n";
import { useEffect, useMemo, useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { formatQueryError } from "../../state/forge.ts";
import { useThreadSearch } from "../../state/threadList.ts";
import { environmentProjects, environmentThreadShells, threadFamilies } from "../../state/threads.ts";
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
import { moveDraftToThread, scheduledTaskEditorAtom, unbindDraftFromThread, updateScheduledTaskEditorDraft } from "./scheduledTaskDraft.ts";

export const NEW_THREAD_DESTINATION_LABEL = msg("New thread each run");

const NO_THREAD_SHELL = Atom.make(null);
const NO_THREAD_FAMILY = Atom.make(AsyncResult.initial<never, never>());
const PAGE_SIZE = 100;
const FIRST_PAGE: ReadonlyArray<number | undefined> = [undefined];
const NO_PAGES = Atom.make<ReadonlyArray<AsyncResult.AsyncResult<VcsListRefsResult, unknown>>>([]);

export function useScheduledTaskThread(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
) {
  const shell = useAtomValue(
    environmentId !== null && threadId !== null
      ? environmentThreadShells.threadShellAtom({ environmentId, threadId })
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
  if (environmentId === null || threadId === null) return m(NEW_THREAD_DESTINATION_LABEL);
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
) {
  const [pagination, setPagination] = useState<{
    readonly query: string;
    readonly cursors: ReadonlyArray<number | undefined>;
  }>({ query, cursors: FIRST_PAGE });
  const cursors = pagination.query === query ? pagination.cursors : FIRST_PAGE;
  const pagesAtom = useMemo(
    () =>
      environmentId === null || cwd === null || cwd === ""
        ? NO_PAGES
        : Atom.make((get) =>
            cursors.map((cursor) =>
              get(
                vcsEnvironment.listRefs({
                  environmentId,
                  input: {
                    cwd,
                    limit: PAGE_SIZE,
                    ...(query.length > 0 ? { query } : {}),
                    ...(cursor === undefined ? {} : { cursor }),
                  },
                }),
              ),
            ),
          ),
    [cursors, cwd, environmentId, query],
  );
  const results = useAtomValue(pagesAtom);
  const pages = results.flatMap((result) => {
    const page = AsyncResult.getOrElse(result, () => null);
    return page === null ? [] : [page];
  });
  const refs = new Map<string, VcsRef>();
  for (const page of pages) for (const ref of page.refs) refs.set(ref.name, ref);
  const failed = results.find((result) => result._tag === "Failure");
  const nextCursor = pages.length === results.length ? (pages.at(-1)?.nextCursor ?? null) : null;
  return {
    branches: [...refs.values()],
    loaded: pages.length > 0,
    loading: results.length > 0 && pages.length < results.length && failed === undefined,
    error: failed?._tag === "Failure" ? formatQueryError(failed.cause) : null,
    loadMore:
      nextCursor === null
        ? null
        : () => setPagination({ query, cursors: [...cursors, nextCursor] }),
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
  );

  if (session === null) return <MissingDraft />;

  const visibleBranches = scheduledTaskBaseBranches(pages.branches, query);
  const selectedBranchName =
    trimAsciiWhitespace(session.draft.baseRef) || sanitizedQuery.length > 0 || !pages.loaded
      ? session.draft.baseRef
      : scheduledTaskWorktreeBaseRef("", pages.branches);

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(msg("Base branch")) }}
        search={{ placeholder: m(msg("Find a branch")), onChange: setQuery, debounceMs: 150 }}
      />
      <ScrollPage paddingTop={12} paddingBottom={24}>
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
        {pages.loadMore === null ? null : (
          <MoreRow key={`more:${visibleBranches.length}`} onLoad={pages.loadMore} />
        )}
      </ScrollPage>
    </View>
  );
}

export function ScheduledTaskThreadScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation();
  const session = useAtomValue(scheduledTaskEditorAtom);
  const shells = useAtomValue(environmentThreadShells.threadShellsAtom);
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

  const needle = query.trim();
  const rows = [
    ...(needle
      ? []
      : [{ key: "new-thread", title: m(NEW_THREAD_DESTINATION_LABEL), thread: null }]),
    ...(threadId !== null && threadTitleMatchesQuery(currentLabel, needle)
      ? [{ key: threadId, title: currentLabel, thread: null }]
      : []),
    ...filterSearchableThreads(shells)
      .filter(
        (thread) =>
          thread.environmentId === environmentId &&
          thread.projectId === projectId &&
          thread.id !== threadId &&
          threadTitleMatchesQuery(thread.title, needle),
      )
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .map((thread) => ({
        key: thread.id,
        title: thread.title.trim() || m(msg("Untitled thread")),
        thread,
      })),
  ];
  const selectedKey = threadId ?? (session.draft.threadMode === "new_thread" ? "new-thread" : null);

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
                  key={row.key}
                  title={row.title}
                  selected={row.key === selectedKey}
                  onPress={() => {
                    dismissKeyboard();
                    if (row.key !== selectedKey) {
                      updateScheduledTaskEditorDraft((current) =>
                        row.thread
                          ? moveDraftToThread(current, row.thread)
                          : { ...unbindDraftFromThread(current), threadMode: "new_thread" },
                      );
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
