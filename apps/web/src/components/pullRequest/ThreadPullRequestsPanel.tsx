import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useUiTranslation } from "~/hooks/useUiTranslation";
import type {
  EnvironmentId,
  ProjectId,
  PullRequestRef,
  PullRequestSummary,
  ScopedThreadRef,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import {
  sourceControlClients,
  UNKNOWN_SOURCE_CONTROL_CLIENT,
} from "@t3tools/client-runtime/source-control-clients";
import {
  LINKED_PULL_REQUEST_SORTS,
  type LinkedPullRequestSort,
  type PullRequestListLine,
  normalizeThreadPullRequestKey,
  type PullRequestRankStatus,
  pullRequestListLines,
  resolveThreadPullRequestChains,
  sortPullRequestListLines,
  threadPullRequestKeyOf,
  visibleThreadPullRequests,
} from "@t3tools/client-runtime/thread-pull-requests";
import { canWatchLinkedPullRequest } from "@t3tools/client-runtime/thread-pull-request-compatibility";
import * as Schema from "effect/Schema";
import {
  ArrowDownUpIcon,
  ArrowUpRightIcon,
  EyeIcon,
  EyeOffIcon,
  HashIcon,
  LinkIcon,
  MoreHorizontalIcon,
  PlusIcon,
  XIcon,
} from "lucide-react";
import { LegendList } from "@legendapp/list/react";
import { msg, T, Var, useGT, useMessages, type Msg } from "gt-react";
import { memo, useState } from "react";

import {
  COMPOSER_PULL_REQUEST_DRAG_TYPE,
  encodePullRequestDragPayload,
} from "~/components/chat/composerMentionDrag";
import { useThreadAutoMergeAction } from "~/hooks/useThreadAutoMergeAction";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { findProjectOnChangeRequestHost } from "@t3tools/client-runtime/change-request-links";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import type { Unresolved } from "~/i18n/messages";
import { pullRequestLinkPanelTarget, useOpenPrLink } from "~/lib/openPullRequestLink";
import { preloadPullRequestDetailPanel } from "../chat/rightPanelSurfacePreload";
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
import { useProjects, useServerConfigs, useQuietThreadShell } from "~/state/entities";
import { PullRequestChangeBreakdownStat } from "./PullRequestChangeBreakdownStat";
import { PullRequestsUnavailableState } from "./PullRequestsUnavailableState";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { RelativeTime } from "~/components/RelativeTime";
import { ThreadDetailsIssueRows } from "../chat/ThreadDetailsIssueRows";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { MiddleTruncate } from "../ui/middle-truncate";
import { openLinkPullRequestDialog } from "./LinkPullRequestDialog";
import { PullRequestCompactFilterMenu } from "./PullRequestCompactFilterMenu";
import type { PullRequestFilterOption } from "./PullRequestListFilters";
import { resolveFilterOptions, SORT_OPTIONS } from "./pullRequestListOptions";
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
import { PULL_REQUEST_STATE_PRESENTATION, PullRequestGlyph } from "./pullRequestIcons";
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
  projectId,
  summaryReference,
  mergePreferenceProjectId,
  speedMode,
  onUnlink,
  onSetWatching,
  onIntent,
  showRepository,
  focusDefault,
}: {
  line: PullRequestListLine;
  threadRef: ScopedThreadRef;
  projectId: ProjectId | null;
  summaryReference: PullRequestRef | null;
  mergePreferenceProjectId: ProjectId | null;
  speedMode: boolean;
  onUnlink: (link: ThreadPullRequestLink) => void;
  onSetWatching: ((link: ThreadPullRequestLink, watching: boolean) => void) | null;
  onIntent: (link: ThreadPullRequestLink | null) => void;
  showRepository: boolean;
  focusDefault: boolean;
}) {
  const t = useUiTranslation();
  const resolve = useMessages();
  const openPrLink = useOpenPrLink(threadRef);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null);
  const menuAnchor = menuPosition
    ? { getBoundingClientRect: () => new DOMRect(menuPosition.x, menuPosition.y, 0, 0) }
    : undefined;
  const { link, depth, stack } = line;
  const snapshot = link.snapshot;
  const summary = useSharedPullRequestSummary(threadRef.environmentId, summaryReference, {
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
  const reference =
    projectId === null ? null : { projectId, ...normalizeThreadPullRequestKey(link) };
  const actionEntry =
    reference !== null && status !== null && status.state !== "merged"
      ? {
          ...reference,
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
      onPointerEnter={() => {
        preloadPullRequestDetailPanel();
        onIntent(link);
      }}
      onPointerLeave={(event) => {
        if (!event.currentTarget.contains(document.activeElement)) onIntent(null);
      }}
      onFocus={() => {
        preloadPullRequestDetailPanel();
        onIntent(link);
      }}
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
          aria-label={t("Waiting for host state")}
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
        data-workspace-focus-default={focusDefault ? "" : undefined}
      >
        <PullRequestRowLines
          number={
            <SharedTooltipTrigger
              // The number and the title beside it share a baseline; the row's glyphs stay centered.
              render={
                <span
                  className={cn(
                    PULL_REQUEST_ROW_NUMBER_CLASS,
                    "self-baseline [&+span]:self-baseline",
                  )}
                />
              }
              label={
                <span className="flex flex-col gap-0.5">
                  <span>{link.repository}</span>
                  <span>{resolve(SOURCE_LABELS[link.source])}</span>
                  <span>
                    <T context="followed by a relative time such as 5m ago or just now">
                      linked{" "}
                      <Var>
                        <RelativeTime timestamp={link.linkedAt} />
                      </Var>
                    </T>
                  </span>
                </span>
              }
            >
              {showRepository ? null : <span className="sr-only">{`${link.repository} `}</span>}
              {`#${link.number}`}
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
                      link.watch?.autoMerge !== undefined ? (
                        t("Auto-merge & settle on pass")
                      ) : (
                        <>
                          <T>
                            Watching: the agent wakes when checks finish, someone comments, or the
                            branch conflicts
                          </T>
                        </>
                      )
                    }
                  >
                    {link.watch?.autoMerge !== undefined ? (
                      <PullRequestGlyph.merged
                        role="img"
                        aria-label={t("Auto-merge")}
                        className={cn(
                          "size-3.5",
                          PULL_REQUEST_STATE_PRESENTATION.merged.toneClassName,
                        )}
                      />
                    ) : (
                      <EyeIcon role="img" aria-label={t("Watching")} className="size-3.5" />
                    )}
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
                      ? t("{host} stack of {size}: merging a layer lands the ones below it.", {
                          host: sourceControlClients.hostLabelForChangeRequestUrl(link.url),
                          size: stack.size,
                        })
                      : t("{size} {terms} chained by base branch.", {
                          size: stack.size,
                          terms:
                            changeRequestTermKind(linkHost.changeRequest) === "mr"
                              ? t("merge requests")
                              : changeRequestTermKind(linkHost.changeRequest) === "cr"
                                ? t("change requests")
                                : t("pull requests"),
                        })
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
                  {showRepository ? (
                    <SharedTooltipTrigger
                      render={<span className="flex min-w-0 max-w-32 font-mono" />}
                      label={<span data-privacy="project">{link.repository}</span>}
                    >
                      <MiddleTruncate
                        data-privacy="project"
                        value={link.repository}
                        showTitle={false}
                        variant="cap-aligned"
                      />
                    </SharedTooltipTrigger>
                  ) : null}
                  <PullRequestRowBranches head={status.headBranch} base={status.baseBranch} />
                </>
              ) : (
                <span data-privacy="project" className="truncate font-mono">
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
          mergePreferenceProjectId={mergePreferenceProjectId}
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
                aria-label={t("Actions for #{number}", { number: link.number })}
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
              {t("Copy link")}
            </MenuItem>
            <MenuItem onClick={(event) => openPrLink(event, link.url, threadRef)}>
              <ArrowUpRightIcon className="size-3.5" />
              {t("Open")}
            </MenuItem>
            {onSetWatching !== null ? (
              <MenuItem onClick={() => onSetWatching(link, !watching)}>
                {link.watch?.autoMerge !== undefined ? (
                  <XIcon className="size-3.5" />
                ) : watching ? (
                  <EyeOffIcon className="size-3.5" />
                ) : (
                  <EyeIcon className="size-3.5" />
                )}
                {link.watch?.autoMerge !== undefined
                  ? t("Cancel merge & settle")
                  : watching
                    ? t("Stop watching")
                    : t("Watch for changes")}
              </MenuItem>
            ) : null}
            <MenuItem onClick={() => onUnlink(link)}>
              <PullRequestGlyph.unlink className="size-3.5" />
              {link.source === "stack" ? t("Dismiss from thread") : t("Unlink from thread")}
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

const linkKey = threadPullRequestKeyOf;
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
  const [environmentId, entries] = JSON.parse(key) as [
    EnvironmentId,
    ReadonlyArray<readonly [string, PullRequestRef]>,
  ];
  return Atom.make((get) =>
    JSON.stringify(
      Object.fromEntries(
        entries.flatMap(([entryKey, reference]) => {
          const live = get(sharedPullRequestSummaryAtom(environmentId, reference, true));
          return live === null
            ? []
            : [
                [
                  entryKey,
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
  const t = useUiTranslation();
  const gt = useGT();
  const resolve = useMessages();
  const thread = useQuietThreadShell(threadRef);
  const issues = thread?.issues ?? [];
  const projects = useProjects();
  const environmentProjects = projects
    .filter((project) => project.environmentId === threadRef.environmentId)
    .toSorted((left, right) =>
      left.id === thread?.projectId ? -1 : right.id === thread?.projectId ? 1 : 0,
    );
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
  const modifiers = useShortcutModifierState(true);
  const speedMode =
    modifiers.shiftKey && !modifiers.metaKey && !modifiers.ctrlKey && !modifiers.altKey;
  const openLinkDialog = () => openLinkPullRequestDialog(threadRef);
  const unlink = useAtomCommand(threadEnvironment.unlinkPullRequest, { reportFailure: true });
  const watch = useAtomCommand(threadEnvironment.watchPullRequest, { reportFailure: true });
  const capabilities = useServerConfigs().get(threadRef.environmentId)?.environment.capabilities;
  const supportsWebTargets = capabilities?.pullRequestWebTargets === true;
  const summaryReferences = new Map(
    links.map((link) => [
      link,
      capabilities === undefined
        ? null
        : linkedThreadPullRequestReference(
            projects,
            threadRef.environmentId,
            thread?.projectId ?? null,
            link,
            () => supportsWebTargets,
          ),
    ]),
  );
  const liveStatusesJson = useAtomValue(
    linkedLiveStatusesAtom(
      JSON.stringify([
        threadRef.environmentId,
        sort === "blocked" || sort === "ready"
          ? links.flatMap((link) => {
              const reference = summaryReferences.get(link);
              return reference ? [[linkKey(link), reference] as const] : [];
            })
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
        links.map((link) => [summaryReferences.get(link) ?? null, link.snapshot?.state ?? "open"]),
      ]),
    ),
  );
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const opensInApp = useClientSettings((settings) => settings.pullRequestLinksOpenInApp);
  const prefetch = usePullRequestIntentPrefetch((target) => {
    const key = threadPullRequestKeyOf(target);
    return links.some((link) => threadPullRequestKeyOf(link) === key);
  });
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
      target?.host === undefined || target.target === undefined
        ? null
        : {
            environmentId: target.project.environmentId,
            projectId: target.project.id,
            host: target.host,
            target: target.target,
            repository: target.repository,
            number: target.number,
          },
    );
  };
  const project = environmentProjects.find((project) => project.id === thread?.projectId);
  const canWatch = (link: ThreadPullRequestLink) =>
    canWatchLinkedPullRequest({ capabilities, thread, project, link });
  const handleUnlink = (link: ThreadPullRequestLink) => {
    void unlink({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        ...normalizeThreadPullRequestKey(link),
      },
    });
  };
  const { cancelAutoMerge } = useThreadAutoMergeAction();
  const handleSetWatching = (link: ThreadPullRequestLink, watching: boolean) => {
    if (!watching && link.watch?.autoMerge !== undefined) {
      void cancelAutoMerge(threadRef, link);
      return;
    }
    if (!canWatch(link)) return;
    void watch({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        ...normalizeThreadPullRequestKey(link),
        watching,
      },
    });
  };

  // Legend rows update only for data/extraData changes; include all external inputs.
  const rowInputs = {
    speedMode,
    environmentProjects,
    summaryReferences,
    capabilities,
    thread,
    opensInApp,
    primaryEnvironmentId,
    focusDefault: issues.length === 0,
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
        <p className="text-sm font-medium">{t("No linked pull requests")}</p>
        <p className="max-w-60 text-xs text-muted-foreground">
          {t(
            "Pull requests the agent opens from this thread land here. Link one yourself from a URL or a number.",
          )}
        </p>
        <Button size="sm" variant="outline" onClick={openLinkDialog}>
          <PlusIcon className="size-3.5" />
          {t("Link pull request")}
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
          renderItem={({ item: line }) => {
            const parsed = sourceControlClients.parseChangeRequestUrl(line.link.url);
            return (
              <LinkRow
                line={line}
                threadRef={threadRef}
                mergePreferenceProjectId={thread?.projectId ?? null}
                summaryReference={summaryReferences.get(line.link) ?? null}
                projectId={
                  capabilities !== undefined && parsed !== null
                    ? (findProjectOnChangeRequestHost(
                        environmentProjects,
                        parsed.link,
                        parsed.definition.kind,
                        () => capabilities.pullRequestWebTargets === true,
                      )?.id ?? null)
                    : null
                }
                speedMode={speedMode}
                onUnlink={handleUnlink}
                onSetWatching={canWatch(line.link) ? handleSetWatching : null}
                onIntent={intendLink}
                showRepository={showRepository}
                focusDefault={issues.length === 0}
              />
            );
          }}
          estimatedItemSize={44}
          drawDistance={440}
          className="min-h-0 flex-1 overscroll-contain p-1.5"
        />
        <footer className="flex items-center justify-between border-t border-border/60 px-2 py-1.5 text-2xs text-muted-foreground">
          <span>
            {linkCount > 0
              ? t("{open} open · {linked} linked", { open: openCount, linked: linkCount })
              : null}
            {lastSynced ? (
              <>
                {linkCount > 0 ? t(" · synced ") : t(" · synced ").replace(/^ · /u, "")}
                <RelativeTime timestamp={lastSynced} />
              </>
            ) : null}
          </span>
          <Button size="xs" variant="ghost" onClick={openLinkDialog}>
            <PlusIcon className="size-3.5" />
            {t("Link pull request")}
          </Button>
        </footer>
      </div>
    </PullRequestSpeedModeContext>
  );
}
