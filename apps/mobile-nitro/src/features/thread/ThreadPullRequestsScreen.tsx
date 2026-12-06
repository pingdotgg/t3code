import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  pullRequestLinkProject,
  resolveLinkPullRequestInput,
} from "@t3tools/client-runtime/pull-request-link-input";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  canStartThreadPullRequestWatch,
  planThreadPullRequestMutation,
} from "@t3tools/client-runtime/thread-pull-request-compatibility";
import {
  filterAndSortPullRequestListLines,
  linkedPullRequestRepositories,
  pullRequestListLines,
  type LinkedPullRequestSort,
  type LinkedPullRequestStateFilter,
  type PullRequestListLine,
  resolveThreadPullRequestChains,
  threadPullRequestKeyOf,
} from "@t3tools/client-runtime/thread-pull-requests";
import {
  AuthOrchestrationOperateScope,
  type ScopedThreadRef,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { msg, select, type Msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { useReconciledThreadPullRequests } from "../../state/pullRequestObservations.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import {
  environmentThreadShells,
  projectAtomOrNone,
  threadEnvironment,
} from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { ContextMenu, type MenuEntry } from "../../ui/ContextMenu.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { ChipRow, FilterMenuChip } from "../../ui/MenuChips.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { copyText, prompt, showAlert } from "../../ui/uikit.ts";
import { PullRequestAvatar } from "../pull-requests/PullRequestListRow.tsx";
import {
  changeRequestTermKind,
  pullRequestStatus,
  toneColor,
} from "../pull-requests/pullRequestPresentation.ts";

const isOpenLink = (link: ThreadPullRequestLink) =>
  link.snapshot === null || link.snapshot.state === "open";

async function report(title: string, pending: Promise<AtomCommandResult<unknown, unknown>>) {
  const result = await pending;
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  void showAlert(title, errorDisplayMessage(error, mNow) ?? mNow(msg("Try again.")));
}

function LinkedPullRequestRow(props: {
  readonly line: PullRequestListLine;
  readonly menu: ReadonlyArray<MenuEntry>;
  readonly onOpen: (link: ThreadPullRequestLink) => void;
  readonly onMenu: (link: ThreadPullRequestLink, id: string) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { link, depth, stack } = props.line;
  const snapshot = link.snapshot;
  const status = snapshot === null ? null : pullRequestStatus(snapshot);
  const row = (
    <Pressable
      onPress={() => props.onOpen(link)}
      layout={{ flexDirection: "row", gap: 12, paddingLeft: 16 + Math.min(depth, 3) * 16 }}
    >
      <View layout={{ paddingTop: 12 }}>
        <Icon
          name={status?.icon ?? "arrow.triangle.pull"}
          size={18}
          color={status === null ? theme.iconMuted : toneColor(theme, status.tone)}
        />
      </View>
      <View layout={{ flex: 1, gap: 4, paddingTop: 10, paddingBottom: 10 }}>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {snapshot?.author ? <PullRequestAvatar actor={snapshot.author} size={16} /> : null}
          <Text fontSize={12} color={theme.muted} numberOfLines={1} layout={{ flexShrink: 1 }}>
            {link.repository}
          </Text>
          <Text fontSize={12} color={theme.tertiary}>
            {`#${link.number}`}
          </Text>
          <View layout={{ flex: 1 }} />
          {stack ? (
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Icon name="square.3.layers.3d" size={12} color={theme.muted} />
              <Text fontSize={11} color={theme.muted}>
                {String(stack.size)}
              </Text>
            </View>
          ) : null}
          {isOpenLink(link) && link.watch !== undefined ? (
            <Icon name="eye" size={13} color={theme.muted} />
          ) : null}
        </View>
        <Text fontSize={16} fontWeight="medium" color={theme.foreground} numberOfLines={2}>
          {snapshot?.title ?? m(msg("Waiting for host state"))}
        </Text>
        <View layout={{ height: 1, marginTop: 6 }} style={{ background: theme.borderSubtle }} />
      </View>
    </Pressable>
  );
  return (
    <ContextMenu
      title={`#${link.number} · ${link.repository}`}
      items={props.menu}
      onSelect={(id) => props.onMenu(link, id)}
    >
      {row}
    </ContextMenu>
  );
}

const STATE_OPTIONS: ReadonlyArray<{
  readonly value: LinkedPullRequestStateFilter;
  readonly label: string | Msg;
}> = [
  { value: "all", label: msg("All states") },
  { value: "open", label: msg({ context: "pull request state filter" })`Open` },
  { value: "draft", label: msg({ context: "pull request state filter" })`Draft` },
  { value: "merged", label: msg({ context: "pull request state filter" })`Merged` },
  { value: "closed", label: msg({ context: "pull request state filter" })`Closed` },
];

const SORT_OPTIONS: ReadonlyArray<{
  readonly value: LinkedPullRequestSort;
  readonly label: string | Msg;
}> = [
  { value: "updated", label: msg("Recently updated") },
  { value: "linked", label: msg("Recently linked") },
  { value: "oldest", label: msg("Oldest updated") },
  { value: "repository", label: msg({ context: "sort option" })`Repository` },
  { value: "state", label: msg({ context: "sort option" })`State` },
];

/** apps/mobile's ThreadPullRequestsSheet: the thread's linked pull requests, open ones first. */
export function ThreadPullRequestsScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["ThreadPullRequests"];
  const [threadRef] = useState<ScopedThreadRef>(() => ({
    environmentId: params.environmentId,
    threadId: params.threadId,
  }));
  const [query, setQuery] = useState("");
  const [searchResetKey, setSearchResetKey] = useState(0);
  const [stateFilter, setStateFilter] = useState<LinkedPullRequestStateFilter>("all");
  const [repositoryFilter, setRepositoryFilter] = useState<string | null>(null);
  const [sort, setSort] = useState<LinkedPullRequestSort>("updated");

  const thread = useAtomValue(environmentThreadShells.threadShellAtom(threadRef));
  const project = useAtomValue(projectAtomOrNone(threadRef.environmentId, thread?.projectId));
  const capabilities = useAtomValue(
    environmentServerConfigsAtom,
    (configs) => configs.get(threadRef.environmentId)?.environment.capabilities,
  );
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const canEdit = canOperate && capabilities !== undefined;
  const canWatch = canOperate && capabilities?.threadPullRequestWatch === true;
  const canStartWatch = canWatch && thread !== null && canStartThreadPullRequestWatch(thread);
  const terminology = sourceControlClients.get(project?.repositoryIdentity?.provider).changeRequest;
  const term = changeRequestTermKind(terminology.singular);

  const pullRequests = useReconciledThreadPullRequests(
    threadRef.environmentId,
    thread?.pullRequests,
  );
  const rawLinks = capabilities === undefined ? [] : pullRequests;
  const repositories = linkedPullRequestRepositories(rawLinks);
  const chains = resolveThreadPullRequestChains(rawLinks);
  const allLinks = pullRequestListLines(chains).map((line) => line.link);
  const lines = filterAndSortPullRequestListLines(chains, {
    query,
    state: stateFilter,
    repository: repositoryFilter,
    sort,
    openFirst: true,
  });
  const totalCount = allLinks.length;
  const openCount = allLinks.filter(isOpenLink).length;
  if (totalCount === 0 && query !== "") setQuery("");
  const hasActiveFilter =
    query.trim().length > 0 || stateFilter !== "all" || repositoryFilter !== null;
  const hasCustomView = hasActiveFilter || sort !== "updated";
  const clearFilters = () => {
    if (query !== "") {
      setQuery("");
      setSearchResetKey((count) => count + 1);
    }
    setStateFilter("all");
    setRepositoryFilter(null);
  };
  const clearAll = () => {
    clearFilters();
    setSort("updated");
  };
  const stateOption =
    STATE_OPTIONS.find((option) => option.value === stateFilter) ?? STATE_OPTIONS[0]!;
  const sortOption = SORT_OPTIONS.find((option) => option.value === sort) ?? SORT_OPTIONS[0]!;
  const activeRepoOption = repositories.find((repo) => repo.key === repositoryFilter) ?? null;

  const setLinked = (
    reference: { host: string; repository: string; number: number; url: string },
    linked: boolean,
  ) => {
    if (thread === null) return;
    const mutation = planThreadPullRequestMutation({
      capabilities,
      threadId: thread.id,
      reference,
      linked,
    });
    if (mutation === null) return;
    const { environmentId } = thread;
    void report(
      linked
        ? mNow(
            msg`${select({ term }, { mr: "Couldn't link this merge request", cr: "Couldn't link this change request", other: "Couldn't link this pull request" })}`,
          )
        : mNow(
            msg`${select({ term }, { mr: "Couldn't unlink this merge request", cr: "Couldn't unlink this change request", other: "Couldn't unlink this pull request" })}`,
          ),
      mutation.type === "thread.pull-request.link"
        ? runAtomCommand(
            appAtomRegistry,
            threadEnvironment.linkPullRequest,
            { environmentId, input: mutation.input },
            { reportFailure: false },
          )
        : runAtomCommand(
            appAtomRegistry,
            threadEnvironment.unlinkPullRequest,
            { environmentId, input: mutation.input },
            { reportFailure: false },
          ),
    );
  };

  const promptLink = async () => {
    const reference = await prompt({
      title: m(
        msg`${select({ term }, { mr: "Link merge request (URL or #123)", cr: "Link change request (URL or #123)", other: "Link pull request (URL or #123)" })}`,
      ),
      initialValue: "",
      confirmText: m(msg({ context: "verb, confirms linking a pull request" })`Link`),
    });
    if (reference === undefined || reference.trim() === "") return;
    const resolved = resolveLinkPullRequestInput(
      {
        reference,
        project: pullRequestLinkProject(project?.repositoryIdentity),
        hasProject: () => true,
      },
      mNow,
    );
    const failure = mNow(
      msg`${select({ term }, { mr: "Couldn't link this merge request", cr: "Couldn't link this change request", other: "Couldn't link this pull request" })}`,
    );
    if (resolved === null) {
      void showAlert(
        failure,
        mNow(
          msg`${select({ term }, { mr: "Use a merge request URL, 123, or #123.", cr: "Use a change request URL, 123, or #123.", other: "Use a pull request URL, 123, or #123." })}`,
        ),
      );
      return;
    }
    if ("error" in resolved) {
      void showAlert(failure, resolved.error);
      return;
    }
    setLinked(resolved.link, true);
  };

  const menu = (link: ThreadPullRequestLink): MenuEntry[] => {
    const watching = link.watch !== undefined;
    return [
      { id: "copy", title: m(msg("Copy link")), systemImage: "link" },
      { id: "browser", title: m(msg("Open in browser")), systemImage: "safari" },
      ...((watching ? canWatch : canStartWatch) && isOpenLink(link)
        ? [
            {
              id: "watch",
              title: watching ? m(msg("Stop watching")) : m(msg("Watch for changes")),
              systemImage: watching ? "eye.slash" : "eye",
            },
          ]
        : []),
      ...(canEdit
        ? [
            {
              id: "unlink",
              title:
                link.source === "stack"
                  ? m(msg("Dismiss from thread"))
                  : m(msg("Unlink from thread")),
              systemImage: "xmark",
              destructive: true,
            },
          ]
        : []),
    ];
  };

  const onMenu = (link: ThreadPullRequestLink, id: string) => {
    if (id === "copy") copyText(link.url);
    else if (id === "browser") openUrl(link.url);
    else if (id === "unlink") setLinked(link, false);
    else if (id === "watch" && thread !== null)
      void report(
        mNow(msg("Couldn't change watching")),
        runAtomCommand(
          appAtomRegistry,
          threadEnvironment.watchPullRequest,
          {
            environmentId: thread.environmentId,
            input: {
              threadId: thread.id,
              host: link.host,
              repository: link.repository,
              number: link.number,
              watching: link.watch === undefined,
            },
          },
          { reportFailure: false },
        ),
      );
  };

  const open = (link: ThreadPullRequestLink) => {
    if (thread === null) return;
    navigation.replace("PullRequest", {
      environmentId: thread.environmentId,
      projectId: thread.projectId,
      host: link.host,
      repository: link.repository,
      number: link.number,
      title: link.snapshot?.title ?? `#${link.number}`,
    });
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        key={searchResetKey}
        title={{
          text: m(
            msg`${select({ term }, { mr: "Linked merge requests", cr: "Linked change requests", other: "Linked pull requests" })}`,
          ),
        }}
        {...(totalCount > 0
          ? {
              search: {
                placeholder: m(msg("Search linked items")),
                onChange: setQuery,
              },
            }
          : {})}
        {...(canEdit
          ? {
              actions: {
                items: [
                  {
                    id: "link",
                    title: m(
                      msg`${select({ term }, { mr: "Link merge request", cr: "Link change request", other: "Link pull request" })}`,
                    ),
                    systemImage: "plus",
                  },
                ],
                onSelect: () => void promptLink(),
              },
            }
          : {})}
      />
      <ScrollPage paddingHorizontal={8} paddingBottom={24}>
        {totalCount > 0 ? (
          <ChipRow key="filters" inset={8}>
            <FilterMenuChip
              key="state"
              label={m(stateOption.label)}
              accessibilityTitle={m(msg("Filter by state"))}
              active={stateFilter !== "all"}
              items={STATE_OPTIONS.map((option) => ({
                id: option.value,
                title: m(option.label),
                group: "state",
                on: option.value === stateFilter,
              }))}
              onSelect={(next) => setStateFilter(next as LinkedPullRequestStateFilter)}
            />
            {repositories.length > 1 || repositoryFilter !== null ? (
              <FilterMenuChip
                key="repository"
                label={
                  activeRepoOption?.label ??
                  repositoryFilter ??
                  m(msg({ context: "filter menu" })`Repository`)
                }
                accessibilityTitle={m(msg("Filter by repository"))}
                active={repositoryFilter !== null}
                items={[
                  {
                    id: "",
                    title: m(msg("All repositories")),
                    group: "repository",
                    on: repositoryFilter === null,
                  },
                  ...repositories.map((repo) => ({
                    id: repo.key,
                    title: `${repo.label} (${repo.count})`,
                    group: "repository",
                    on: repo.key === repositoryFilter,
                  })),
                ]}
                onSelect={(next) => setRepositoryFilter(next === "" ? null : next)}
              />
            ) : null}
            <FilterMenuChip
              key="sort"
              label={m(sortOption.label)}
              leadingIcon="arrow.up.arrow.down"
              accessibilityTitle={m(msg("Sort linked items"))}
              active={sort !== "updated"}
              items={SORT_OPTIONS.map((option) => ({
                id: option.value,
                title: m(option.label),
                group: "sort",
                on: option.value === sort,
              }))}
              onSelect={(next) => setSort(next as LinkedPullRequestSort)}
            />
          </ChipRow>
        ) : null}
        {totalCount === 0 ? (
          <Text
            key="empty"
            fontSize={14}
            color={theme.muted}
            textAlign="center"
            layout={{ paddingTop: 24 }}
          >
            {m(
              msg`${select({ term }, { mr: "No linked merge requests.", cr: "No linked change requests.", other: "No linked pull requests." })}`,
            )}
          </Text>
        ) : lines.length === 0 ? (
          <View
            key="no-matches"
            layout={{ alignItems: "center", gap: 12, paddingTop: 28, paddingHorizontal: 16 }}
          >
            <Text fontSize={14} color={theme.muted} textAlign="center">
              {m(msg("No matching linked items."))}
            </Text>
            {hasActiveFilter ? (
              <Button
                label={m(msg("Clear filters"))}
                tone="secondary"
                compact
                onPress={clearFilters}
              />
            ) : null}
          </View>
        ) : (
          <>
            <View
              key="summary"
              layout={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingLeft: 16,
                paddingRight: 16,
                paddingTop: 4,
                paddingBottom: 4,
              }}
            >
              <Text fontSize={12} color={theme.muted}>
                {hasActiveFilter
                  ? m(msg`${{ shown: lines.length }} of ${{ total: totalCount }} shown`)
                  : m(msg`${{ open: openCount }} open · ${{ linked: totalCount }} linked`)}
              </Text>
              {hasCustomView ? (
                <Pressable
                  onPress={clearAll}
                  layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}
                >
                  <Icon name="xmark" size={11} color={theme.muted} />
                  <Text fontSize={12} fontWeight="medium" color={theme.muted}>
                    {m(msg("Reset"))}
                  </Text>
                </Pressable>
              ) : null}
            </View>
            {lines.map((line) => (
              <LinkedPullRequestRow
                key={threadPullRequestKeyOf(line.link)}
                line={line}
                menu={menu(line.link)}
                onOpen={open}
                onMenu={onMenu}
              />
            ))}
          </>
        )}
      </ScrollPage>
    </View>
  );
}
