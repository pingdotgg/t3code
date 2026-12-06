import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import type {
  PullRequestRef,
  EnvironmentId,
  PullRequestSummary,
  ScopedThreadRef,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  sourceControlClients,
  UNKNOWN_SOURCE_CONTROL_CLIENT,
} from "@t3tools/client-runtime/source-control-clients";
import {
  filterAndSortPullRequestListLines,
  filterLinkedIssues,
  linkedPullRequestRepositories,
  pullRequestListLines,
  type LinkedPullRequestSort,
  type LinkedPullRequestStateFilter,
  type PullRequestListLine,
  resolveThreadPullRequestChains,
} from "@t3tools/client-runtime/thread-pull-requests";
import { canStartThreadPullRequestWatch } from "@t3tools/client-runtime/thread-pull-request-compatibility";
import {
  ArrowDownUpIcon,
  ArrowUpRightIcon,
  CalendarArrowUpIcon,
  ClockIcon,
  EyeIcon,
  EyeOffIcon,
  FolderGit2Icon,
  LayersIcon,
  LinkIcon,
  ListChecksIcon,
  ListFilterIcon,
  MoreHorizontalIcon,
  PlusIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { LegendList } from "@legendapp/list/react";
import { msg, T, useGT, useMessages, Var, select, plural, part, type Msg } from "gt-react";
import { memo, useState, type ElementType } from "react";

import {
  COMPOSER_PULL_REQUEST_DRAG_TYPE,
  encodePullRequestDragPayload,
} from "~/components/chat/composerMentionDrag";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { pullRequestLinkPanelTarget, useOpenPrLink } from "~/lib/openPullRequestLink";
import { useClientSettings } from "~/hooks/useSettings";
import { usePrimaryEnvironmentId } from "~/state/environments";
import {
  linkedThreadPullRequestReference,
  sharedPullRequestSummaryAtom,
  useSharedPullRequestSummary,
} from "~/state/pullRequests";
import { usePullRequestIntentPrefetch } from "./usePullRequestIntentPrefetch";
import { cn } from "~/lib/utils";
import { useShortcutModifierState } from "~/shortcutModifierState";
import { useProjects, useServerConfigs, useThreadShell } from "~/state/entities";
import { PullRequestChangeBreakdownStat } from "./PullRequestChangeBreakdownStat";
import { PullRequestsUnavailableState } from "./PullRequestsUnavailableState";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { RelativeTime } from "~/components/RelativeTime";
import { ThreadDetailsIssueRows } from "../chat/ThreadDetailsIssueRows";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import {
  Menu,
  MenuGroupLabel,
  MenuItem,
  MenuItemDetail,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { MiddleTruncate } from "../ui/middle-truncate";
import { openLinkPullRequestDialog } from "./LinkPullRequestDialog";
import {
  PULL_REQUEST_ROW_CLASS,
  PULL_REQUEST_ROW_NUMBER_CLASS,
  PullRequestRowAuthor,
  PullRequestRowBranches,
  PullRequestRowGlyph,
  PullRequestRowLines,
} from "./PullRequestListRow";
import {
  PullRequestDiffStat,
  PullRequestReviewDecisionGlyph,
  pullRequestChecksStatePresentation,
} from "./pullRequestPresentation";
import { PullRequestGlyph } from "./pullRequestIcons";
import { linkedPullRequestRowDetails, pullRequestQuickActions } from "./pullRequestList.logic";
import { PullRequestSpeedActions, PullRequestSpeedModeContext } from "./PullRequestSpeedActions";

import { changeRequestTermKind } from "./changeRequestTerm";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const SOURCE_LABELS: Record<ThreadPullRequestLink["source"], string | Msg> = {
  manual: msg("Linked by you"),
  created: msg("Created from this thread"),
  agent: msg("Linked by the agent"),
  stack: msg("Found in the stack"),
  "stack-dismissed": msg({ context: "pull request link source" })`Dismissed`,
};

const STATE_FILTER_OPTIONS: ReadonlyArray<{
  readonly value: LinkedPullRequestStateFilter;
  readonly label: string | Msg;
  readonly Icon: ElementType<{ className?: string }>;
}> = [
  { value: "all", label: msg({ context: "pull request filter" })`All`, Icon: LayersIcon },
  {
    value: "open",
    label: msg({ context: "pull request state" })`Open`,
    Icon: PullRequestGlyph.pullRequest,
  },
  {
    value: "draft",
    label: msg({ context: "pull request state" })`Draft`,
    Icon: PullRequestGlyph.draft,
  },
  {
    value: "merged",
    label: msg({ context: "pull request state" })`Merged`,
    Icon: PullRequestGlyph.merged,
  },
  {
    value: "closed",
    label: msg({ context: "pull request state" })`Closed`,
    Icon: PullRequestGlyph.closed,
  },
];

const SORT_OPTIONS: ReadonlyArray<{
  readonly value: LinkedPullRequestSort;
  readonly label: string | Msg;
  readonly Icon: ElementType<{ className?: string }>;
}> = [
  { value: "updated", label: msg("Recently updated"), Icon: ClockIcon },
  { value: "linked", label: msg("Recently linked"), Icon: LinkIcon },
  { value: "oldest", label: msg("Oldest updated"), Icon: CalendarArrowUpIcon },
  {
    value: "repository",
    label: msg({ context: "sort option" })`Repository`,
    Icon: FolderGit2Icon,
  },
  { value: "state", label: msg({ context: "sort option" })`State`, Icon: ListChecksIcon },
];

function ChecksGlyph({
  state,
}: {
  state: NonNullable<ThreadPullRequestLink["snapshot"]>["checksState"] & string;
}) {
  const resolve = useMessages();
  const presentation = pullRequestChecksStatePresentation(state, resolve);
  return (
    <SharedTooltipTrigger
      render={<span className="inline-flex shrink-0" />}
      label={presentation.label}
    >
      <presentation.Icon
        role="img"
        aria-label={presentation.label}
        className={cn("size-3.5", presentation.toneClassName)}
      />
    </SharedTooltipTrigger>
  );
}

function LinkRowImpl({
  line,
  threadRef,
  reference,
  speedMode,
  onUnlink,
  onSetWatching,
  onIntent,
  canStartWatch,
}: {
  line: PullRequestListLine;
  threadRef: ScopedThreadRef;
  reference: PullRequestRef | null;
  speedMode: boolean;
  onUnlink: (link: ThreadPullRequestLink) => void;
  onSetWatching: ((link: ThreadPullRequestLink, watching: boolean) => void) | null;
  onIntent: (link: ThreadPullRequestLink | null) => void;
  canStartWatch: boolean;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const openPrLink = useOpenPrLink(threadRef);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null);
  const menuAnchor = menuPosition
    ? { getBoundingClientRect: () => new DOMRect(menuPosition.x, menuPosition.y, 0, 0) }
    : undefined;
  const { link, depth, stack } = line;
  const snapshot = link.snapshot;
  const summary = useSharedPullRequestSummary(threadRef.environmentId, reference, {
    restoreDetail: true,
  });
  const status = summary ?? snapshot;
  const isDraft = status?.isDraft ?? snapshot?.isDraft ?? false;
  const open = status === null || status.state === "open";
  const { checksState, reviewDecision, additions, deletions, author, updatedAt } =
    linkedPullRequestRowDetails(summary, snapshot);
  const watching = link.watch !== undefined;
  const linkHost =
    sourceControlClients.findByChangeRequestUrl(link.url) ?? UNKNOWN_SOURCE_CONTROL_CLIENT;
  const linkHostActions = linkHost.changeRequestActions;
  const actionEntry =
    reference !== null && status !== null && status.state !== "merged"
      ? {
          ...reference,
          host: link.host,
          environmentId: threadRef.environmentId,
          state: status.state,
          isDraft,
          ...(link.stack === null ? {} : { stack: link.stack }),
        }
      : null;
  const hasQuickActions =
    actionEntry !== null && pullRequestQuickActions(actionEntry, linkHostActions).length > 0;
  return (
    <div
      className={cn(PULL_REQUEST_ROW_CLASS, "relative hover:bg-accent/60")}
      onPointerEnter={() => onIntent(link)}
      onPointerLeave={(event) => {
        if (!event.currentTarget.contains(document.activeElement)) onIntent(null);
      }}
      onFocus={() => onIntent(link)}
      onBlur={(event) => {
        if (!event.currentTarget.matches(":hover")) onIntent(null);
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setMenuPosition({ x: event.clientX, y: event.clientY });
        setMenuOpen(true);
      }}
      style={{ paddingLeft: `${0.5 + Math.min(depth, 3) * 1.25}rem` }}
    >
      {depth > 0 ? <span aria-hidden className="-ml-2 h-6 w-px shrink-0 bg-border/70" /> : null}
      {status === null ? (
        <PullRequestGlyph.pullRequest
          aria-label={gt`Waiting for host state`}
          className="size-4 shrink-0 text-muted-foreground"
        />
      ) : (
        <PullRequestRowGlyph
          state={status.state}
          isDraft={isDraft}
          mergeability={status.mergeability ?? snapshot?.mergeability}
          baseBranch={status.baseBranch}
        />
      )}
      <a
        href={link.url}
        onClick={(event) => openPrLink(event, link.url, threadRef)}
        // Outside drops use the URL; the composer uses this context-chip payload.
        onDragStart={
          status === null
            ? undefined
            : (event) =>
                event.dataTransfer.setData(
                  COMPOSER_PULL_REQUEST_DRAG_TYPE,
                  encodePullRequestDragPayload({
                    number: link.number,
                    title: status.title,
                    url: link.url,
                    headBranch: status.headBranch,
                    baseBranch: status.baseBranch,
                    state: status.state,
                    isDraft,
                  }),
                )
        }
        className="flex min-w-0 flex-1"
      >
        <PullRequestRowLines
          number={
            <SharedTooltipTrigger
              render={<span className={PULL_REQUEST_ROW_NUMBER_CLASS} />}
              label={
                <>
                  {resolve(SOURCE_LABELS[link.source])} · <RelativeTime timestamp={link.linkedAt} />
                </>
              }
            >
              #{link.number}
            </SharedTooltipTrigger>
          }
          title={status?.title ?? link.repository}
          signals={
            open ? (
              <>
                {watching ? (
                  <SharedTooltipTrigger
                    render={<span className="inline-flex shrink-0" />}
                    label={
                      <>
                        <T>
                          Watching: the agent wakes when checks finish, someone comments, or the
                          branch conflicts
                        </T>
                      </>
                    }
                  >
                    <EyeIcon role="img" aria-label={gt`Watching`} className="size-3.5" />
                  </SharedTooltipTrigger>
                ) : null}
                {checksState ? <ChecksGlyph state={checksState} /> : null}
                {reviewDecision ? (
                  <PullRequestReviewDecisionGlyph decision={reviewDecision} />
                ) : null}
              </>
            ) : null
          }
          status={
            reference === null ? (
              <PullRequestDiffStat
                additions={additions}
                deletions={deletions}
                className="font-mono"
              />
            ) : (
              <PullRequestChangeBreakdownStat
                environmentId={threadRef.environmentId}
                reference={reference}
                additions={additions}
                deletions={deletions}
                className="font-mono"
              />
            )
          }
          meta={
            <>
              {stack ? (
                <SharedTooltipTrigger
                  render={
                    <span className="inline-flex shrink-0 items-center gap-0.5 text-foreground/70" />
                  }
                  label={
                    stack.kind === "native"
                      ? gt`${{ host: sourceControlClients.hostLabelForChangeRequestUrl(link.url) }} stack of ${{ size: stack.size }}: merging a layer lands the ones below it.`
                      : gt`${{ size: stack.size }} ${select(
                          { terms: changeRequestTermKind(linkHost.changeRequest) },
                          {
                            mr: "merge requests",
                            cr: "change requests",
                            other: "pull requests",
                          },
                        )} chained by base branch.`
                  }
                >
                  <PullRequestGlyph.stack aria-hidden className="size-3" />
                  {stack.size}
                </SharedTooltipTrigger>
              ) : null}
              {author ? (
                <PullRequestRowAuthor
                  actor={author}
                  className="shrink-0"
                  labelClassName="max-w-28"
                />
              ) : null}
              {status !== null ? (
                <>
                  <SharedTooltipTrigger
                    render={<span className="flex min-w-0 max-w-32 font-mono" />}
                    label={link.repository}
                  >
                    <MiddleTruncate value={link.repository} showTitle={false} />
                  </SharedTooltipTrigger>
                  <PullRequestRowBranches head={status.headBranch} base={status.baseBranch} />
                </>
              ) : (
                <span className="truncate font-mono">
                  {link.host}/{link.repository}
                </span>
              )}
            </>
          }
          updatedAt={updatedAt}
        />
      </a>
      {actionEntry !== null ? (
        <PullRequestSpeedActions
          entry={actionEntry}
          hostActions={linkHostActions}
          terminology={linkHost.changeRequest}
        />
      ) : null}
      <span
        className={cn(
          "absolute right-0 bottom-0.5 flex items-center rounded-r-md bg-background pr-1 pl-5",
          "[mask-image:linear-gradient(to_right,transparent,black_1rem)]",
          // Hidden controls would intercept link taps on touch screens.
          "pointer-events-none opacity-0 group-hover/pr-row:pointer-events-auto group-hover/pr-row:opacity-100",
          "has-[[data-popup-open]]:pointer-events-auto has-[[data-popup-open]]:opacity-100",
          "has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100",
          "group-has-[[data-pull-request-action-pending=true]]/pr-row:hidden",
          speedMode && hasQuickActions && "hidden",
        )}
      >
        <span aria-hidden className="absolute inset-0 bg-accent/60" />
        <Menu
          open={menuOpen}
          onOpenChange={(open) => {
            setMenuOpen(open);
            if (!open) setMenuPosition(null);
          }}
        >
          <MenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon-micro"
                aria-label={gt`Actions for #${{ number: link.number }}`}
                className="relative"
              >
                <MoreHorizontalIcon className="size-3.5" />
              </Button>
            }
          />
          <MenuPopup
            anchor={menuAnchor}
            align={menuPosition ? "start" : "end"}
            side="bottom"
            sideOffset={menuPosition ? 0 : 4}
          >
            <MenuItem
              onClick={() =>
                void writeTextToClipboard(link.url, {
                  target: "link",
                  unavailableMessage: msg("Clipboard API is unavailable while copying link."),
                  failureMessage: msg("Failed to copy link to the clipboard."),
                })
              }
            >
              <LinkIcon className="size-3.5" />
              <T>Copy link</T>
            </MenuItem>
            <MenuItem onClick={(event) => openPrLink(event, link.url, threadRef)}>
              <ArrowUpRightIcon className="size-3.5" />
              <T context="verb, open a link">Open</T>
            </MenuItem>
            {onSetWatching !== null && open && (watching || canStartWatch) ? (
              <MenuItem onClick={() => onSetWatching(link, !watching)}>
                {watching ? <EyeOffIcon className="size-3.5" /> : <EyeIcon className="size-3.5" />}
                {watching ? gt`Stop watching` : gt`Watch for changes`}
              </MenuItem>
            ) : null}
            <MenuItem onClick={() => onUnlink(link)}>
              <PullRequestGlyph.unlink className="size-3.5" />
              {link.source === "stack" ? gt`Dismiss from thread` : gt`Unlink from thread`}
            </MenuItem>
          </MenuPopup>
        </Menu>
      </span>
    </div>
  );
}

const LinkRow = memo(LinkRowImpl);

function latestSyncedAt(links: ReadonlyArray<ThreadPullRequestLink>): string | null {
  let latest: string | null = null;
  for (const link of links) {
    const at = link.snapshot?.syncedAt;
    if (at !== undefined && (latest === null || at > latest)) latest = at;
  }
  return latest;
}

const lineKey = (line: PullRequestListLine) =>
  `${line.link.host}/${line.link.repository}#${line.link.number}`;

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
  return <EnabledThreadPullRequestsPanel key={scopedThreadKey(threadRef)} threadRef={threadRef} />;
}

const linkedSummariesAtom = Atom.family((key: string) => {
  const [environmentId, references] = JSON.parse(key) as [
    EnvironmentId,
    ReadonlyArray<PullRequestRef | null>,
  ];
  return Atom.make((get) =>
    references.map((reference) =>
      get(sharedPullRequestSummaryAtom(environmentId, reference, true)),
    ),
  );
});

function EnabledThreadPullRequestsPanel({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const resolve = useMessages();
  const thread = useThreadShell(threadRef);
  const projects = useProjects();
  const capabilities = useServerConfigs().get(threadRef.environmentId)?.environment.capabilities;
  const modifiers = useShortcutModifierState(true);
  const unlink = useAtomCommand(threadEnvironment.unlinkPullRequest, { reportFailure: true });
  const watch = useAtomCommand(threadEnvironment.watchPullRequest, { reportFailure: true });
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const opensInApp = useClientSettings((settings) => settings.pullRequestLinksOpenInApp);
  const [query, setQuery] = useState("");
  const [stateFilter, setStateFilter] = useState<LinkedPullRequestStateFilter>("all");
  const [repositoryFilter, setRepositoryFilter] = useState<string | null>(null);
  const [sort, setSort] = useState<LinkedPullRequestSort>("updated");

  const issues = thread?.issues ?? [];
  const rawLinks = thread?.pullRequests ?? [];
  const chains = resolveThreadPullRequestChains(rawLinks);
  const links = pullRequestListLines(chains).map((line) => line.link);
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
  const summaries = useAtomValue(
    linkedSummariesAtom(
      JSON.stringify([threadRef.environmentId, links.map((link) => references.get(link) ?? null)]),
    ),
  );
  const prefetch = usePullRequestIntentPrefetch((target) =>
    links.some(
      (link) =>
        link.number === target.number &&
        link.repository.toLowerCase() === target.repository.toLowerCase(),
    ),
  );

  const summaryByLink = new Map<ThreadPullRequestLink, PullRequestSummary>();
  let openCount = 0;
  for (let index = 0; index < links.length; index++) {
    const link = links[index]!;
    const summary = summaries[index] ?? null;
    if (summary !== null) summaryByLink.set(link, summary);
    if ((summary?.state ?? link.snapshot?.state ?? "open") === "open") openCount += 1;
  }

  const linkCount = links.length;
  const totalCount = linkCount + issues.length;
  const hasPullRequests = linkCount > 0;
  const effectiveStateFilter: LinkedPullRequestStateFilter = hasPullRequests ? stateFilter : "all";
  const effectiveSort: LinkedPullRequestSort = hasPullRequests ? sort : "updated";
  const repositories = linkedPullRequestRepositories(rawLinks, issues);
  const lines = filterAndSortPullRequestListLines(chains, {
    query,
    state: effectiveStateFilter,
    repository: repositoryFilter,
    sort: effectiveSort,
    getStatus: (link) => summaryByLink.get(link) ?? null,
  });
  const filteredIssues = filterLinkedIssues(issues, {
    query,
    state: effectiveStateFilter,
    repository: repositoryFilter,
  });

  const lastSynced = latestSyncedAt(links);
  const filteredCount = lines.length + filteredIssues.length;
  const activeFilterCount =
    Number(effectiveStateFilter !== "all") + Number(repositoryFilter !== null);
  const hasActiveFilter = query.trim().length > 0 || activeFilterCount > 0;
  const showRepositoryFilter = repositories.length > 1 || repositoryFilter !== null;
  const showFilterMenu = hasPullRequests || showRepositoryFilter;
  const currentStateOption =
    STATE_FILTER_OPTIONS.find((option) => option.value === effectiveStateFilter) ??
    STATE_FILTER_OPTIONS[0]!;
  const currentSortOption =
    SORT_OPTIONS.find((option) => option.value === effectiveSort) ?? SORT_OPTIONS[0]!;
  const activeRepositoryLabel =
    repositories.find((repo) => repo.key === repositoryFilter)?.label ?? repositoryFilter ?? "";
  const speedMode =
    modifiers.shiftKey && !modifiers.metaKey && !modifiers.ctrlKey && !modifiers.altKey;
  const openLinkDialog = () => openLinkPullRequestDialog(threadRef);
  const clearFilters = () => {
    setStateFilter("all");
    setRepositoryFilter(null);
  };
  const clearAll = () => {
    setQuery("");
    setStateFilter("all");
    setRepositoryFilter(null);
  };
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
      <div className="@container/linked-items flex h-full min-h-0 flex-col">
        <div className="flex flex-col gap-1.5 border-b border-border/60 px-2 py-1.5">
          <div className="flex items-center gap-1.5">
            <InputGroup className="min-w-0 flex-1">
              <InputGroupAddon>
                <SearchIcon aria-hidden />
              </InputGroupAddon>
              {/* Native search inputs clear on Escape even during IME composition. */}
              <InputGroupInput
                type="text"
                role="searchbox"
                size="sm"
                value={query}
                spellCheck={false}
                onChange={(event) => setQuery(event.currentTarget.value)}
                onKeyDown={(event) => {
                  const composing = event.nativeEvent.isComposing || event.keyCode === 229;
                  if (event.key !== "Escape" || event.defaultPrevented || composing) return;
                  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                  if (query.length === 0) return;
                  event.preventDefault();
                  event.stopPropagation();
                  setQuery("");
                }}
                placeholder={gt`Search linked items`}
                aria-label={gt`Search linked items`}
              />
              {query.length > 0 ? (
                <InputGroupAddon align="inline-end">
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={gt`Clear search`}
                    onClick={() => setQuery("")}
                  >
                    <XIcon />
                  </Button>
                </InputGroupAddon>
              ) : null}
            </InputGroup>
            {showFilterMenu ? (
              <Menu>
                <MenuTrigger
                  render={
                    <Button
                      variant="outline"
                      size="sm"
                      aria-label={
                        activeFilterCount > 0
                          ? gt`${plural(
                              { count: activeFilterCount },
                              {
                                one: part`Filters, ${{ count: activeFilterCount }} active`,
                                other: part`Filters, ${{ count: activeFilterCount }} active`,
                              },
                            )}`
                          : gt`Filter linked items`
                      }
                    />
                  }
                >
                  <ListFilterIcon aria-hidden />
                  <span className="hidden @sm/linked-items:inline">
                    <T>Filters</T>
                  </span>
                  {activeFilterCount > 0 ? (
                    <span className="rounded-full bg-muted px-1.5 text-2xs text-muted-foreground tabular-nums">
                      {activeFilterCount}
                    </span>
                  ) : null}
                </MenuTrigger>
                <MenuPopup align="end" side="bottom">
                  {hasPullRequests ? (
                    <MenuRadioGroup
                      value={effectiveStateFilter}
                      onValueChange={(next) => setStateFilter(next as LinkedPullRequestStateFilter)}
                    >
                      <MenuGroupLabel>
                        <T context="pull request filter">State</T>
                      </MenuGroupLabel>
                      {STATE_FILTER_OPTIONS.map((option) => (
                        <MenuRadioItem key={option.value} value={option.value} closeOnClick>
                          <span className="flex min-w-0 items-center gap-2">
                            <option.Icon aria-hidden className="size-3.5 shrink-0" />
                            <span className="min-w-0 flex-1 truncate">{resolve(option.label)}</span>
                            <MenuRadioItemIndicator />
                          </span>
                        </MenuRadioItem>
                      ))}
                    </MenuRadioGroup>
                  ) : null}
                  {showRepositoryFilter ? (
                    <>
                      {hasPullRequests ? <MenuSeparator /> : null}
                      <MenuRadioGroup
                        value={repositoryFilter ?? ""}
                        onValueChange={(next) => setRepositoryFilter(next === "" ? null : next)}
                      >
                        <MenuGroupLabel>
                          <T context="pull request filter">Repository</T>
                        </MenuGroupLabel>
                        <MenuRadioItem value="" closeOnClick>
                          <span className="flex min-w-0 items-center gap-2">
                            <LayersIcon aria-hidden className="size-3.5 shrink-0" />
                            <span className="min-w-0 flex-1 truncate">
                              <T>All repositories</T>
                            </span>
                            <MenuRadioItemIndicator />
                          </span>
                        </MenuRadioItem>
                        {repositories.map((repo) => (
                          <MenuRadioItem key={repo.key} value={repo.key} closeOnClick>
                            <span className="flex min-w-0 items-center gap-2">
                              <FolderGit2Icon aria-hidden className="size-3.5 shrink-0" />
                              <span className="min-w-0 flex-1 truncate font-mono text-xs">
                                {repo.label}
                              </span>
                              <MenuItemDetail>{repo.count}</MenuItemDetail>
                              <MenuRadioItemIndicator />
                            </span>
                          </MenuRadioItem>
                        ))}
                      </MenuRadioGroup>
                    </>
                  ) : null}
                  {activeFilterCount > 0 ? (
                    <>
                      <MenuSeparator />
                      <MenuItem onClick={clearFilters}>
                        <XIcon aria-hidden className="size-3.5" />
                        <T>Reset filters</T>
                      </MenuItem>
                    </>
                  ) : null}
                </MenuPopup>
              </Menu>
            ) : null}
            {hasPullRequests ? (
              <Menu>
                <MenuTrigger
                  render={
                    <Button
                      variant="outline"
                      size="sm"
                      aria-label={gt`Sort: ${{ sort: resolve(currentSortOption.label) }}`}
                    />
                  }
                >
                  <ArrowDownUpIcon aria-hidden />
                  <span className="hidden @sm/linked-items:inline">
                    <T context="verb, sort a list">Sort</T>
                  </span>
                </MenuTrigger>
                <MenuPopup align="end" side="bottom">
                  <MenuRadioGroup
                    value={effectiveSort}
                    onValueChange={(next) => setSort(next as LinkedPullRequestSort)}
                  >
                    <MenuGroupLabel>
                      <T>Sort by</T>
                    </MenuGroupLabel>
                    {SORT_OPTIONS.map((option) => (
                      <MenuRadioItem key={option.value} value={option.value} closeOnClick>
                        <span className="flex min-w-0 items-center gap-2">
                          <option.Icon aria-hidden className="size-3.5 shrink-0" />
                          <span className="min-w-0 flex-1 truncate">{resolve(option.label)}</span>
                          <MenuRadioItemIndicator />
                        </span>
                      </MenuRadioItem>
                    ))}
                  </MenuRadioGroup>
                </MenuPopup>
              </Menu>
            ) : null}
          </div>
          {activeFilterCount > 0 || effectiveSort !== "updated" ? (
            <div className="flex flex-wrap items-center gap-1">
              {effectiveStateFilter !== "all" ? (
                <Button
                  variant="secondary"
                  size="xs-pill"
                  aria-label={gt`Remove state filter: ${{ state: resolve(currentStateOption.label) }}`}
                  onClick={() => setStateFilter("all")}
                >
                  <span>{resolve(currentStateOption.label)}</span>
                  <XIcon aria-hidden />
                </Button>
              ) : null}
              {repositoryFilter !== null ? (
                <Button
                  variant="secondary"
                  size="xs-pill"
                  aria-label={gt`Remove repository filter: ${{ repository: activeRepositoryLabel }}`}
                  onClick={() => setRepositoryFilter(null)}
                >
                  <span className="max-w-44 truncate font-mono">{activeRepositoryLabel}</span>
                  <XIcon aria-hidden />
                </Button>
              ) : null}
              {effectiveSort !== "updated" ? (
                <Button
                  variant="secondary"
                  size="xs-pill"
                  aria-label={gt`Reset sort: ${{ sort: resolve(currentSortOption.label) }}`}
                  onClick={() => setSort("updated")}
                >
                  <ArrowDownUpIcon aria-hidden />
                  <span>{resolve(currentSortOption.label)}</span>
                  <XIcon aria-hidden />
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
        {filteredCount === 0 ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
            <SearchIcon aria-hidden className="size-6 text-muted-foreground/60" />
            <p className="text-sm font-medium">
              <T>No matching linked items</T>
            </p>
            <p className="max-w-60 text-xs text-muted-foreground">
              <T>Try adjusting your search or clearing the active filters.</T>
            </p>
            <Button size="sm" variant="outline" onClick={clearAll}>
              <T>Clear filters</T>
            </Button>
          </div>
        ) : (
          /* Threads that run a stack or a sweep link hundreds of pull requests; only the rows in
            view are mounted. */
          <LegendList<PullRequestListLine>
            data={lines}
            keyExtractor={lineKey}
            extraData={rowInputs}
            ListHeaderComponent={
              filteredIssues.length > 0 ? (
                <>
                  <section aria-label={gt`Linked issues`} className="flex flex-col">
                    <h2 className="px-2 py-1 text-xs font-medium text-muted-foreground">
                      <T>Issues</T>
                    </h2>
                    <ThreadDetailsIssueRows
                      links={filteredIssues}
                      threadRef={threadRef}
                      compact={false}
                      mountScope="linked-items"
                    />
                  </section>
                  {lines.length > 0 ? (
                    <h2 className="mt-2 border-t border-border/60 px-3 pt-2 pb-1 text-xs font-medium text-muted-foreground">
                      <T>Pull requests</T>
                    </h2>
                  ) : null}
                </>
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
              />
            )}
            estimatedItemSize={44}
            drawDistance={440}
            className="min-h-0 flex-1 overscroll-contain p-1.5"
          />
        )}
        <footer className="flex items-center justify-between border-t border-border/60 px-2 py-1.5 text-2xs text-muted-foreground">
          <span>
            {hasActiveFilter
              ? gt`${{ shown: filteredCount }} of ${{ total: totalCount }} shown`
              : linkCount > 0
                ? gt`${plural(
                    { openCount },
                    {
                      one: part`${{ openCount }} open`,
                      other: part`${{ openCount }} open`,
                    },
                  )} · ${plural(
                    { linkCount },
                    {
                      one: part`${{ linkCount }} linked`,
                      other: part`${{ linkCount }} linked`,
                    },
                  )}`
                : null}
            {!hasActiveFilter && lastSynced ? (
              <>
                {" · "}
                <T context="followed by a relative time such as 5m ago or just now">
                  synced{" "}
                  <Var>
                    <RelativeTime timestamp={lastSynced} />
                  </Var>
                </T>
              </>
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
