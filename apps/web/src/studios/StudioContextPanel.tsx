import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { plainErrorSentence } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  isStudioProject,
  type EnvironmentId,
  type ProjectId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import {
  CalendarClockIcon,
  CheckIcon,
  FileTextIcon,
  FolderIcon,
  FolderOpenIcon,
  GitBranchIcon,
  SaveIcon,
} from "lucide-react";
import { useState } from "react";

import { scheduleLabel } from "~/components/settings/scheduledTasksSettings.logic";
import { Button } from "~/components/ui/button";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Textarea } from "~/components/ui/textarea";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useProject, useProjects } from "~/state/entities";
import { projectEnvironment } from "~/state/projects";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";

const STUDIO_INSTRUCTIONS_PATH = "INSTRUCTIONS.md";
const STUDIO_FILES_DIR = "files";

export function StudioContextPanel({
  threadRef,
  environmentId,
  projectId,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
}) {
  const gt = useGT();
  const router = useRouter();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const studio = useProject(projectId ? scopeProjectRef(environmentId, projectId) : null);
  const allProjects = useProjects();

  const instructionsResult = useAtomValue(
    studio
      ? projectEnvironment.readFile({
          environmentId,
          input: { cwd: studio.workspaceRoot, relativePath: STUDIO_INSTRUCTIONS_PATH },
        })
      : projectEnvironment.readFile({
          environmentId,
          input: { cwd: ".", relativePath: STUDIO_INSTRUCTIONS_PATH },
        }),
  );

  const filesResult = useAtomValue(
    studio
      ? projectEnvironment.listEntries({
          environmentId,
          input: { cwd: studio.workspaceRoot, directoryPath: STUDIO_FILES_DIR },
        })
      : projectEnvironment.listEntries({
          environmentId,
          input: { cwd: ".", directoryPath: STUDIO_FILES_DIR },
        }),
  );

  const scheduledTasksResult = useAtomValue(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );

  const writeFile = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });
  const updateProject = useAtomCommand(projectEnvironment.update);

  const loadedInstructions = AsyncResult.match(instructionsResult, {
    onInitial: () => "",
    onFailure: () => "",
    onSuccess: ({ value }) =>
      value.exists && typeof value.contents === "string" ? value.contents : "",
  });

  const [draftInstructions, setDraftInstructions] = useState<string | null>(null);
  const [savingInstructions, setSavingInstructions] = useState(false);

  const instructionsValue = draftInstructions ?? loadedInstructions;
  const instructionsDirty =
    draftInstructions !== null && draftInstructions.trim() !== loadedInstructions.trim();

  const saveInstructions = async () => {
    if (!studio || savingInstructions) return;
    setSavingInstructions(true);
    const result = await writeFile({
      environmentId,
      input: {
        cwd: studio.workspaceRoot,
        relativePath: STUDIO_INSTRUCTIONS_PATH,
        contents:
          instructionsValue.endsWith("\n") || instructionsValue.length === 0
            ? instructionsValue
            : `${instructionsValue}\n`,
      },
    });
    setSavingInstructions(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not save instructions`,
            description: plainErrorSentence(squashAtomCommandFailure(result)),
          }),
        );
      }
      return;
    }
    setDraftInstructions(null);
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: gt`Studio instructions saved`,
      }),
    );
  };

  const codingProjects = allProjects.filter(
    (project) =>
      project.environmentId === environmentId &&
      project.archivedAt == null &&
      !project.isScratch &&
      !isStudioProject(project),
  );
  const linkedIds = studio?.linkedProjectIds ?? [];

  const toggleLinkedProject = (targetId: ProjectId) => {
    if (!studio) return;
    const next = linkedIds.includes(targetId)
      ? linkedIds.filter((id) => id !== targetId)
      : [...linkedIds, targetId];
    void updateProject({
      environmentId,
      input: {
        projectId: studio.id,
        linkedProjectIds: next,
      },
    });
  };

  const studioFiles = AsyncResult.match(filesResult, {
    onInitial: () => [],
    onFailure: () => [],
    onSuccess: ({ value }) => value.entries.filter((entry) => entry.kind === "file"),
  });

  const studioSchedules = AsyncResult.match(scheduledTasksResult, {
    onInitial: () => [],
    onFailure: () => [],
    onSuccess: ({ value }) =>
      value.tasks.filter((task) => projectId !== null && task.projectId === projectId),
  });

  if (!studio) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-xs text-muted-foreground">
        <T>Studio context unavailable.</T>
      </div>
    );
  }

  return (
    <div data-testid="studio-context-panel" className="flex h-full min-h-0 flex-col bg-background">
      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-3 p-3">
          {/* Instructions */}
          <section className="flex flex-col gap-2 rounded-lg border border-border/70 bg-card p-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-foreground">
                <T>Instructions</T>
              </h3>
              <span className="text-2xs text-muted-foreground">
                <T>Shared with all threads</T>
              </span>
            </div>
            <Textarea
              size="sm"
              rows={4}
              placeholder={gt`Add context, rules, or goals for this Studio…`}
              value={instructionsValue}
              onChange={(event) => setDraftInstructions(event.target.value)}
            />
            {instructionsDirty ? (
              <div className="flex items-center justify-end gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => setDraftInstructions(null)}
                >
                  <T>Discard</T>
                </Button>
                <Button
                  type="button"
                  size="xs"
                  disabled={savingInstructions}
                  onClick={() => void saveInstructions()}
                >
                  <SaveIcon className="size-3" />
                  {savingInstructions ? <T>Saving…</T> : <T>Save</T>}
                </Button>
              </div>
            ) : null}
          </section>

          {/* Linked coding projects & local folders */}
          <section className="flex flex-col gap-2 rounded-lg border border-border/70 bg-card p-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-foreground">
                <T>Linked projects &amp; folders</T>
              </h3>
              <span className="text-2xs text-muted-foreground tabular-nums">
                {linkedIds.length + (studio.trackedFolders?.length ?? 0)}
              </span>
            </div>
            {codingProjects.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {codingProjects.map((project) => {
                  const linked = linkedIds.includes(project.id);
                  return (
                    <button
                      key={project.id}
                      type="button"
                      aria-pressed={linked}
                      onClick={() => toggleLinkedProject(project.id)}
                      className={cn(
                        "inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-2xs transition-colors",
                        linked
                          ? "border-primary/70 bg-primary/10 font-medium text-foreground"
                          : "border-border/70 bg-background text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {linked ? (
                        <CheckIcon className="size-3 shrink-0 text-primary" />
                      ) : (
                        <GitBranchIcon className="size-3 shrink-0 opacity-60" />
                      )}
                      <span className="max-w-40 truncate">{project.title}</span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <p className="text-2xs text-muted-foreground">
                <T>No coding projects added yet.</T>
              </p>
            )}
            {(studio.trackedFolders?.length ?? 0) > 0 ? (
              <div className="mt-1 flex flex-col gap-1 border-t border-border/50 pt-2">
                {studio.trackedFolders?.map((folder) => (
                  <div
                    key={folder.path}
                    className="flex items-center gap-2 text-2xs text-muted-foreground"
                  >
                    <FolderIcon className="size-3.5 shrink-0" />
                    <span className="truncate font-mono">{folder.name}</span>
                  </div>
                ))}
              </div>
            ) : null}
          </section>

          {/* Files */}
          <section className="flex flex-col gap-2 rounded-lg border border-border/70 bg-card p-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-foreground">
                <T>Files</T>
              </h3>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => useRightPanelStore.getState().open(threadRef, "files")}
              >
                <FolderOpenIcon className="size-3" />
                <T>Browse folder</T>
              </Button>
            </div>
            {studioFiles.length > 0 ? (
              <div className="flex flex-col gap-1">
                {studioFiles.map((entry) => (
                  <button
                    key={entry.path}
                    type="button"
                    onClick={() => useRightPanelStore.getState().openFile(threadRef, entry.path)}
                    className="flex cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-xs text-foreground transition-colors hover:bg-secondary"
                  >
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate">{entry.path.replace(/^files\//, "")}</span>
                    </span>
                  </button>
                ))}
              </div>
            ) : (
              <p className="text-2xs text-muted-foreground">
                <T>
                  Files saved in this Studio&apos;s folder appear here. Open the folder browser to
                  inspect or create notes.
                </T>
              </p>
            )}
          </section>

          {/* Scheduled tasks */}
          <section className="flex flex-col gap-2 rounded-lg border border-border/70 bg-card p-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-foreground">
                <T>Scheduled tasks</T>
              </h3>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() =>
                  void router.navigate({
                    to: "/settings/scheduled-tasks",
                  })
                }
              >
                <CalendarClockIcon className="size-3" />
                <T>Manage</T>
              </Button>
            </div>
            {studioSchedules.length > 0 ? (
              <div className="flex flex-col gap-1.5">
                {studioSchedules.map((task) => (
                  <div key={task.id} className="flex items-center justify-between gap-2 text-xs">
                    <span className="min-w-0 truncate text-foreground">{task.title}</span>
                    <span className="shrink-0 rounded-md bg-secondary px-1.5 py-0.5 text-3xs text-muted-foreground">
                      {scheduleLabel(task.schedule, timestampFormat)}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-2xs text-muted-foreground">
                <T>No recurring tasks for this Studio yet.</T>
              </p>
            )}
          </section>
        </div>
      </ScrollArea>
    </div>
  );
}
