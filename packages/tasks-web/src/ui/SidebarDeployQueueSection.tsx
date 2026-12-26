import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ReleaseJob, ReleaseJobKind } from "@t3tools/tasks-contracts/v1";
import { useGT } from "gt-react";
import { AlertCircleIcon, RocketIcon, RotateCwIcon, XIcon } from "lucide-react";
import { useState, useSyncExternalStore } from "react";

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

// Shared 5s clock across all mounted ElapsedLabel instances; stops when hidden or unused.
const ELAPSED_TICK_MS = 5_000;
const elapsedListeners = new Set<() => void>();
let elapsedNowMs = Date.now();
let elapsedIntervalId: number | null = null;
let elapsedVisibilityWired = false;

function notifyElapsedListeners(): void {
  elapsedNowMs = Date.now();
  for (const listener of elapsedListeners) listener();
}

function stopElapsedInterval(): void {
  if (elapsedIntervalId !== null && typeof window !== "undefined") {
    window.clearInterval(elapsedIntervalId);
    elapsedIntervalId = null;
  }
}

function startElapsedInterval(): void {
  if (
    typeof window === "undefined" ||
    typeof document === "undefined" ||
    elapsedIntervalId !== null ||
    elapsedListeners.size === 0 ||
    document.visibilityState !== "visible"
  ) {
    return;
  }
  elapsedIntervalId = window.setInterval(notifyElapsedListeners, ELAPSED_TICK_MS);
}

function onElapsedVisibilityChange(): void {
  if (typeof document === "undefined") return;
  if (document.visibilityState === "visible") {
    notifyElapsedListeners();
    startElapsedInterval();
  } else {
    stopElapsedInterval();
  }
}

function subscribeElapsedClock(listener: () => void): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") return () => {};
  elapsedListeners.add(listener);
  elapsedNowMs = Date.now();
  if (!elapsedVisibilityWired) {
    document.addEventListener("visibilitychange", onElapsedVisibilityChange);
    elapsedVisibilityWired = true;
  }
  startElapsedInterval();
  return () => {
    elapsedListeners.delete(listener);
    if (elapsedListeners.size === 0) {
      stopElapsedInterval();
      if (elapsedVisibilityWired) {
        document.removeEventListener("visibilitychange", onElapsedVisibilityChange);
        elapsedVisibilityWired = false;
      }
    }
  };
}

function readElapsedNowMs(): number {
  return elapsedNowMs;
}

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
  const nowMs = useSyncExternalStore(
    props.startedAt ? subscribeElapsedClock : subscribeNoop,
    readElapsedNowMs,
    readElapsedNowMs,
  );
  const text = formatElapsedShort(props.startedAt, nowMs);
  if (!text) return null;
  return (
    <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
      {text}
    </span>
  );
}

function subscribeNoop(): () => void {
  return () => {};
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
  readonly deployingCount: number;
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
  const deployingCount = activeCount + restartJobs.length + failedJobs.length;
  const totalCount = deployingCount + readyItems.length;

  return {
    runningJobs,
    queuedJobs,
    restartJobs,
    failedJobs,
    readyItems,
    activeCount,
    deployingCount,
    totalCount,
  };
}

export interface ReadyToDeployGroup {
  readonly projectKey: string;
  readonly projectTitle: string;
  readonly items: ReadonlyArray<ReadyToDeployItem>;
}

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

async function triggerReleaseWithToast(
  gt: ReturnType<typeof useGT>,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  kind: ReleaseJobKind,
): Promise<boolean> {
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
}

export interface SidebarReadyToDeploySectionProps {
  readonly items: ReadonlyArray<ReadyToDeployItem>;
  readonly onOpenThread: (environmentId: EnvironmentId, threadId: ThreadId) => void;
  readonly onDismissReadyDeploy: (key: string) => void;
}

export function SidebarReadyToDeploySection(props: SidebarReadyToDeploySectionProps) {
  const gt = useGT();
  const [startingKey, setStartingKey] = useState<string | null>(null);
  const [armedAction, setArmedAction] = useState<{
    readonly itemKey: string;
    readonly kind: ReleaseJobKind;
  } | null>(null);

  if (props.items.length === 0) return null;

  const readyGroups = groupReadyDeployItems(props.items);

  const handleStartReady = async (item: ReadyToDeployItem, kind: ReleaseJobKind) => {
    const busyKey = `${item.key}:${kind}`;
    if (startingKey === busyKey) return;
    setArmedAction(null);
    setStartingKey(busyKey);
    try {
      await triggerReleaseWithToast(gt, item.environmentId, item.threadId, kind);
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
            ? "border-t border-border/50 px-2.5 py-1.5 first:border-t-0"
            : "rounded-lg border border-border bg-card px-2.5 py-1.5",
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
                  "truncate text-[11px] text-muted-foreground",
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

  return (
    <section aria-label={gt`Ready to deploy`} className="flex min-w-0 shrink-0 flex-col gap-1.5">
      <div className="flex items-center justify-between px-1">
        <div className="flex items-center gap-1.5">
          <RocketIcon className="size-3 shrink-0 text-muted-foreground" />
          <span className="text-[11px] font-medium tracking-[0.06em] text-muted-foreground uppercase">
            {gt`Ready to deploy`}
          </span>
        </div>
        <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
          {props.items.length}
        </span>
      </div>

      <div className="flex min-w-0 flex-col gap-1.5">
        {readyGroups.map((group) => {
          if (group.items.length === 1) {
            return renderReadyRow(group.items[0]!, false);
          }
          return (
            <div
              key={`ready-group:${group.projectKey}`}
              className="flex min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-card"
            >
              <div className="flex min-w-0 items-center justify-between gap-2 border-b border-border/50 px-2.5 py-1.5">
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
    </section>
  );
}

export interface SidebarDeployingSectionProps {
  readonly environmentId: EnvironmentId;
  readonly summary: DeployQueueSummary;
  readonly onOpenThread: (environmentId: EnvironmentId, threadId: ThreadId) => void;
  readonly onResolveConflicts?: (
    environmentId: EnvironmentId,
    job: ReleaseJob,
    conflict: ReleaseConflictInfo,
  ) => void;
  readonly onDismissRelease: (id: string) => Promise<void>;
}

export function SidebarDeployingSection(props: SidebarDeployingSectionProps) {
  const gt = useGT();
  const [restartingJobId, setRestartingJobId] = useState<string | null>(null);
  const [retryingJobId, setRetryingJobId] = useState<string | null>(null);

  const { summary } = props;
  if (summary.deployingCount === 0) return null;

  const handleRestart = async (job: ReleaseJob) => {
    if (restartingJobId === job.id) return;
    setRestartingJobId(job.id);
    try {
      const res = await readTasksWebClient(props.environmentId).releases.restartReleaseApp({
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
      const started = await triggerReleaseWithToast(
        gt,
        props.environmentId,
        job.threadId,
        job.kind,
      );
      if (started) {
        void props.onDismissRelease(job.id);
      }
    } finally {
      setRetryingJobId((cur) => (cur === job.id ? null : cur));
    }
  };

  const dotClass =
    summary.failedJobs.length > 0 && summary.activeCount === 0
      ? "bg-error"
      : summary.activeCount > 0
        ? "bg-info"
        : "bg-success";

  return (
    <section aria-label={gt`Deploying`} className="flex min-w-0 shrink-0 flex-col gap-1.5">
      <div className="flex items-center justify-between px-1">
        <div className="flex items-center gap-1.5">
          <span className={cn("size-1.5 shrink-0 rounded-full", dotClass)} />
          <span className="text-[11px] font-medium tracking-[0.06em] text-muted-foreground uppercase">
            {gt`Deploying`}
          </span>
        </div>
        <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
          {summary.deployingCount}
        </span>
      </div>

      <div className="flex min-w-0 flex-col gap-1.5">
        {summary.runningJobs.map((job) => (
          <button
            key={`run:${job.id}`}
            type="button"
            onClick={() => props.onOpenThread(props.environmentId, job.threadId)}
            className="flex w-full min-w-0 flex-col gap-0.5 rounded-lg border border-info/30 bg-card px-2.5 py-1.5 text-left transition-colors hover:bg-accent/45"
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
            {job.step ? (
              <span className="w-full truncate pl-4.5 font-mono text-[11px] text-info-foreground/90">
                {job.step}
              </span>
            ) : null}
          </button>
        ))}

        {summary.queuedJobs.map((job, index) => {
          const position = job.queuePosition ?? index + 1;
          return (
            <button
              key={`queued:${job.id}`}
              type="button"
              onClick={() => props.onOpenThread(props.environmentId, job.threadId)}
              className="flex w-full min-w-0 items-center justify-between gap-2 rounded-lg border border-border bg-card px-2.5 py-1.5 text-left transition-colors hover:bg-accent/45"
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

        {summary.restartJobs.map((job) => (
          <div
            key={`restart:${job.id}`}
            className="flex min-w-0 items-center justify-between gap-2 rounded-lg border border-success/30 bg-success-surface/65 px-2.5 py-1.5"
          >
            <button
              type="button"
              onClick={() => props.onOpenThread(props.environmentId, job.threadId)}
              className="flex min-w-0 flex-1 flex-col gap-0.5 text-left"
            >
              <div className="flex min-w-0 items-center gap-1.5">
                <RotateCwIcon className="size-3 shrink-0 text-success-foreground" />
                <span className="truncate text-xs font-medium text-success-foreground">
                  {gt`${{ project: job.projectTitle }} updated`}
                </span>
              </div>
              <span className="truncate pl-4.5 text-[10px] text-success-foreground/80">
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

        {summary.failedJobs.map((job) => {
          const conflict = parseReleaseConflict(job.error);
          return (
            <div
              key={`failed:${job.id}`}
              className="flex min-w-0 flex-col gap-1 rounded-lg border border-error/30 bg-error-surface/65 px-2.5 py-1.5"
            >
              <div className="flex min-w-0 items-start justify-between gap-2">
                <button
                  type="button"
                  onClick={() => props.onOpenThread(props.environmentId, job.threadId)}
                  className="flex min-w-0 flex-1 flex-col gap-0.5 text-left"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <AlertCircleIcon className="size-3 shrink-0 text-error-foreground" />
                    <span className="truncate text-xs font-medium text-error-foreground">
                      {job.outcome?.push === "failed"
                        ? gt`Not pushed · ${{ project: job.projectTitle }}`
                        : job.kind === "merge"
                          ? gt`Merge failed · ${{ project: job.projectTitle }}`
                          : gt`Deploy failed · ${{ project: job.projectTitle }}`}
                    </span>
                  </div>
                  {job.branch ? (
                    <span className="truncate pl-4.5 font-mono text-[10px] text-error-foreground/75">
                      {job.branch}
                    </span>
                  ) : null}
                </button>
                <div className="flex shrink-0 items-center gap-1">
                  {conflict && props.onResolveConflicts ? (
                    <button
                      type="button"
                      onClick={() => props.onResolveConflicts?.(props.environmentId, job, conflict)}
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
                <p className="line-clamp-3 break-words pl-4.5 text-[10px] leading-snug text-error-foreground/80">
                  {job.error}
                </p>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}
