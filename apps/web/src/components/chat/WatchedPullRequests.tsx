import { pullRequestAuthorPriority } from "@t3tools/client-runtime/thread-pull-requests";
import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type PullRequestSummary,
  type OrchestrationV2PendingBackgroundTask,
  type PullRequestRef,
  type ScopedThreadRef,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { pullRequestWatchTaskId } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { Atom } from "effect/reactivity";
import { useGT, useMessages, plural, part } from "gt-react";
import { useState, type MouseEvent } from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { useOpenPrLink } from "~/lib/openPullRequestLink";
import { useThreadAutoMergeAction } from "~/hooks/useThreadAutoMergeAction";
import { useUiTranslation } from "~/hooks/useUiTranslation";
import { useProjects, useQuietThreadShell } from "~/state/entities";
import { useEnvironmentScope } from "~/state/session";
import {
  linkedThreadPullRequestReference,
  sharedPullRequestSummaryAtom,
} from "~/state/pullRequests";
import { PullRequestChecksPopover } from "../pullRequest/PullRequestChecksPopover";
import { linkedPullRequestRowDetails } from "../pullRequest/pullRequestList.logic";
import { PULL_REQUEST_STATE_PRESENTATION } from "../pullRequest/pullRequestIcons";
import {
  PullRequestDiffStat,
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

function WatchedPullRequest({
  threadRef,
  link,
  reference,
  pr,
  showRepository,
  onOpen,
  onCancelAutoMerge,
}: {
  threadRef: ScopedThreadRef;
  link: ThreadPullRequestLink;
  reference: PullRequestRef | null;
  pr: ReturnType<typeof watchDetails>;
  showRepository: boolean;
  onOpen: (event: MouseEvent<HTMLElement>) => void;
  onCancelAutoMerge?: (() => void) | undefined;
}) {
  const t = useUiTranslation();
  const gt = useGT();
  const m = useMessages();
  const title = pr.title ?? `${link.repository} #${link.number}`;
  const state = resolvePullRequestState(pr, m);
  const checksState = pr.state === "open" ? pr.checksState : null;
  const review = pr.reviewDecision ? reviewDecisionPresentation(pr.reviewDecision) : null;
  const isAutoMerge = link.watch?.autoMerge !== undefined;
  const status =
    pr.state !== "open" ? null : isAutoMerge ? (
      <span className={PULL_REQUEST_STATE_PRESENTATION.merged.toneClassName}>
        {t("Auto-merge & settle on pass")}
      </span>
    ) : pr.mergeability === "conflicting" && pr.baseBranch ? (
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
          environmentId={threadRef.environmentId}
          reference={reference}
          threadRef={threadRef}
          render={<ThreadDetailsControl part="inlineMeta" />}
        />
      ) : null}
      {onCancelAutoMerge ? (
        <ThreadDetailsControl
          type="button"
          variant="ghost-muted"
          size="xs"
          part="inlineMeta"
          onClick={onCancelAutoMerge}
        >
          {t("Cancel")}
        </ThreadDetailsControl>
      ) : null}
    </div>
  );
}

export function WatchedPullRequests({
  threadRef,
  tasks,
  onClose,
}: {
  threadRef: ScopedThreadRef;
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  onClose?: () => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(true);
  const count = tasks.length;
  const remaining = count - WATCH_PREVIEW_LIMIT;
  const thread = useQuietThreadShell(threadRef);
  const projects = useProjects();
  const openLink = useOpenPrLink(threadRef);
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const { cancelAutoMerge } = useThreadAutoMergeAction();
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
  const showRepository = new Set(rows.map((row) => row.link?.repository)).size > 1;
  const visible = expanded ? ranked : ranked.slice(0, WATCH_PREVIEW_LIMIT);
  return (
    <section>
      <div className="flex min-h-7 items-center justify-between gap-2 px-2">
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
      {visible.map(({ task, link, reference, pr }) => {
        if (!link || !pr)
          return (
            <div className="px-2 py-1.5 text-sm" key={task.taskId}>
              {task.description}
            </div>
          );
        return (
          <WatchedPullRequest
            key={task.taskId}
            threadRef={threadRef}
            link={link}
            reference={reference}
            pr={pr}
            showRepository={showRepository}
            onOpen={(event) => {
              if (openLink(event, link.url)) onClose?.();
            }}
            onCancelAutoMerge={
              canOperate && link.watch?.autoMerge !== undefined
                ? () => void cancelAutoMerge(threadRef, link)
                : undefined
            }
          />
        );
      })}
    </section>
  );
}
