import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { ReleaseJob, ReleaseJobKind } from "@t3tools/tasks-contracts/v1";
import { useGT } from "gt-react";
import {
  AlertCircleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  RocketIcon,
  RotateCwIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { PullRequestGlyph } from "../../../../apps/web/src/components/pullRequest/pullRequestIcons.tsx";
import { stackedThreadToast, toastManager } from "../../../../apps/web/src/components/ui/toast.tsx";
import {
  Tooltip,
  TooltipPopup,
  TooltipTrigger,
} from "../../../../apps/web/src/components/ui/tooltip.tsx";
import { cn } from "../../../../apps/web/src/lib/utils.ts";
import type { TrackedThreadDeployStatus } from "../../../../apps/web/src/product/releaseActions.ts";
import { readTasksWebClient } from "../environmentApi.ts";
import { startThreadRelease } from "./useCueReleases.ts";

function formatElapsedShort(iso: string | null | undefined, nowMs: number): string {
  if (!iso) return "";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  return `${hr}h`;
}

export function ElapsedLabel(props: { readonly startedAt: string | null | undefined }) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ticks leaf elapsed timer while visible without re-rendering the sidebar
  useEffect(() => {
    if (!props.startedAt) return;
    let intervalId: number | null = null;
    const stop = () => {
      if (intervalId !== null) {
        window.clearInterval(intervalId);
        intervalId = null;
      }
    };
    const start = () => {
      if (intervalId !== null || document.visibilityState !== "visible") return;
      intervalId = window.setInterval(() => setNowMs(Date.now()), 5_000);
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        setNowMs(Date.now());
        start();
      } else {
        stop();
      }
    };
    start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [props.startedAt]);

  const text = formatElapsedShort(props.startedAt, nowMs);
  if (!text) return null;
  return (
    <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
      {text}
    </span>
  );
}

type NormalizedReleaseStatus = "running" | "queued" | "succeeded" | "failed";

function readReleaseStatus(job: ReleaseJob): NormalizedReleaseStatus {
  if (job.status === "running") return job.queuePosition ? "queued" : "running";
  return job.status;
}

function isRestartReadyJob(job: ReleaseJob): boolean {
  if (readReleaseStatus(job) !== "succeeded") return false;
  if (typeof job.canRestart === "boolean") return job.canRestart;
  if (job.kind !== "deploy") return false;
  const statusText = `${job.summary ?? ""} ${job.step}`;
  return /\brestart\b/i.test(statusText);
}

function isDefaultMainBranch(branch: string | null | undefined): boolean {
  if (!branch) return true;
  const normalized = branch.trim().toLowerCase();
  return (
    normalized === "" || normalized === "main" || normalized === "master" || normalized === "head"
  );
}

export interface ReadyToDeployItem {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: string;
  readonly projectTitle: string;
  readonly threadTitle: string | null;
  readonly branch: string | null;
  readonly headSha: string | null;
  readonly undeployedCommits: number;
  readonly canMergeBranch: boolean;
}

export interface ReadyToDeployCandidate extends TrackedThreadDeployStatus {
  readonly threadTitle?: string | null;
  readonly updatedAt?: string | null;
  readonly isWorktree?: boolean;
}

export interface DeployQueueSummary {
  readonly runningJobs: ReadonlyArray<ReleaseJob>;
  readonly queuedJobs: ReadonlyArray<ReleaseJob>;
  readonly restartJobs: ReadonlyArray<ReleaseJob>;
  readonly failedJobs: ReadonlyArray<ReleaseJob>;
  readonly readyItems: ReadonlyArray<ReadyToDeployItem>;
  readonly activeCount: number;
  readonly totalCount: number;
}

export function summarizeDeployQueue(input: {
  readonly releases: ReadonlyArray<ReleaseJob>;
  readonly readyCandidates: ReadonlyArray<ReadyToDeployCandidate>;
  readonly dismissedDeployKeys: ReadonlySet<string>;
}): DeployQueueSummary {
  const runningJobs: ReleaseJob[] = [];
  const queuedJobs: ReleaseJob[] = [];
  const restartJobs: ReleaseJob[] = [];
  const failedJobs: ReleaseJob[] = [];

  for (const job of input.releases) {
    const status = readReleaseStatus(job);
    if (status === "running") {
      runningJobs.push(job);
    } else if (status === "queued") {
      queuedJobs.push(job);
    } else if (status === "failed") {
      failedJobs.push(job);
    } else if (isRestartReadyJob(job)) {
      restartJobs.push(job);
    }
  }

  const activeJobs = [...runningJobs, ...queuedJobs];
  const dedupedReady = new Map<
    string,
    { readonly item: ReadyToDeployItem; readonly updatedAt: string }
  >();

  for (const candidate of input.readyCandidates) {
    const { status } = candidate;
    if (
      !status.hasDeployScript ||
      !status.projectId ||
      status.undeployedCommits <= 0 ||
      status.deploying
    ) {
      continue;
    }

    const branch = status.branch?.trim() || null;
    const headSha = status.headSha?.trim() || null;
    const hasActiveRelease = activeJobs.some(
      (job) =>
        job.threadId === candidate.threadId ||
        (job.projectId === status.projectId && (!branch || !job.branch || job.branch === branch)),
    );
    if (hasActiveRelease) continue;

    const dedupeKey = headSha
      ? `${candidate.environmentId}:${status.projectId}:sha:${headSha}`
      : `${candidate.environmentId}:${status.projectId}:branch:${branch ?? candidate.threadId}`;
    const dismissKey = `${candidate.environmentId}:${status.projectId}:${branch ?? candidate.threadId}:${status.undeployedCommits}`;
    if (input.dismissedDeployKeys.has(dismissKey)) continue;

    const item: ReadyToDeployItem = {
      key: dismissKey,
      environmentId: candidate.environmentId,
      threadId: candidate.threadId,
      projectId: status.projectId,
      projectTitle: status.projectTitle,
      threadTitle: candidate.threadTitle ?? null,
      branch,
      headSha,
      undeployedCommits: status.undeployedCommits,
      canMergeBranch: Boolean(candidate.isWorktree || !isDefaultMainBranch(branch)),
    };
    const updatedAt = candidate.updatedAt ?? "";
    const existing = dedupedReady.get(dedupeKey);
    if (
      !existing ||
      item.undeployedCommits > existing.item.undeployedCommits ||
      (item.undeployedCommits === existing.item.undeployedCommits && updatedAt > existing.updatedAt)
    ) {
      dedupedReady.set(dedupeKey, { item, updatedAt });
    }
  }

  const readyItems = Array.from(dedupedReady.values())
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map((entry) => entry.item);

  const activeCount = runningJobs.length + queuedJobs.length;
  const totalCount = activeCount + restartJobs.length + failedJobs.length + readyItems.length;

  return {
    runningJobs,
    queuedJobs,
    restartJobs,
    failedJobs,
    readyItems,
    activeCount,
    totalCount,
  };
}

export interface ReadyToDeployGroup {
  readonly projectKey: string;
  readonly projectTitle: string;
  readonly items: ReadonlyArray<ReadyToDeployItem>;
}

/** Groups ready-to-deploy items by project while keeping the freshest project first. */
export function groupReadyDeployItems(
  items: ReadonlyArray<ReadyToDeployItem>,
): ReadonlyArray<ReadyToDeployGroup> {
  const groups = new Map<string, { readonly projectTitle: string; items: ReadyToDeployItem[] }>();
  for (const item of items) {
    const projectKey = `${item.environmentId}:${item.projectId}`;
    const existing = groups.get(projectKey);
    if (existing) {
      existing.items.push(item);
    } else {
      groups.set(projectKey, { projectTitle: item.projectTitle, items: [item] });
    }
  }
  return Array.from(groups.entries(), ([projectKey, group]) => ({
    projectKey,
    projectTitle: group.projectTitle,
    items: group.items,
  }));
}

export interface ReleaseConflictInfo {
  readonly baseBranch: string;
  readonly files: string;
}

export function parseReleaseConflict(error: string | null | undefined): ReleaseConflictInfo | null {
  if (!error) return null;
  const match = /Conflicts with newer work on (\S+) in ([^.]+)\./.exec(error);
  if (!match?.[1] || !match[2]) return null;
  return { baseBranch: match[1], files: match[2].trim() };
}

export interface SidebarDeployQueueSectionProps {
  readonly environmentId: EnvironmentId;
  readonly summary: DeployQueueSummary;
  readonly onOpenThread: (environmentId: EnvironmentId, threadId: ThreadId) => void;
  readonly onResolveConflicts?: (
    environmentId: EnvironmentId,
    job: ReleaseJob,
    conflict: ReleaseConflictInfo,
  ) => void;
  readonly onDismissRelease: (id: string) => Promise<void>;
  readonly onDismissReadyDeploy: (key: string) => void;
}

export function SidebarDeployQueueSection(props: SidebarDeployQueueSectionProps) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const [restartingJobId, setRestartingJobId] = useState<string | null>(null);
  const [retryingJobId, setRetryingJobId] = useState<string | null>(null);
  const [startingKey, setStartingKey] = useState<string | null>(null);
  const [armedAction, setArmedAction] = useState<{
    readonly itemKey: string;
    readonly kind: ReleaseJobKind;
  } | null>(null);

  const { summary } = props;
  if (summary.totalCount === 0) return null;

  const readyGroups = groupReadyDeployItems(summary.readyItems);

  const triggerRelease = async (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    kind: ReleaseJobKind,
  ): Promise<boolean> => {
    try {
      await startThreadRelease(environmentId, threadId, kind);
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: kind === "merge" ? gt`Merging to main in background` : gt`Deploying in background`,
        }),
      );
      return true;
    } catch (error) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: kind === "merge" ? gt`Couldn't start merge` : gt`Couldn't start deploy`,
          description: error instanceof Error ? error.message : gt`Try again.`,
        }),
      );
      return false;
    }
  };

  const handleRestart = async (job: ReleaseJob) => {
    if (restartingJobId === job.id) return;
    setRestartingJobId(job.id);
    try {
      const res = await readTasksWebClient(props.environmentId).bots.restartReleaseApp({
        id: job.id,
      });
      // A not-pushed deploy stays listed: restarting does not land its commits.
      if (job.status === "succeeded") void props.onDismissRelease(job.id);
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: gt`Restarting ${{ project: job.projectTitle }}`,
          description: res.detail,
        }),
      );
    } catch (error) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Couldn't restart ${{ project: job.projectTitle }}`,
          description: error instanceof Error ? error.message : gt`Try again.`,
        }),
      );
    } finally {
      setRestartingJobId((cur) => (cur === job.id ? null : cur));
    }
  };

  const handleRetry = async (job: ReleaseJob) => {
    if (retryingJobId === job.id) return;
    setRetryingJobId(job.id);
    try {
      const started = await triggerRelease(props.environmentId, job.threadId, job.kind);
      if (started) {
        void props.onDismissRelease(job.id);
      }
    } finally {
      setRetryingJobId((cur) => (cur === job.id ? null : cur));
    }
  };

  const handleStartReady = async (item: ReadyToDeployItem, kind: ReleaseJobKind) => {
    const busyKey = `${item.key}:${kind}`;
    if (startingKey === busyKey) return;
    setArmedAction(null);
    setStartingKey(busyKey);
    try {
      await triggerRelease(item.environmentId, item.threadId, kind);
    } finally {
      setStartingKey((cur) => (cur === busyKey ? null : cur));
    }
  };

  const renderReadyRow = (item: ReadyToDeployItem, inProjectGroup: boolean) => {
    const merging = startingKey === `${item.key}:merge`;
    const deploying = startingKey === `${item.key}:deploy`;
    const busy = merging || deploying;
    const armedKind = armedAction?.itemKey === item.key ? armedAction.kind : null;
    const commitLabel =
      item.undeployedCommits === 1
        ? gt`1 commit`
        : gt`${{ count: item.undeployedCommits }} commits`;
    const branchLabel = item.branch && !isDefaultMainBranch(item.branch) ? item.branch : null;
    const headline = inProjectGroup
      ? (item.threadTitle ?? branchLabel ?? item.projectTitle)
      : item.projectTitle;
    const subline = inProjectGroup
      ? branchLabel && branchLabel !== headline
        ? `${branchLabel} · ${commitLabel}`
        : commitLabel
      : item.threadTitle && branchLabel
        ? `${item.threadTitle} · ${branchLabel}`
        : (item.threadTitle ?? branchLabel);

    const confirmMessage =
      armedKind === "merge"
        ? branchLabel
          ? gt`Merge ${{ branch: branchLabel }} into main without deploying?`
          : gt`Merge into main without deploying?`
        : item.canMergeBranch
          ? branchLabel
            ? gt`Merge ${{ branch: branchLabel }} into main & deploy ${{ project: item.projectTitle }}?`
            : gt`Merge into main & deploy ${{ project: item.projectTitle }}?`
          : gt`Deploy ${{ project: item.projectTitle }} (${{ commits: commitLabel }})?`;

    return (
      <div
        key={`ready:${item.key}`}
        className={cn(
          "flex min-w-0 flex-col gap-1.5",
          inProjectGroup
            ? "border-t border-border/50 px-2 py-1.5 first:border-t-0"
            : "rounded-md border border-border/70 bg-background/60 px-2 py-1.5",
        )}
      >
        <div className="flex min-w-0 items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => props.onOpenThread(item.environmentId, item.threadId)}
            className="flex min-w-0 flex-1 flex-col gap-0.5 text-left"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              {!inProjectGroup ? (
                <RocketIcon className="size-3 shrink-0 text-muted-foreground" />
              ) : null}
              <span className="truncate text-xs font-medium text-foreground">{headline}</span>
              {!inProjectGroup ? (
                <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                  {commitLabel}
                </span>
              ) : null}
            </div>
            {subline ? (
              <span
                className={cn(
                  "truncate text-[10px] text-muted-foreground",
                  !inProjectGroup && "pl-4.5",
                )}
              >
                {subline}
              </span>
            ) : null}
          </button>
          <div className="flex shrink-0 items-center gap-1">
            {item.canMergeBranch ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={gt`Merge ${{ project: item.projectTitle }} to main only`}
                      onClick={() => setArmedAction({ itemKey: item.key, kind: "merge" })}
                      className="inline-flex items-center justify-center rounded-md border border-border bg-card p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
                    />
                  }
                >
                  <PullRequestGlyph.merged className="size-3" />
                </TooltipTrigger>
                <TooltipPopup side="top">{gt`Merge to main only (without deploying)`}</TooltipPopup>
              </Tooltip>
            ) : null}
            <button
              type="button"
              disabled={busy}
              onClick={() => setArmedAction({ itemKey: item.key, kind: "deploy" })}
              className="rounded-md bg-primary px-2 py-0.5 text-[11px] font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {deploying
                ? gt`Starting…`
                : merging
                  ? gt`Merging…`
                  : item.canMergeBranch
                    ? gt`Merge & Deploy`
                    : gt`Deploy`}
            </button>
            <button
              type="button"
              onClick={() => {
                if (armedAction?.itemKey === item.key) setArmedAction(null);
                props.onDismissReadyDeploy(item.key);
              }}
              aria-label={gt`Dismiss deploy notice`}
              className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <XIcon className="size-3" />
            </button>
          </div>
        </div>

        {armedKind ? (
          <div className="flex items-center justify-between gap-2 rounded border border-border/80 bg-muted/50 px-2 py-1 text-[11px]">
            <span className="min-w-0 truncate text-foreground/90">{confirmMessage}</span>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => setArmedAction(null)}
                className="rounded px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                {gt`Cancel`}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleStartReady(item, armedKind)}
                className="rounded bg-primary px-2 py-0.5 text-[11px] font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {gt`Approve`}
              </button>
            </div>
          </div>
        ) : null}
      </div>
    );
  };

  const primaryRunning = summary.runningJobs[0] ?? null;
  const primaryRestart = summary.restartJobs[0] ?? null;
  const primaryFailed = summary.failedJobs[0] ?? null;
  const primaryReady = summary.readyItems[0] ?? null;
  const extraCount = Math.max(0, summary.totalCount - 1);

  const barTone = primaryRunning
    ? "running"
    : summary.queuedJobs.length > 0
      ? "queued"
      : primaryRestart
        ? "restart"
        : primaryFailed
          ? "failed"
          : "ready";

  const summaryHeadline = (() => {
    if (primaryRunning) {
      return primaryRunning.kind === "merge"
        ? gt`Merging ${{ project: primaryRunning.projectTitle }}`
        : gt`Deploying ${{ project: primaryRunning.projectTitle }}`;
    }
    if (summary.queuedJobs.length > 0) {
      return gt`${{ count: summary.queuedJobs.length }} queued to deploy`;
    }
    if (primaryRestart) {
      return summary.restartJobs.length === 1
        ? gt`Restart ready · ${{ project: primaryRestart.projectTitle }}`
        : gt`${{ count: summary.restartJobs.length }} restarts ready`;
    }
    if (primaryFailed) {
      if (summary.failedJobs.length === 1) {
        if (primaryFailed.outcome?.push === "failed") {
          return gt`Not pushed · ${{ project: primaryFailed.projectTitle }}`;
        }
        return primaryFailed.kind === "merge"
          ? gt`Merge failed · ${{ project: primaryFailed.projectTitle }}`
          : gt`Deploy failed · ${{ project: primaryFailed.projectTitle }}`;
      }
      return gt`${{ count: summary.failedJobs.length }} releases failed`;
    }
    if (primaryReady && summary.readyItems.length === 1) {
      return primaryReady.undeployedCommits === 1
        ? gt`${{ project: primaryReady.projectTitle }} · 1 commit ready`
        : gt`${{ project: primaryReady.projectTitle }} · ${{ count: primaryReady.undeployedCommits }} commits ready`;
    }
    return gt`${{ count: summary.readyItems.length }} ready to deploy`;
  })();

  const cardSurfaceClass =
    barTone === "failed"
      ? "border-error/30 bg-error-surface/65"
      : barTone === "restart"
        ? "border-success/30 bg-success-surface/65"
        : barTone === "running" || barTone === "queued"
          ? "border-info/30 bg-card"
          : "border-border bg-card";

  const barTextClass =
    barTone === "failed"
      ? "text-error-foreground"
      : barTone === "restart"
        ? "text-success-foreground"
        : "text-foreground";

  return (
    <section
      aria-label={gt`Merge & deploy queue`}
      className={cn(
        "flex min-w-0 shrink-0 flex-col overflow-hidden rounded-lg border transition-colors",
        cardSurfaceClass,
      )}
    >
      {/* Compact universal 1-line summary bar (2 lines only while actively building to show live step) */}
      <div className="flex min-w-0 flex-col gap-0.5 px-2.5 py-2">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((current) => !current)}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          >
            {barTone === "failed" ? (
              <AlertCircleIcon className="size-3.5 shrink-0 text-error-foreground" />
            ) : barTone === "restart" ? (
              <RotateCwIcon className="size-3.5 shrink-0 text-success-foreground" />
            ) : barTone === "running" || barTone === "queued" ? (
              <span className="size-1.5 shrink-0 rounded-full bg-info" />
            ) : (
              <RocketIcon className="size-3.5 shrink-0 text-muted-foreground" />
            )}
            <span className={cn("truncate text-xs font-medium", barTextClass)}>
              {summaryHeadline}
            </span>
            {extraCount > 0 && (primaryRunning || summary.readyItems.length === 1) ? (
              <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 font-mono text-[10px] leading-none tabular-nums text-muted-foreground">
                +{extraCount}
              </span>
            ) : null}
            {expanded ? (
              <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
            )}
          </button>

          {/* Single inline action for the most urgent item */}
          {primaryRunning ? (
            <ElapsedLabel startedAt={primaryRunning.startedAt} />
          ) : primaryRestart && summary.totalCount === 1 ? (
            <button
              type="button"
              disabled={restartingJobId === primaryRestart.id}
              onClick={() => void handleRestart(primaryRestart)}
              className="shrink-0 rounded-md bg-primary px-2 py-0.5 text-[11px] font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {restartingJobId === primaryRestart.id ? gt`Restarting…` : gt`Restart`}
            </button>
          ) : primaryFailed && summary.totalCount === 1 ? (
            (() => {
              const conflict = parseReleaseConflict(primaryFailed.error);
              if (conflict && props.onResolveConflicts) {
                return (
                  <button
                    type="button"
                    onClick={() =>
                      props.onResolveConflicts?.(props.environmentId, primaryFailed, conflict)
                    }
                    className="shrink-0 rounded-md bg-primary px-2 py-0.5 text-[11px] font-medium text-primary-foreground transition-opacity hover:opacity-90"
                  >
                    {gt`Resolve in thread`}
                  </button>
                );
              }
              return (
                <button
                  type="button"
                  disabled={retryingJobId === primaryFailed.id}
                  onClick={() => void handleRetry(primaryFailed)}
                  className="shrink-0 rounded-md border border-error/30 bg-card/85 px-2 py-0.5 text-[11px] font-medium text-error-foreground transition-colors hover:bg-card disabled:opacity-50"
                >
                  {retryingJobId === primaryFailed.id ? gt`Retrying…` : gt`Retry`}
                </button>
              );
            })()
          ) : primaryReady && summary.totalCount === 1 ? (
            <button
              type="button"
              disabled={startingKey === `${primaryReady.key}:deploy`}
              onClick={() => {
                setExpanded(true);
                setArmedAction({ itemKey: primaryReady.key, kind: "deploy" });
              }}
              className="shrink-0 rounded-md bg-primary px-2 py-0.5 text-[11px] font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {startingKey === `${primaryReady.key}:deploy`
                ? gt`Starting…`
                : primaryReady.canMergeBranch
                  ? gt`Merge & Deploy`
                  : gt`Deploy`}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setExpanded((current) => !current)}
              className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              {summary.totalCount}
            </button>
          )}
        </div>

        {/* Live monospace step on line 2 only while a build is actively running and collapsed */}
        {primaryRunning && !expanded && primaryRunning.step ? (
          <p className="truncate pl-3 font-mono text-[11px] text-info-foreground/90">
            {primaryRunning.step}
          </p>
        ) : null}
      </div>

      {/* Expandable universal dropdown showing every Merge & Deploy item across the app */}
      {expanded ? (
        <div className="flex min-w-0 flex-col gap-1.5 border-t border-border/60 p-2">
          {/* Running jobs */}
          {summary.runningJobs.map((job) => (
            <button
              key={`run:${job.id}`}
              type="button"
              onClick={() => props.onOpenThread(props.environmentId, job.threadId)}
              className="flex w-full min-w-0 flex-col gap-0.5 rounded-md border border-info/25 bg-background/70 px-2 py-1.5 text-left transition-colors hover:bg-accent/55"
            >
              <div className="flex w-full min-w-0 items-center justify-between gap-2">
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  {job.kind === "merge" ? (
                    <PullRequestGlyph.merged className="size-3 shrink-0 text-info-foreground" />
                  ) : (
                    <RocketIcon className="size-3 shrink-0 text-info-foreground" />
                  )}
                  <span className="truncate text-xs font-medium text-foreground">
                    {job.kind === "merge"
                      ? gt`Merging ${{ project: job.projectTitle }}`
                      : gt`Deploying ${{ project: job.projectTitle }}`}
                  </span>
                  {job.branch ? (
                    <span className="min-w-0 truncate font-mono text-[10px] text-muted-foreground">
                      · {job.branch}
                    </span>
                  ) : null}
                </div>
                <ElapsedLabel startedAt={job.startedAt} />
              </div>
              <span className="w-full truncate pl-4.5 font-mono text-[11px] text-info-foreground/90">
                {job.step}
              </span>
            </button>
          ))}

          {/* Queued jobs */}
          {summary.queuedJobs.map((job, index) => {
            const position = job.queuePosition ?? index + 1;
            return (
              <button
                key={`queued:${job.id}`}
                type="button"
                onClick={() => props.onOpenThread(props.environmentId, job.threadId)}
                className="flex w-full min-w-0 items-center justify-between gap-2 rounded-md border border-border/70 bg-background/55 px-2 py-1.5 text-left transition-colors hover:bg-accent/55"
              >
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  {job.kind === "merge" ? (
                    <PullRequestGlyph.merged className="size-3 shrink-0 text-muted-foreground" />
                  ) : (
                    <RocketIcon className="size-3 shrink-0 text-muted-foreground" />
                  )}
                  <span className="truncate text-xs font-medium text-foreground">
                    {job.kind === "merge"
                      ? gt`Merge ${{ project: job.projectTitle }}`
                      : gt`Deploy ${{ project: job.projectTitle }}`}
                  </span>
                  {job.branch ? (
                    <span className="min-w-0 truncate font-mono text-[10px] text-muted-foreground">
                      · {job.branch}
                    </span>
                  ) : null}
                </div>
                <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                  {gt`Queued #${{ position }}`}
                </span>
              </button>
            );
          })}

          {/* Restart-ready jobs */}
          {summary.restartJobs.map((job) => (
            <div
              key={`restart:${job.id}`}
              className="flex min-w-0 items-center justify-between gap-2 rounded-md border border-success/30 bg-success-surface/65 px-2 py-1.5"
            >
              <button
                type="button"
                onClick={() => props.onOpenThread(props.environmentId, job.threadId)}
                className="flex min-w-0 flex-1 flex-col gap-0.5 text-left"
              >
                <span className="truncate text-xs font-medium text-success-foreground">
                  {gt`${{ project: job.projectTitle }} updated`}
                </span>
                <span className="truncate text-[10px] text-success-foreground/80">
                  {job.branch ? `${job.branch} · ${gt`Restart ready`}` : gt`Restart ready`}
                </span>
              </button>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  disabled={restartingJobId === job.id}
                  onClick={() => void handleRestart(job)}
                  className="rounded-md bg-primary px-2 py-0.5 text-[11px] font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
                >
                  {restartingJobId === job.id ? gt`Restarting…` : gt`Restart`}
                </button>
                <button
                  type="button"
                  onClick={() => void props.onDismissRelease(job.id)}
                  aria-label={gt`Dismiss ${{ project: job.projectTitle }} restart`}
                  className="rounded p-0.5 text-success-foreground/75 transition-colors hover:bg-success/15 hover:text-success-foreground"
                >
                  <XIcon className="size-3" />
                </button>
              </div>
            </div>
          ))}

          {/* Failed jobs */}
          {summary.failedJobs.map((job) => {
            const conflict = parseReleaseConflict(job.error);
            return (
              <div
                key={`failed:${job.id}`}
                className="flex min-w-0 flex-col gap-1 rounded-md border border-error/30 bg-error-surface/65 px-2 py-1.5"
              >
                <div className="flex min-w-0 items-start justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => props.onOpenThread(props.environmentId, job.threadId)}
                    className="flex min-w-0 flex-1 flex-col gap-0.5 text-left"
                  >
                    <span className="truncate text-xs font-medium text-error-foreground">
                      {job.kind === "merge"
                        ? gt`Merge failed · ${{ project: job.projectTitle }}`
                        : gt`Deploy failed · ${{ project: job.projectTitle }}`}
                    </span>
                    {job.branch ? (
                      <span className="truncate font-mono text-[10px] text-error-foreground/75">
                        {job.branch}
                      </span>
                    ) : null}
                  </button>
                  <div className="flex shrink-0 items-center gap-1">
                    {conflict && props.onResolveConflicts ? (
                      <button
                        type="button"
                        onClick={() =>
                          props.onResolveConflicts?.(props.environmentId, job, conflict)
                        }
                        className="rounded-md bg-primary px-2 py-0.5 text-[11px] font-medium text-primary-foreground transition-opacity hover:opacity-90"
                      >
                        {gt`Resolve in thread`}
                      </button>
                    ) : null}
                    {job.canRestart ? (
                      <button
                        type="button"
                        disabled={restartingJobId === job.id}
                        onClick={() => void handleRestart(job)}
                        className="rounded-md border border-error/30 bg-card/85 px-2 py-0.5 text-[11px] font-medium text-error-foreground transition-colors hover:bg-card disabled:opacity-50"
                      >
                        {restartingJobId === job.id ? gt`Restarting…` : gt`Restart`}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      disabled={retryingJobId === job.id}
                      onClick={() => void handleRetry(job)}
                      className="rounded-md border border-error/30 bg-card/85 px-2 py-0.5 text-[11px] font-medium text-error-foreground transition-colors hover:bg-card disabled:opacity-50"
                    >
                      {retryingJobId === job.id ? gt`Retrying…` : gt`Retry`}
                    </button>
                    <button
                      type="button"
                      onClick={() => void props.onDismissRelease(job.id)}
                      aria-label={gt`Dismiss failed release`}
                      className="rounded p-0.5 text-error-foreground/75 transition-colors hover:bg-error/15 hover:text-error-foreground"
                    >
                      <XIcon className="size-3" />
                    </button>
                  </div>
                </div>
                {job.error ? (
                  <p className="line-clamp-3 break-words text-[10px] leading-snug text-error-foreground/80">
                    {job.error}
                  </p>
                ) : null}
              </div>
            );
          })}

          {/* Universal ready-to-merge / ready-to-deploy list grouped by project */}
          {readyGroups.map((group) => {
            if (group.items.length === 1) {
              return renderReadyRow(group.items[0]!, false);
            }
            return (
              <div
                key={`ready-group:${group.projectKey}`}
                className="flex min-w-0 flex-col overflow-hidden rounded-md border border-border/70 bg-background/60"
              >
                <div className="flex min-w-0 items-center justify-between gap-2 border-b border-border/50 px-2 py-1">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <RocketIcon className="size-3 shrink-0 text-muted-foreground" />
                    <span className="truncate text-xs font-medium text-foreground">
                      {group.projectTitle}
                    </span>
                  </div>
                  <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                    {gt`${{ count: group.items.length }} branches`}
                  </span>
                </div>
                <div className="flex min-w-0 flex-col">
                  {group.items.map((item) => renderReadyRow(item, true))}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
