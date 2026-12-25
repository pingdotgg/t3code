import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t2code/contracts/environment";
import type { PullRequestRef, PullRequestSummary } from "@t2code/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t2code/contracts/threadPullRequest";
import {
  LINKED_PULL_REQUEST_SORTS,
  type LinkedPullRequestSort,
  type PullRequestListLine,
  type PullRequestRankStatus,
  pullRequestListLines,
  resolveThreadPullRequestChains,
  sortPullRequestListLines,
  visibleThreadPullRequests,
} from "@t2code/client-runtime/thread-pull-requests";
import { canStartThreadPullRequestWatch } from "@t2code/client-runtime/thread-pull-request-compatibility";
import * as Schema from "effect/Schema";
import { ArrowDownUpIcon, HashIcon, PlusIcon } from "lucide-react";
import { LegendList } from "@legendapp/list/react";
import { msg, T, useGT, useMessages, Var, plural, part } from "gt-react";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import type { Unresolved } from "~/i18n/messages";
import { pullRequestLinkPanelTarget } from "~/lib/openPullRequestLink";
import { useClientSettings } from "~/hooks/useSettings";
import { usePrimaryEnvironmentId } from "~/state/environments";
import {
  linkedThreadPullRequestReference,
  sharedPullRequestSummaryAtom,
} from "~/state/pullRequests";
import { usePullRequestIntentPrefetch } from "./usePullRequestIntentPrefetch";
import { cn } from "~/lib/utils";
import { useProjects, useServerConfigs, useQuietThreadShell } from "~/state/entities";
import { PullRequestsUnavailableState } from "./PullRequestsUnavailableState";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { RelativeTime } from "~/components/RelativeTime";
import { ThreadDetailsIssueRows } from "../chat/ThreadDetailsIssueRows";
import { Button } from "../ui/button";
import { MiddleTruncate } from "../ui/middle-truncate";
import { openLinkPullRequestDialog } from "./LinkPullRequestDialog";
import { PullRequestCompactFilterMenu } from "./PullRequestCompactFilterMenu";
import type { PullRequestFilterOption } from "./PullRequestListFilters";
import { resolveFilterOptions, SORT_OPTIONS } from "./pullRequestListOptions";
import { PullRequestGlyph } from "./pullRequestIcons";
import { PullRequestSpeedModeContext, usePullRequestSpeedMode } from "./PullRequestSpeedActions";
import { LinkRow } from "./ThreadPullRequestLinkRow";

const SORT_STORAGE_KEY = "t3code.linkedPullRequestsSort";
const SortSchema = Schema.Literals(LINKED_PULL_REQUEST_SORTS);
const [readySort, blockedSort, updatedSort] = SORT_OPTIONS;
const LINKED_SORT_OPTIONS = [
  readySort,
  blockedSort,
  updatedSort,
  {
    value: "number",
    label: msg({ context: "sort order, by pull request number" })`Number`,
    Icon: HashIcon,
  },
] as const satisfies ReadonlyArray<Unresolved<PullRequestFilterOption<LinkedPullRequestSort>>>;

function latestSyncedAt(links: ReadonlyArray<ThreadPullRequestLink>): string | null {
  let latest: string | null = null;
  for (const link of links) {
    const at = link.snapshot?.syncedAt;
    if (at !== undefined && (latest === null || at > latest)) latest = at;
  }
  return latest;
}

const linkKey = ({ host, repository, number }: PullRequestRef | ThreadPullRequestLink) =>
  `${host}/${repository}#${number}`;
const lineKey = (line: PullRequestListLine) => linkKey(line.link);

export function ThreadPullRequestsPanel({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const configs = useServerConfigs();
  if (configs.get(threadRef.environmentId) === undefined) {
    return (
      <PullRequestsUnavailableState
        title={gt`Linked items unavailable`}
        error={gt`The thread's environment is not available.`}
      />
    );
  }
  return <EnabledThreadPullRequestsPanel threadRef={threadRef} />;
}

const linkedOpenCountAtom = Atom.family((key: string) => {
  const [environmentId, entries] = JSON.parse(key) as [
    EnvironmentId,
    ReadonlyArray<readonly [PullRequestRef | null, PullRequestSummary["state"]]>,
  ];
  return Atom.make(
    (get) =>
      entries.filter(
        ([reference, fallback]) =>
          (get(sharedPullRequestSummaryAtom(environmentId, reference, true))?.state ?? fallback) ===
          "open",
      ).length,
  );
});

const linkedLiveStatusesAtom = Atom.family((key: string) => {
  const [environmentId, references] = JSON.parse(key) as [
    EnvironmentId,
    ReadonlyArray<PullRequestRef>,
  ];
  return Atom.make((get) =>
    JSON.stringify(
      Object.fromEntries(
        references.flatMap((reference) => {
          const live = get(sharedPullRequestSummaryAtom(environmentId, reference, true));
          return live === null
            ? []
            : [
                [
                  linkKey(reference),
                  {
                    state: live.state,
                    mergeability: live.mergeability,
                    reviewDecision: live.reviewDecision,
                    checksState: live.checksState,
                    isDraft: live.isDraft,
                  },
                ],
              ];
        }),
      ),
    ),
  );
});

function EnabledThreadPullRequestsPanel({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const resolve = useMessages();
  const thread = useQuietThreadShell(threadRef);
  const issues = thread?.issues ?? [];
  const projects = useProjects();
  const [sort, setSort] = useLocalStorage(SORT_STORAGE_KEY, "updated", SortSchema);
  const rawLinks = thread?.pullRequests ?? [];
  const links = visibleThreadPullRequests(rawLinks);
  const lastSynced = latestSyncedAt(links);
  const linkCount = links.length;
  const showRepository = new Set(links.map((link) => `${link.host}/${link.repository}`)).size > 1;
  // Rows drop a lone repository, so name it once where keyboard and touch users can read it.
  const sharedRepository = showRepository ? null : (links[0]?.repository ?? null);
  const sharedRepositoryLabel =
    sharedRepository === null ? null : (
      <span className="flex min-w-0 font-mono font-normal">
        <MiddleTruncate value={sharedRepository} />
      </span>
    );
  const speedMode = usePullRequestSpeedMode();
  const openLinkDialog = () => openLinkPullRequestDialog(threadRef);
  const unlink = useAtomCommand(threadEnvironment.unlinkPullRequest, { reportFailure: true });
  const watch = useAtomCommand(threadEnvironment.watchPullRequest, { reportFailure: true });
  const capabilities = useServerConfigs().get(threadRef.environmentId)?.environment.capabilities;
  const references = new Map(
    links.map((link) => [
      link,
      capabilities === undefined
        ? null
        : linkedThreadPullRequestReference(
            projects,
            threadRef.environmentId,
            thread?.projectId ?? null,
            link,
          ),
    ]),
  );
  const liveStatusesJson = useAtomValue(
    linkedLiveStatusesAtom(
      JSON.stringify([
        threadRef.environmentId,
        sort === "blocked" || sort === "ready"
          ? links.flatMap((link) => references.get(link) ?? [])
          : [],
      ]),
    ),
  );
  const liveStatuses = JSON.parse(liveStatusesJson) as Record<
    string,
    PullRequestRankStatus | undefined
  >;
  // Derive lines with no hook in between to preserve compiler caching and avoid LegendList renders.
  const chains = resolveThreadPullRequestChains(rawLinks);
  const lines = sortPullRequestListLines(pullRequestListLines(chains), sort, (link) => {
    const live = liveStatuses[linkKey(link)];
    return live ? { ...link.snapshot, ...live } : link.snapshot;
  });
  const openCount = useAtomValue(
    linkedOpenCountAtom(
      JSON.stringify([
        threadRef.environmentId,
        links.map((link) => [references.get(link) ?? null, link.snapshot?.state ?? "open"]),
      ]),
    ),
  );
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const opensInApp = useClientSettings((settings) => settings.pullRequestLinksOpenInApp);
  const prefetch = usePullRequestIntentPrefetch((target) =>
    links.some(
      (link) =>
        link.number === target.number &&
        link.repository.toLowerCase() === target.repository.toLowerCase(),
    ),
  );
  const intendLink = (link: ThreadPullRequestLink | null) => {
    const target =
      link === null || !opensInApp
        ? null
        : pullRequestLinkPanelTarget({
            url: link.url,
            environmentId: threadRef.environmentId,
            projectId: thread?.projectId,
            primaryEnvironmentId,
            lendHostProject: true,
          });
    prefetch(
      target?.host === undefined
        ? null
        : {
            environmentId: target.project.environmentId,
            projectId: target.project.id,
            host: target.host,
            repository: target.repository,
            number: target.number,
          },
    );
  };
  const supportsWatch = capabilities?.threadPullRequestWatch === true;
  const canStartWatch = thread !== null && canStartThreadPullRequestWatch(thread);
  const handleUnlink = (link: ThreadPullRequestLink) => {
    void unlink({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        host: link.host,
        repository: link.repository,
        number: link.number,
      },
    });
  };
  const handleSetWatching = (link: ThreadPullRequestLink, watching: boolean) => {
    void watch({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        host: link.host,
        repository: link.repository,
        number: link.number,
        watching,
      },
    });
  };

  // Legend rows update only for data/extraData changes; include all external inputs.
  const rowInputs = {
    speedMode,
    references,
    supportsWatch,
    thread,
    opensInApp,
    primaryEnvironmentId,
  };

  const sortMenu =
    chains.length > 1 ? (
      <PullRequestCompactFilterMenu
        label={gt`Sort pull requests`}
        triggerIcon={<ArrowDownUpIcon aria-hidden className="size-3.5" />}
        triggerLabel={gt({ context: "verb, sort a list" })`Sort`}
        outlined
        small
        value={sort}
        options={resolveFilterOptions(LINKED_SORT_OPTIONS, resolve)}
        onChange={setSort}
        className="shrink-0"
      />
    ) : null;

  if (linkCount === 0 && issues.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
        <PullRequestGlyph.link aria-hidden className="size-6 text-muted-foreground/60" />
        <p className="text-sm font-medium">
          <T>No linked pull requests</T>
        </p>
        <p className="max-w-60 text-xs text-muted-foreground">
          <T>
            Pull requests the agent opens from this thread land here. Link one yourself from a URL
            or a number.
          </T>
        </p>
        <Button size="sm" variant="outline" onClick={openLinkDialog}>
          <PlusIcon className="size-3.5" />
          <T>Link pull request</T>
        </Button>
      </div>
    );
  }

  return (
    <PullRequestSpeedModeContext value={speedMode}>
      <div className="flex h-full min-h-0 flex-col">
        {/* Threads that run a stack or a sweep link hundreds of pull requests; only the rows in
          view are mounted. */}
        <LegendList<PullRequestListLine>
          data={lines}
          keyExtractor={lineKey}
          extraData={rowInputs}
          ListHeaderComponent={
            issues.length > 0 ? (
              <>
                <section aria-label={gt`Linked issues`} className="flex flex-col">
                  <h2 className="px-2 py-1 text-xs font-medium text-muted-foreground">
                    <T>Issues</T>
                  </h2>
                  <ThreadDetailsIssueRows
                    links={issues}
                    threadRef={threadRef}
                    compact={false}
                    mountScope="linked-items"
                  />
                </section>
                {linkCount > 0 ? (
                  <div
                    className={cn(
                      "mt-2 flex min-w-0 items-center gap-2 border-t border-border/60 pr-1 pb-1 pl-3",
                      sortMenu === null ? "pt-2" : "pt-1",
                    )}
                  >
                    <h2 className="flex min-w-0 flex-1 items-baseline justify-between gap-3 text-xs font-medium text-muted-foreground">
                      <span className="shrink-0">
                        <T>Pull requests</T>
                      </span>
                      {sharedRepositoryLabel}
                    </h2>
                    {sortMenu}
                  </div>
                ) : null}
              </>
            ) : sharedRepositoryLabel !== null || sortMenu !== null ? (
              <div
                className={cn(
                  "flex min-w-0 items-center justify-end gap-2 pr-1 pl-2",
                  sortMenu === null ? "pt-0.5 pb-1" : "pb-0.5",
                )}
              >
                {sharedRepositoryLabel !== null ? (
                  <h2 className="flex min-w-0 flex-1 text-xs text-muted-foreground">
                    {sharedRepositoryLabel}
                  </h2>
                ) : null}
                {sortMenu}
              </div>
            ) : null
          }
          renderItem={({ item: line }) => (
            <LinkRow
              line={line}
              threadRef={threadRef}
              reference={references.get(line.link) ?? null}
              speedMode={speedMode}
              onUnlink={handleUnlink}
              onSetWatching={supportsWatch ? handleSetWatching : null}
              onIntent={intendLink}
              canStartWatch={canStartWatch}
              showRepository={showRepository}
              focusDefault={issues.length === 0}
            />
          )}
          estimatedItemSize={44}
          drawDistance={440}
          className="min-h-0 flex-1 overscroll-contain p-1.5"
        />
        <footer className="flex items-center justify-between border-t border-border/60 px-2 py-1.5 text-2xs text-muted-foreground">
          <span className="flex min-w-0 flex-wrap gap-x-2">
            {linkCount > 0 ? (
              <>
                <span>
                  {gt`${plural(
                    { count: linkCount },
                    {
                      one: part`${{ count: linkCount }} linked`,
                      other: part`${{ count: linkCount }} linked`,
                    },
                  )}`}
                </span>
                <span>
                  {gt`${plural(
                    { count: openCount },
                    {
                      one: part`${{ count: openCount }} open`,
                      other: part`${{ count: openCount }} open`,
                    },
                  )}`}
                </span>
              </>
            ) : null}
            {lastSynced ? (
              <span>
                <T context="followed by a relative time such as 5m ago or just now">
                  synced{" "}
                  <Var>
                    <RelativeTime timestamp={lastSynced} />
                  </Var>
                </T>
              </span>
            ) : null}
          </span>
          <Button size="xs" variant="ghost" onClick={openLinkDialog}>
            <PlusIcon className="size-3.5" />
            <T context="verb, button">Link pull request</T>
          </Button>
        </footer>
      </div>
    </PullRequestSpeedModeContext>
  );
}
