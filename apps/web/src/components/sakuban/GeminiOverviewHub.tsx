import {
  getThreadSpecOrigin,
  isSpecThreadDrifted,
  isSpecThreadSteered,
  type ProjectOverviewModel,
  type SakubanSectionThreads,
} from "@t3tools/client-runtime/sakuban";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { resolveStoredRef, type SpecWorkspace } from "@t3tools/shared/sakuban";
import { T, Var } from "gt-react";
import {
  ArrowUpRightIcon,
  BookOpenIcon,
  CheckCircle2Icon,
  Columns2Icon,
  GitBranchIcon,
  LayoutGridIcon,
  PlusIcon,
} from "lucide-react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";

export interface GeminiOverviewHubProps {
  readonly projectTitle: string;
  readonly gitBranch: string | null;
  readonly dirtySpecCount: number;
  readonly overview: ProjectOverviewModel;
  readonly workspace: SpecWorkspace | null;
  readonly threadsBySection: ReadonlyMap<string, SakubanSectionThreads>;
  readonly specPending?: boolean;
  readonly specError?: string | null;
  readonly canWrite?: boolean;
  readonly onRefreshSpec?: () => void;
  readonly onOpenBoard: (sectionRef?: string) => void;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onOpenCompare: (sectionRef: string, threadIds: ReadonlyArray<ThreadId>) => void;
  readonly onOpenSpecChanges?: ((threadId: ThreadId) => void) | undefined;
}

function formatModelLabel(thread: EnvironmentThreadShell): string | null {
  const model = thread.modelSelection.model.trim();
  return model.length > 0 ? model : null;
}

function ThreadRow({
  thread,
  tone,
  workspace,
  threadsBySection,
  onOpenBoard,
  onOpenThread,
  onOpenCompare,
  onOpenSpecChanges,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly tone: "attention" | "working" | "neutral";
  readonly workspace: SpecWorkspace | null;
  readonly threadsBySection: ReadonlyMap<string, SakubanSectionThreads>;
  readonly onOpenBoard: (sectionRef?: string) => void;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onOpenCompare: (sectionRef: string, threadIds: ReadonlyArray<ThreadId>) => void;
  readonly onOpenSpecChanges?: ((threadId: ThreadId) => void) | undefined;
}) {
  const origin = getThreadSpecOrigin(thread);
  const resolvedRef = origin
    ? ((workspace ? resolveStoredRef(workspace, origin.sectionRef)?.ref : undefined) ??
      origin.sectionRef)
    : null;
  const sectionBucket = resolvedRef ? threadsBySection.get(resolvedRef) : undefined;
  const comparableIds =
    resolvedRef && sectionBucket && sectionBucket.all.length >= 2
      ? sectionBucket.all.slice(0, 4).map((t) => t.id)
      : null;
  const modelLabel = formatModelLabel(thread);
  const drifted = isSpecThreadDrifted(thread, workspace);
  const steered = isSpecThreadSteered(thread);

  const dotClass =
    tone === "attention" ? "bg-warning" : tone === "working" ? "bg-info" : "bg-muted-foreground/50";

  return (
    <div className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-card px-3.5 py-2.5 transition-colors hover:border-border">
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        <span className={`size-2 shrink-0 rounded-full ${dotClass}`} aria-hidden="true" />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              onClick={() => onOpenThread(thread.id)}
              className="truncate text-left text-sm font-medium text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              {thread.title}
            </button>
            {drifted ? (
              onOpenSpecChanges ? (
                <button
                  type="button"
                  onClick={() => onOpenSpecChanges(thread.id)}
                  className="cursor-pointer rounded transition-opacity hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <Badge size="sm" variant="warning">
                    <T>Spec changed</T>
                  </Badge>
                </button>
              ) : (
                <Badge size="sm" variant="warning">
                  <T>Spec changed</T>
                </Badge>
              )
            ) : null}
            {steered ? (
              <Badge size="sm" variant="outline">
                <T>Steered</T>
              </Badge>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
            {resolvedRef ? (
              <button
                type="button"
                onClick={() => onOpenBoard(resolvedRef)}
                className="inline-flex max-w-full items-center gap-1 rounded bg-muted/60 px-1.5 py-0.5 font-mono text-2xs text-foreground/80 outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <span aria-hidden="true">§</span>
                <span dir="ltr" className="truncate">
                  {resolvedRef}
                </span>
              </button>
            ) : null}
            {thread.branch ? (
              <span className="inline-flex items-center gap-1 rounded bg-muted/40 px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                <GitBranchIcon className="size-3" />
                <span dir="ltr" className="truncate">
                  {thread.branch}
                </span>
              </span>
            ) : null}
            {modelLabel ? (
              <span dir="ltr" className="truncate font-mono text-2xs text-muted-foreground">
                {modelLabel}
              </span>
            ) : null}
          </div>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {resolvedRef && comparableIds ? (
          <Button
            size="xs"
            variant="ghost"
            onClick={() => onOpenCompare(resolvedRef, comparableIds)}
          >
            <Columns2Icon />
            <T>Compare</T>
          </Button>
        ) : null}
        <Button size="xs" variant="outline" onClick={() => onOpenThread(thread.id)}>
          <T>Open</T>
          <ArrowUpRightIcon />
        </Button>
      </div>
    </div>
  );
}

export function GeminiOverviewHub({
  projectTitle,
  gitBranch,
  dirtySpecCount,
  overview,
  workspace,
  threadsBySection,
  specPending = false,
  specError = null,
  canWrite,
  onRefreshSpec,
  onOpenBoard,
  onOpenThread,
  onOpenCompare,
  onOpenSpecChanges,
}: GeminiOverviewHubProps) {
  const hasSpec = overview.specChapters.length > 0;

  return (
    <div className="flex min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-6 py-6">
        <div className="flex flex-col gap-0.5">
          <h1 className="truncate text-lg font-semibold tracking-tight text-foreground">
            {projectTitle}
          </h1>
          <p className="text-xs text-muted-foreground">
            <T>
              <Var>{overview.totalActiveThreads}</Var> active threads ·{" "}
              <Var>{overview.totalLinkedThreads}</Var> linked to spec
            </T>
          </p>
        </div>

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <div className="flex flex-col gap-6 lg:col-span-7">
            <section className="flex flex-col gap-2.5">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <T>Needs attention</T>
                </h2>
                {overview.needsAttention.length > 0 ? (
                  <Badge size="sm" variant="warning">
                    {overview.needsAttention.length}
                  </Badge>
                ) : null}
              </div>

              {overview.needsAttention.length === 0 ? (
                <div className="flex items-center gap-2 rounded-lg border border-border/50 bg-muted/20 px-3.5 py-2.5 text-xs text-muted-foreground">
                  <CheckCircle2Icon className="size-3.5 shrink-0 text-success-foreground" />
                  <T>All caught up. No threads waiting on you.</T>
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {overview.needsAttention.map((thread) => (
                    <ThreadRow
                      key={thread.id}
                      thread={thread}
                      tone="attention"
                      workspace={workspace}
                      threadsBySection={threadsBySection}
                      onOpenBoard={onOpenBoard}
                      onOpenThread={onOpenThread}
                      onOpenCompare={onOpenCompare}
                      onOpenSpecChanges={onOpenSpecChanges}
                    />
                  ))}
                </div>
              )}
            </section>

            <section className="flex flex-col gap-2.5">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <T>Active &amp; working</T>
                </h2>
                {overview.working.length > 0 ? (
                  <Badge size="sm" variant="info">
                    {overview.working.length}
                  </Badge>
                ) : null}
              </div>

              {overview.working.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  <T>No agents actively running right now.</T>
                </p>
              ) : (
                <div className="flex flex-col gap-2">
                  {overview.working.map((thread) => (
                    <ThreadRow
                      key={thread.id}
                      thread={thread}
                      tone="working"
                      workspace={workspace}
                      threadsBySection={threadsBySection}
                      onOpenBoard={onOpenBoard}
                      onOpenThread={onOpenThread}
                      onOpenCompare={onOpenCompare}
                      onOpenSpecChanges={onOpenSpecChanges}
                    />
                  ))}
                </div>
              )}
            </section>

            {overview.recentUnlinked.length > 0 ? (
              <section className="flex flex-col gap-2.5">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    <T>Recent unlinked</T>
                  </h2>
                  <span className="text-2xs text-muted-foreground">
                    {overview.recentUnlinked.length}
                  </span>
                </div>
                <div className="flex flex-col gap-1.5">
                  {overview.recentUnlinked.map((thread) => (
                    <ThreadRow
                      key={thread.id}
                      thread={thread}
                      tone="neutral"
                      workspace={workspace}
                      threadsBySection={threadsBySection}
                      onOpenBoard={onOpenBoard}
                      onOpenThread={onOpenThread}
                      onOpenCompare={onOpenCompare}
                      onOpenSpecChanges={onOpenSpecChanges}
                    />
                  ))}
                </div>
              </section>
            ) : null}
          </div>

          <aside className="flex flex-col gap-4 lg:col-span-5">
            {specPending && !workspace ? (
              <div className="flex flex-col gap-3 rounded-xl border border-border/80 bg-card p-5">
                <div className="flex items-center gap-2 text-foreground">
                  <BookOpenIcon className="size-4 text-muted-foreground" />
                  <h2 className="text-sm font-semibold">
                    <T>Living Spec</T>
                  </h2>
                </div>
                <p className="text-xs text-muted-foreground">
                  <T>Loading project spec…</T>
                </p>
              </div>
            ) : specError && !workspace ? (
              <div className="flex flex-col gap-3 rounded-xl border border-border/80 bg-card p-5">
                <div className="flex items-center gap-2 text-foreground">
                  <BookOpenIcon className="size-4 text-muted-foreground" />
                  <h2 className="text-sm font-semibold">
                    <T>Living Spec</T>
                  </h2>
                </div>
                <p className="text-xs text-destructive-foreground">{specError}</p>
                {onRefreshSpec ? (
                  <div>
                    <Button size="xs" variant="outline" onClick={onRefreshSpec}>
                      <T>Retry</T>
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : hasSpec ? (
              <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <BookOpenIcon className="size-4 shrink-0 text-muted-foreground" />
                    <h2 className="text-sm font-semibold text-foreground">
                      <T>Living Spec</T>
                    </h2>
                  </div>
                  <Button size="xs" variant="default" onClick={() => onOpenBoard()}>
                    <LayoutGridIcon />
                    <T>Open Board</T>
                  </Button>
                </div>

                {gitBranch || dirtySpecCount > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {gitBranch ? (
                      <Badge size="sm" variant="secondary">
                        <GitBranchIcon />
                        <span dir="ltr">{gitBranch}</span>
                      </Badge>
                    ) : null}
                    {dirtySpecCount > 0 ? (
                      <Badge size="sm" variant="warning">
                        <T>
                          +<Var>{dirtySpecCount}</Var> edited
                        </T>
                      </Badge>
                    ) : null}
                  </div>
                ) : null}

                <div className="flex flex-col divide-y divide-border/60 rounded-lg border border-border/60 bg-background">
                  {overview.specChapters.map((chapter) => (
                    <button
                      key={chapter.key}
                      type="button"
                      onClick={() => onOpenBoard(chapter.firstSectionRef ?? undefined)}
                      className="flex items-center justify-between gap-3 px-3 py-2.5 text-left outline-none transition-colors hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="truncate text-xs font-medium text-foreground">
                          {chapter.title}
                        </span>
                        <span
                          dir="ltr"
                          className="truncate font-mono text-2xs text-muted-foreground"
                        >
                          {chapter.path}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {chapter.attentionCount > 0 ? (
                          <Badge size="sm" variant="warning">
                            {chapter.attentionCount}
                          </Badge>
                        ) : null}
                        {chapter.activeThreadCount > 0 ? (
                          <Badge size="sm" variant="info">
                            {chapter.activeThreadCount}
                          </Badge>
                        ) : null}
                        <span className="font-mono text-2xs text-muted-foreground">
                          {chapter.doneCount}/{chapter.sectionCount}
                        </span>
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-3 rounded-xl border border-border/80 bg-card p-5">
                <div className="flex items-center gap-2 text-foreground">
                  <BookOpenIcon className="size-4 text-muted-foreground" />
                  <h2 className="text-sm font-semibold">
                    <T>Living Spec</T>
                  </h2>
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  <T>
                    This project does not have a spec/ folder yet. Organize architecture and tasks
                    as markdown chapters to launch focused agent runs directly from sections.
                  </T>
                </p>
                <div>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={canWrite === false}
                    onClick={() => onOpenBoard()}
                  >
                    <PlusIcon />
                    <T>Start living spec</T>
                  </Button>
                </div>
              </div>
            )}
          </aside>
        </div>
      </div>
    </div>
  );
}
