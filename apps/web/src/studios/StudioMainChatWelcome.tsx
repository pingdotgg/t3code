import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";
import {
  ArrowRightIcon,
  BrainIcon,
  CalendarClockIcon,
  CheckCircle2Icon,
  CornerDownLeftIcon,
  FileTextIcon,
  FolderIcon,
  GitBranchIcon,
  LayersIcon,
  ListTodoIcon,
  ScrollTextIcon,
  SettingsIcon,
} from "lucide-react";

import { ProjectFavicon } from "~/components/ProjectFavicon";
import { useRightPanelStore } from "~/rightPanelStore";
import { useProject, useVisibleThreadShells } from "~/state/entities";
import { projectEnvironment } from "~/state/projects";
import { serverEnvironment } from "~/state/server";
import { isStudioChildThread } from "./studioThreads";

const STUDIO_INSTRUCTIONS_PATH = "INSTRUCTIONS.md";
const STUDIO_FILES_DIR = "files";
const STUDIO_MEMORY_DIR = "memory";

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

  const memoryResult = useAtomValue(
    projectEnvironment.listEntries({
      environmentId,
      input: {
        cwd: studio?.workspaceRoot ?? ".",
        directoryPath: STUDIO_MEMORY_DIR,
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

  const memoryCount = AsyncResult.match(memoryResult, {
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
    .filter((thread) =>
      isStudioChildThread(thread, {
        environmentId,
        projectId,
        mainThreadId: threadRef.threadId,
      }),
    )
    .toSorted((left, right) => {
      const leftRank =
        left.hasPendingApprovals || left.hasPendingUserInput
          ? 2
          : threadRuntimeIsActive(left.runtime)
            ? 1
            : 0;
      const rightRank =
        right.hasPendingApprovals || right.hasPendingUserInput
          ? 2
          : threadRuntimeIsActive(right.runtime)
            ? 1
            : 0;
      if (leftRank !== rightRank) return rightRank - leftRank;
      return right.updatedAt.localeCompare(left.updatedAt);
    });

  const recentThreads = childThreads.slice(0, 3);
  const linkedCount =
    (studio?.linkedProjectIds?.length ?? 0) + (studio?.trackedFolders?.length ?? 0);

  const openPanelTab = (tab: "studio-threads" | "studio-context") => {
    useRightPanelStore.getState().openStudioWorkspace(threadRef, tab);
  };

  if (!studio) return null;

  return (
    <div
      data-testid="studio-main-chat-welcome"
      className="mx-auto flex w-full max-w-xl flex-col gap-6 px-6 py-12"
    >
      {/* Editorial greeting */}
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2.5">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-muted/70">
            {studio.projectIcon || studio.faviconPath ? (
              <ProjectFavicon project={studio} className="size-4" />
            ) : (
              <LayersIcon className="size-4 text-muted-foreground" />
            )}
          </span>
          <h1 className="truncate text-2xl font-semibold tracking-tight text-foreground">
            {studio.title}
          </h1>
        </div>
        <p className="text-sm leading-relaxed text-muted-foreground">
          <T>Here&apos;s where everything in this Studio lives.</T>
        </p>
      </div>

      {/* Soft elevated Your context card (divider-free, tinted icons) */}
      <div className="flex flex-col gap-1 rounded-2xl border border-border/60 bg-card/85 p-3 shadow-xs">
        <div className="px-2.5 pt-1 pb-1.5">
          <span className="text-xs font-medium text-muted-foreground">
            <T>Your context</T>
          </span>
        </div>

        <button
          type="button"
          onClick={() => openPanelTab("studio-context")}
          className="flex cursor-pointer items-center justify-between gap-3 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-muted/50"
        >
          <span className="inline-flex min-w-0 items-center gap-3">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-success/12 text-success">
              <FolderIcon className="size-3.5" />
            </span>
            <span className="truncate text-sm font-medium text-foreground">
              {linkedCount > 0 ? (
                <T>
                  <Var>{linkedCount}</Var> linked projects &amp; folders
                </T>
              ) : (
                <T>Linked projects &amp; folders</T>
              )}
            </span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
            <T>In the Context tab</T>
            <ArrowRightIcon className="size-3.5" />
          </span>
        </button>

        <button
          type="button"
          onClick={() => openPanelTab("studio-context")}
          className="flex cursor-pointer items-center justify-between gap-3 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-muted/50"
        >
          <span className="inline-flex min-w-0 items-center gap-3">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-warning/12 text-warning">
              <ScrollTextIcon className="size-3.5" />
            </span>
            <span className="truncate text-sm font-medium text-foreground">
              {hasInstructions ? <T>Instructions</T> : <T>Add instructions</T>}
            </span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
            <T>In the Context tab</T>
            <ArrowRightIcon className="size-3.5" />
          </span>
        </button>

        <button
          type="button"
          onClick={() => openPanelTab("studio-context")}
          className="flex cursor-pointer items-center justify-between gap-3 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-muted/50"
        >
          <span className="inline-flex min-w-0 items-center gap-3">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-guest/12 text-guest">
              <BrainIcon className="size-3.5" />
            </span>
            <span className="truncate text-sm font-medium text-foreground">
              {memoryCount > 0 ? (
                <T>
                  <Var>{memoryCount}</Var> memory files
                </T>
              ) : (
                <T>Memory</T>
              )}
            </span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
            <T>In the Context tab</T>
            <ArrowRightIcon className="size-3.5" />
          </span>
        </button>

        <button
          type="button"
          onClick={() => openPanelTab("studio-context")}
          className="flex cursor-pointer items-center justify-between gap-3 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-muted/50"
        >
          <span className="inline-flex min-w-0 items-center gap-3">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-error/12 text-error">
              <FileTextIcon className="size-3.5" />
            </span>
            <span className="truncate text-sm font-medium text-foreground">
              {fileCount > 0 ? (
                <T>
                  <Var>{fileCount}</Var> files &amp; notes
                </T>
              ) : (
                <T>Files &amp; notes</T>
              )}
            </span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
            <T>In the Context tab</T>
            <ArrowRightIcon className="size-3.5" />
          </span>
        </button>

        <button
          type="button"
          onClick={() => openPanelTab("studio-threads")}
          className="flex cursor-pointer items-center justify-between gap-3 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-muted/50"
        >
          <span className="inline-flex min-w-0 items-center gap-3">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-info/12 text-info">
              <ListTodoIcon className="size-3.5" />
            </span>
            <span className="truncate text-sm font-medium text-foreground">
              {childThreads.length > 0 ? (
                <T>
                  <Var>{childThreads.length}</Var> Studio threads
                </T>
              ) : (
                <T>Threads</T>
              )}
            </span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
            <T>In the Threads panel</T>
            <ArrowRightIcon className="size-3.5" />
          </span>
        </button>

        {scheduleCount > 0 ? (
          <button
            type="button"
            onClick={() =>
              void router.navigate({
                to: "/settings/scheduled-tasks",
              })
            }
            className="flex cursor-pointer items-center justify-between gap-3 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-muted/50"
          >
            <span className="inline-flex min-w-0 items-center gap-3">
              <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-guest/12 text-guest">
                <CalendarClockIcon className="size-3.5" />
              </span>
              <span className="truncate text-sm font-medium text-foreground">
                <T>
                  <Var>{scheduleCount}</Var> scheduled tasks
                </T>
              </span>
            </span>
            <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
              <T>In settings</T>
              <SettingsIcon className="size-3.5" />
            </span>
          </button>
        ) : null}
      </div>

      {/* Calm guiding copy */}
      <p className="text-sm leading-relaxed text-foreground/85">
        {recentThreads.length > 0 ? (
          <T>
            I&apos;ll keep track of the work here, move it along, and flag anything important. Pick
            up a thread below, or just ask and I&apos;ll start one for you.
          </T>
        ) : (
          <T>
            I&apos;ll keep track of the work here, split bigger tasks into parallel threads, and
            flag anything that needs you. Just ask below to get started.
          </T>
        )}
      </p>

      {/* Pick up where you left off */}
      {recentThreads.length > 0 ? (
        <div className="flex flex-col gap-1 rounded-2xl border border-border/60 bg-card/85 p-3 shadow-xs">
          <div className="px-2.5 pt-1 pb-1.5">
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
                className="flex cursor-pointer items-center justify-between gap-3 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-muted/50"
              >
                <span className="inline-flex min-w-0 items-center gap-2.5">
                  {needsYou ? (
                    <span className="size-2 shrink-0 rounded-full bg-warning" />
                  ) : running ? (
                    <span className="size-2 shrink-0 rounded-full bg-info" />
                  ) : resolved ? (
                    <CheckCircle2Icon className="size-4 shrink-0 text-success" />
                  ) : (
                    <GitBranchIcon className="size-4 shrink-0 text-muted-foreground" />
                  )}
                  <span className="truncate text-sm font-medium text-foreground">
                    {thread.title}
                  </span>
                  {needsYou ? (
                    <span className="shrink-0 rounded-full bg-warning/15 px-2 py-0.5 text-3xs font-medium text-warning">
                      <T>Needs you</T>
                    </span>
                  ) : null}
                </span>
                <CornerDownLeftIcon className="size-3.5 shrink-0 text-muted-foreground" />
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
