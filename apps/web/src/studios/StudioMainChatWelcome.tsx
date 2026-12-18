import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";
import {
  ArrowRightIcon,
  CalendarClockIcon,
  CheckCircle2Icon,
  ClockIcon,
  CornerDownLeftIcon,
  FileTextIcon,
  FolderIcon,
  GitBranchIcon,
  LayersIcon,
  ListTodoIcon,
  ScrollTextIcon,
} from "lucide-react";

import { ProjectFavicon } from "~/components/ProjectFavicon";
import { RelativeTime } from "~/components/RelativeTime";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useProject, useVisibleThreadShells } from "~/state/entities";
import { projectEnvironment } from "~/state/projects";
import { serverEnvironment } from "~/state/server";

const STUDIO_INSTRUCTIONS_PATH = "INSTRUCTIONS.md";
const STUDIO_FILES_DIR = "files";

export function StudioMainChatWelcome({
  threadRef,
  environmentId,
  projectId,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const gt = useGT();
  const router = useRouter();
  const studio = useProject(scopeProjectRef(environmentId, projectId));
  const allThreads = useVisibleThreadShells();

  const instructionsResult = useAtomValue(
    projectEnvironment.readFile({
      environmentId,
      input: {
        cwd: studio?.workspaceRoot ?? ".",
        relativePath: STUDIO_INSTRUCTIONS_PATH,
      },
    }),
  );

  const filesResult = useAtomValue(
    projectEnvironment.listEntries({
      environmentId,
      input: {
        cwd: studio?.workspaceRoot ?? ".",
        directoryPath: STUDIO_FILES_DIR,
      },
    }),
  );

  const scheduledTasksResult = useAtomValue(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );

  const hasInstructions = AsyncResult.match(instructionsResult, {
    onInitial: () => false,
    onFailure: () => false,
    onSuccess: ({ value }) =>
      value.exists && typeof value.contents === "string" && value.contents.trim().length > 0,
  });

  const fileCount = AsyncResult.match(filesResult, {
    onInitial: () => 0,
    onFailure: () => 0,
    onSuccess: ({ value }) => value.entries.filter((entry) => entry.kind === "file").length,
  });

  const scheduleCount = AsyncResult.match(scheduledTasksResult, {
    onInitial: () => 0,
    onFailure: () => 0,
    onSuccess: ({ value }) => value.tasks.filter((task) => task.projectId === projectId).length,
  });

  const childThreads = allThreads
    .filter(
      (thread) =>
        thread.environmentId === environmentId &&
        thread.projectId === projectId &&
        thread.id !== threadRef.threadId,
    )
    .toSorted((left, right) => {
      const leftNeeds =
        left.hasPendingApprovals || left.hasPendingUserInput
          ? 2
          : threadRuntimeIsActive(left.runtime)
            ? 1
            : 0;
      const rightNeeds =
        right.hasPendingApprovals || right.hasPendingUserInput
          ? 2
          : threadRuntimeIsActive(right.runtime)
            ? 1
            : 0;
      if (leftNeeds !== rightNeeds) return rightNeeds - leftNeeds;
      return right.updatedAt.localeCompare(left.updatedAt);
    });

  const recentThreads = childThreads.slice(0, 4);
  const linkedCount =
    (studio?.linkedProjectIds?.length ?? 0) + (studio?.trackedFolders?.length ?? 0);

  const openPanelTab = (tab: "studio-threads" | "studio-context" | "files") => {
    if (tab === "files") {
      useRightPanelStore.getState().open(threadRef, "files");
      return;
    }
    useRightPanelStore.getState().openStudioWorkspace(threadRef, tab);
  };

  if (!studio) return null;

  return (
    <div
      data-testid="studio-main-chat-welcome"
      className="mx-auto flex w-full max-w-(--chat-content-max-width) flex-col gap-5 px-4 py-8"
    >
      {/* Header */}
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-border/70 bg-secondary/50">
            {studio.projectIcon || studio.faviconPath ? (
              <ProjectFavicon project={studio} className="size-6" />
            ) : (
              <LayersIcon className="size-5 text-muted-foreground" />
            )}
          </span>
          <div className="min-w-0">
            <h1 className="truncate text-xl font-semibold tracking-tight text-foreground">
              {studio.title}
            </h1>
            <p className="text-xs text-muted-foreground">
              <T>Studio main chat</T>
            </p>
          </div>
        </div>
        <p className="text-sm leading-relaxed text-muted-foreground">
          <T>
            Tell this chat what you need. Cue splits bigger work into parallel threads, keeps files
            and instructions shared, and flags anything that needs you.
          </T>
        </p>
      </div>

      {/* Your context card */}
      <div className="flex flex-col divide-y divide-border/50 overflow-hidden rounded-xl border border-border/70 bg-card">
        <div className="flex items-center justify-between px-4 py-2.5">
          <span className="text-xs font-medium text-muted-foreground">
            <T>Your context</T>
          </span>
          <span className="font-mono text-3xs text-muted-foreground/80">
            {studio.workspaceRoot}
          </span>
        </div>

        <button
          type="button"
          onClick={() => openPanelTab("studio-context")}
          className="flex cursor-pointer items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors hover:bg-secondary/40"
        >
          <span className="inline-flex min-w-0 items-center gap-2.5">
            <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-secondary text-muted-foreground">
              <GitBranchIcon className="size-3.5" />
            </span>
            <span className="truncate text-xs font-medium text-foreground">
              {linkedCount > 0 ? (
                <T>
                  <Var>{linkedCount}</Var> linked projects &amp; folders
                </T>
              ) : (
                <T>No linked projects yet</T>
              )}
            </span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 text-2xs text-muted-foreground">
            <T>In the Context tab</T>
            <ArrowRightIcon className="size-3" />
          </span>
        </button>

        <button
          type="button"
          onClick={() => openPanelTab("studio-context")}
          className="flex cursor-pointer items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors hover:bg-secondary/40"
        >
          <span className="inline-flex min-w-0 items-center gap-2.5">
            <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-secondary text-muted-foreground">
              <ScrollTextIcon className="size-3.5" />
            </span>
            <span className="truncate text-xs font-medium text-foreground">
              {hasInstructions ? <T>Studio instructions active</T> : <T>Add shared instructions</T>}
            </span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 text-2xs text-muted-foreground">
            <T>In the Context tab</T>
            <ArrowRightIcon className="size-3" />
          </span>
        </button>

        <button
          type="button"
          onClick={() => openPanelTab(fileCount > 0 ? "studio-context" : "files")}
          className="flex cursor-pointer items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors hover:bg-secondary/40"
        >
          <span className="inline-flex min-w-0 items-center gap-2.5">
            <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-secondary text-muted-foreground">
              {fileCount > 0 ? (
                <FileTextIcon className="size-3.5" />
              ) : (
                <FolderIcon className="size-3.5" />
              )}
            </span>
            <span className="truncate text-xs font-medium text-foreground">
              {fileCount > 0 ? (
                <T>
                  <Var>{fileCount}</Var> Studio files
                </T>
              ) : (
                <T>Studio files folder</T>
              )}
            </span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 text-2xs text-muted-foreground">
            <T>Browse files</T>
            <ArrowRightIcon className="size-3" />
          </span>
        </button>

        <button
          type="button"
          onClick={() =>
            void router.navigate({
              to: "/settings/scheduled-tasks",
            })
          }
          className="flex cursor-pointer items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors hover:bg-secondary/40"
        >
          <span className="inline-flex min-w-0 items-center gap-2.5">
            <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-secondary text-muted-foreground">
              <CalendarClockIcon className="size-3.5" />
            </span>
            <span className="truncate text-xs font-medium text-foreground">
              {scheduleCount > 0 ? (
                <T>
                  <Var>{scheduleCount}</Var> scheduled tasks
                </T>
              ) : (
                <T>Scheduled tasks</T>
              )}
            </span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 text-2xs text-muted-foreground">
            <T>Manage</T>
            <ArrowRightIcon className="size-3" />
          </span>
        </button>

        <button
          type="button"
          onClick={() => openPanelTab("studio-threads")}
          className="flex cursor-pointer items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors hover:bg-secondary/40"
        >
          <span className="inline-flex min-w-0 items-center gap-2.5">
            <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-secondary text-muted-foreground">
              <ListTodoIcon className="size-3.5" />
            </span>
            <span className="truncate text-xs font-medium text-foreground">
              {childThreads.length > 0 ? (
                <T>
                  <Var>{childThreads.length}</Var> threads
                </T>
              ) : (
                <T>Threads</T>
              )}
            </span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 text-2xs text-muted-foreground">
            <T>In the Threads panel</T>
            <ArrowRightIcon className="size-3" />
          </span>
        </button>
      </div>

      {/* Pick up where you left off */}
      {recentThreads.length > 0 ? (
        <div className="flex flex-col divide-y divide-border/50 overflow-hidden rounded-xl border border-border/70 bg-card">
          <div className="px-4 py-2.5">
            <span className="text-xs font-medium text-muted-foreground">
              <T>Pick up where you left off</T>
            </span>
          </div>
          {recentThreads.map((thread) => {
            const needsYou = thread.hasPendingApprovals || thread.hasPendingUserInput;
            const running = threadRuntimeIsActive(thread.runtime);
            const resolved = thread.settledAt !== null;
            return (
              <button
                key={thread.id}
                type="button"
                aria-label={gt`Inspect ${{ title: thread.title }} side by side`}
                onClick={() => useRightPanelStore.getState().openThread(threadRef, thread.id)}
                className="flex cursor-pointer items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors hover:bg-secondary/40"
              >
                <span className="inline-flex min-w-0 items-center gap-2.5">
                  {needsYou ? (
                    <span className="size-2 shrink-0 rounded-full bg-warning" />
                  ) : running ? (
                    <span className="size-2 shrink-0 rounded-full bg-info" />
                  ) : resolved ? (
                    <CheckCircle2Icon className="size-3.5 shrink-0 text-success" />
                  ) : (
                    <ClockIcon className="size-3.5 shrink-0 text-muted-foreground/70" />
                  )}
                  <span className="truncate text-xs font-medium text-foreground">
                    {thread.title}
                  </span>
                  {needsYou ? (
                    <span className="shrink-0 rounded-full bg-warning/15 px-1.5 py-0.5 text-3xs font-medium text-warning">
                      <T>Needs you</T>
                    </span>
                  ) : null}
                </span>
                <span
                  className={cn(
                    "inline-flex shrink-0 items-center gap-2 text-2xs text-muted-foreground tabular-nums",
                  )}
                >
                  <RelativeTime timestamp={thread.updatedAt} />
                  <CornerDownLeftIcon className="size-3" />
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
