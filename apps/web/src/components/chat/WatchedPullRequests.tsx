import { toServerClock } from "@t3tools/client-runtime/clock";
import { resolvePullRequestDetailChecks } from "@t3tools/client-runtime/pull-request-checks";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import {
  presentPullRequestWatchRead,
  pullRequestAuthorPriority,
  pullRequestWatchWakeText,
} from "@t3tools/client-runtime/thread-pull-requests";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2PendingBackgroundTask } from "@t3tools/contracts/orchestrationV2";
import type {
  PullRequestCheck,
  PullRequestRef,
  PullRequestSummary,
} from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { pullRequestWatchTaskId } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useMessages, plural, part } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState, type MouseEvent } from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { useOpenPrLink } from "~/lib/openPullRequestLink";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useProjects, useQuietThreadShell, useServerConfigs } from "~/state/entities";
import {
  linkedThreadPullRequestReference,
  pullRequestEnvironment,
  sharedPullRequestSummaryAtom,
} from "~/state/pullRequests";
import {
  useEnvironmentQueryIsNewer,
  useEnvironmentQueryRefresh,
  useEnvironmentQuerySelector,
} from "~/state/query";
import { PullRequestChecksPopover } from "../pullRequest/PullRequestChecksPopover";
import { linkedPullRequestRowDetails } from "../pullRequest/pullRequestList.logic";
import {
  CHECKS_STATE_SHORT_LABELS,
  PullRequestDiffStat,
  pullRequestChecksState,
  resolvePullRequestState,
  reviewDecisionPresentation,
} from "../pullRequest/pullRequestPresentation";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { InlineButton } from "../ui/button";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  BACKGROUND_WORK_TOOLTIP,
  THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
} from "./threadDetailsPanelStyles";
import { preloadPullRequestDetailPanel } from "./rightPanelSurfacePreload";

const WATCH_PREVIEW_LIMIT = 3;

const watchSummaries = Atom.family((key: string) => {
  const [environmentId, references] = JSON.parse(key) as [
    EnvironmentId,
    Array<PullRequestRef | null>,
  ];
  return Atom.make((get) =>
    references.map((ref) => get(sharedPullRequestSummaryAtom(environmentId, ref))),
  );
});

const watchReads = Atom.family((key: string) => {
  const [environmentId, projectId, links] = JSON.parse(key) as [
    EnvironmentId,
    ProjectId | null,
    Array<Pick<ThreadPullRequestLink, "host" | "repository" | "number" | "url">>,
  ];
  return Atom.make((get) =>
    projectId === null
      ? []
      : links.map((link) => get(pullRequestEnvironment.watchRead(environmentId, projectId, link))),
  );
});

/** How the server's reads of these watches are going, by task id. */
function useWatchReads(
  environmentId: EnvironmentId,
  thread: ReturnType<typeof useQuietThreadShell>,
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
) {
  const m = useMessages();
  const nowMinute = useNowMinute();
  const nowMs = toServerClock(environmentId, Date.parse(`${nowMinute}:00.000Z`));
  const taskIds = new Set(tasks.map((task) => task.taskId));
  const watches = (thread?.pullRequests ?? []).flatMap((link) =>
    link.watch !== undefined && taskIds.has(pullRequestWatchTaskId(link))
      ? [{ link, watch: link.watch }]
      : [],
  );
  const reads = useAtomValue(
    watchReads(
      JSON.stringify([
        environmentId,
        thread?.projectId ?? null,
        watches.map(({ link: { host, repository, number, url } }) => ({
          host,
          repository,
          number,
          url,
        })),
      ]),
    ),
  );
  return new Map(
    watches.map(({ link, watch }, index) => {
      const read = reads[index] ?? null;
      const shown = presentPullRequestWatchRead(watch, read, nowMs, m);
      return [
        pullRequestWatchTaskId(link),
        shown && { ...shown, checksReadAt: read?.checksReadAt ?? null },
      ];
    }),
  );
}

function WatchReadProblem({ children }: { children: string }) {
  return (
    <span className="inline-flex items-start gap-1 text-warning-foreground">
      <TriangleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
      {children}
    </span>
  );
}

/** What ends the wait, or why the server can't tell right now. */
export function PullRequestWaitSummary({
  environmentId,
  threadId,
  tasks,
  text,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  text: string;
}) {
  const thread = useQuietThreadShell(scopeThreadRef(environmentId, threadId));
  const reads = useWatchReads(environmentId, thread, tasks);
  const problem = [...reads.values()].find((read) => read?.problem)?.problem;
  return problem ? <WatchReadProblem>{problem}</WatchReadProblem> : text;
}

function watchDetails(link: ThreadPullRequestLink, summary: PullRequestSummary | null) {
  const { checksState, reviewDecision, author } = linkedPullRequestRowDetails(
    summary,
    link.snapshot,
  );
  const pr = summary ?? link.snapshot;
  return {
    title: pr?.title,
    author: author?.login,
    headBranch: pr?.headBranch,
    baseBranch: pr?.baseBranch,
    additions: pr?.additions ?? link.snapshot?.additions,
    deletions: pr?.deletions ?? link.snapshot?.deletions,
    state: pr?.state ?? "open",
    isDraft: pr?.isDraft ?? link.snapshot?.isDraft ?? false,
    mergeability: pr?.mergeability ?? link.snapshot?.mergeability,
    checksState,
    reviewDecision,
  };
}

/**
 * The thread panel's own check list, so both show the same counts. Reread when the server says it
 * looked again, whose answer it still holds, instead of on a timer.
 */
function useWatchedChecks(
  environmentId: EnvironmentId,
  reference: PullRequestRef | null,
  readAt: string | null,
): ReadonlyArray<PullRequestCheck> | undefined {
  const supportsChecks =
    useServerConfigs().get(environmentId)?.environment.capabilities.pullRequestChecks === true;
  const detailAtom =
    reference === null
      ? null
      : pullRequestEnvironment.detail({
          environmentId,
          input: { ...reference, allowStale: false },
        });
  const detail = useEnvironmentQuerySelector(detailAtom, selectEnvironmentQueryData);
  const checksAtom =
    supportsChecks && reference !== null && detail !== null
      ? pullRequestEnvironment.checks({ environmentId, input: reference })
      : null;
  const checks = useEnvironmentQuerySelector(checksAtom, selectEnvironmentQueryData);
  const checksAreNewer = useEnvironmentQueryIsNewer(checksAtom, detailAtom);
  const checksQuery = useEnvironmentQueryRefresh(checksAtom);
  const shownReadAt = useRef(readAt);
  const pending = useEnvironmentQuerySelector(checksAtom, (result) => result.waiting);
  const reread = useEffectEvent(() => checksQuery.refresh());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- rereads when the server reports a new read
  useEffect(() => {
    if (pending || checksAtom === null || shownReadAt.current === readAt) return;
    shownReadAt.current = readAt;
    reread();
  }, [readAt, pending, checksAtom]);
  return resolvePullRequestDetailChecks(detail, checks, checksAreNewer)?.checks;
}

function WatchedPullRequest({
  threadRef,
  link,
  reference,
  pr,
  checksReadAt,
  countsChecks,
  showRepository,
  onOpen,
}: {
  threadRef: ScopedThreadRef;
  link: ThreadPullRequestLink;
  reference: PullRequestRef | null;
  pr: ReturnType<typeof watchDetails>;
  /** When the server last read the checks, or null when it does not say. */
  checksReadAt: string | null;
  /** Off in a long list, where each row would read its own pull request. */
  countsChecks: boolean;
  showRepository: boolean;
  onOpen: (event: MouseEvent<HTMLElement>) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const title = pr.title ?? `${link.repository} #${link.number}`;
  const state = resolvePullRequestState(pr, m);
  const checks = useWatchedChecks(
    threadRef.environmentId,
    countsChecks && pr.state === "open" ? reference : null,
    checksReadAt,
  );
  const checksState =
    pr.state !== "open"
      ? null
      : checks === undefined
        ? pr.checksState
        : pullRequestChecksState(checks);
  const review = pr.reviewDecision ? reviewDecisionPresentation(pr.reviewDecision) : null;
  const status =
    pr.state !== "open" ? null : pr.mergeability === "conflicting" && pr.baseBranch ? (
      <span className="text-destructive-foreground">{gt`Conflicts with ${{ baseBranch: pr.baseBranch }}`}</span>
    ) : review ? (
      <span className={review.toneClassName}>{m(review.label)}</span>
    ) : null;
  return (
    <div className={THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS}>
      <SharedTooltipTrigger
        {...BACKGROUND_WORK_TOOLTIP}
        variant="glass"
        label={
          <div className="grid max-w-80 gap-1 text-left text-xs wrap-anywhere whitespace-normal">
            <span className="font-medium">{title}</span>
            <span className="text-muted-foreground">
              {link.repository} #{link.number}
              {pr.title ? ` · ${state.label}` : null}
            </span>
            {pr.baseBranch && pr.headBranch ? (
              <span>
                {pr.baseBranch} ← {pr.headBranch}
              </span>
            ) : null}
            {pr.author ? <span className="text-muted-foreground">@{pr.author}</span> : null}
          </div>
        }
        render={
          <ThreadDetailsControl
            part="inlinePrimary"
            aria-description={state.label}
            onClick={onOpen}
            onAuxClick={onOpen}
            onPointerEnter={preloadPullRequestDetailPanel}
            onFocus={preloadPullRequestDetailPanel}
          />
        }
      >
        <state.Icon aria-hidden className={cn("size-4 shrink-0", state.toneClassName)} />
        <span className="flex min-w-0 flex-1 items-center gap-x-3 max-sm:flex-col max-sm:items-start max-sm:gap-y-0.5">
          <span className="flex min-w-0 items-baseline gap-2 max-sm:w-full sm:flex-1">
            <span
              className="min-w-0 max-sm:line-clamp-2 max-sm:leading-4 max-sm:wrap-anywhere max-sm:whitespace-normal sm:truncate"
              dir={textDirection(title)}
            >
              {title}
            </span>
            {showRepository && pr.title ? (
              <span className="max-w-1/3 shrink-0 truncate text-xs font-normal text-muted-foreground">
                {link.repository}
              </span>
            ) : null}
          </span>
          <span className="flex max-w-full items-center gap-3 text-xs font-normal text-muted-foreground empty:hidden sm:max-w-1/2">
            {pr.additions !== undefined && pr.deletions !== undefined ? (
              <PullRequestDiffStat
                className="shrink-0 sm:order-last"
                additions={pr.additions}
                deletions={pr.deletions}
              />
            ) : null}
            {status ? <span className="truncate">{status}</span> : null}
          </span>
        </span>
      </SharedTooltipTrigger>
      {checksState && reference ? (
        <PullRequestChecksPopover
          variant="count"
          align="end"
          checksState={checksState}
          {...(checks === undefined ? {} : { checks })}
          label={m(CHECKS_STATE_SHORT_LABELS[checksState])}
          environmentId={threadRef.environmentId}
          reference={reference}
          threadRef={threadRef}
          render={<ThreadDetailsControl part="inlineMeta" />}
        />
      ) : null}
    </div>
  );
}

export function WatchedPullRequests({
  threadRef,
  tasks,
  titled = false,
  onClose,
}: {
  threadRef: ScopedThreadRef;
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  /** What is around this already names a lone pull request and says when it can't be read. */
  titled?: boolean | undefined;
  onClose?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(true);
  const count = tasks.length;
  const introduced = titled && count === 1;
  const remaining = count - WATCH_PREVIEW_LIMIT;
  const thread = useQuietThreadShell(threadRef);
  const projects = useProjects();
  const openLink = useOpenPrLink(threadRef);
  const links = new Map(thread?.pullRequests?.map((link) => [pullRequestWatchTaskId(link), link]));
  const rows = tasks.map((task) => {
    const link = links.get(task.taskId);
    const reference =
      link && thread
        ? linkedThreadPullRequestReference(
            projects,
            threadRef.environmentId,
            thread.projectId,
            link,
          )
        : null;
    return { task, link, reference };
  });
  const summaries = useAtomValue(
    watchSummaries(JSON.stringify([threadRef.environmentId, rows.map((row) => row.reference)])),
  );
  const ranked = rows
    .map((row, i) => {
      const pr = row.link ? watchDetails(row.link, summaries[i] ?? null) : null;
      return { ...row, pr, priority: pr ? pullRequestAuthorPriority(pr) : Infinity };
    })
    .sort((a, b) => a.priority - b.priority);
  const reads = useWatchReads(threadRef.environmentId, thread, tasks);
  const wakeTexts = new Map(
    rows.flatMap(({ task, link }) =>
      link?.watch ? [[task.taskId, pullRequestWatchWakeText(link.watch, m)] as const] : [],
    ),
  );
  const [sharedWakeText] = new Set(wakeTexts.values()).size === 1 ? wakeTexts.values() : [];
  const showRepository = new Set(rows.map((row) => row.link?.repository)).size > 1;
  const visible = expanded ? ranked : ranked.slice(0, WATCH_PREVIEW_LIMIT);
  return (
    <section>
      <div
        className={introduced ? "sr-only" : "flex min-h-7 items-center justify-between gap-2 px-2"}
      >
        <h3 className="text-sm font-bold">
          {gt`${plural(
            { count },
            {
              one: part`Watching ${{ count }} pull request`,
              other: part`Watching ${{ count }} pull requests`,
            },
          )}`}
        </h3>
        {remaining > 0 ? (
          <span className="shrink-0 text-xs">
            <InlineButton
              tone="muted"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? gt`Show less` : gt`Show ${{ count: remaining }} more`}
            </InlineButton>
          </span>
        ) : null}
      </div>
      {sharedWakeText ? (
        <p className="px-2 pb-1 text-xs text-muted-foreground">{sharedWakeText}</p>
      ) : null}
      {visible.map(({ task, link, reference, pr }) => {
        if (!link || !pr)
          return (
            <div className="px-2 py-1.5 text-sm" key={task.taskId}>
              {task.description}
            </div>
          );
        const read = reads.get(task.taskId);
        const wakeText = sharedWakeText ? undefined : wakeTexts.get(task.taskId);
        return (
          <div key={task.taskId}>
            <WatchedPullRequest
              threadRef={threadRef}
              link={link}
              reference={reference}
              pr={pr}
              checksReadAt={read?.checksReadAt ?? null}
              countsChecks={count <= WATCH_PREVIEW_LIMIT}
              showRepository={showRepository}
              onOpen={(event) => {
                if (openLink(event, link.url)) onClose?.();
              }}
            />
            {wakeText || read ? (
              <div className="grid gap-0.5 ps-8.5 pe-2 pb-1.5 text-xs text-muted-foreground">
                {wakeText ? <p>{wakeText}</p> : null}
                {read ? (
                  <p className="flex flex-wrap gap-x-2">
                    {read.problem && !introduced ? (
                      <WatchReadProblem>{read.problem}</WatchReadProblem>
                    ) : null}
                    <span>{read.checked}</span>
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}
