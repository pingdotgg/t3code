import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useRouter } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { BotIcon, ChevronDownIcon, ChevronRightIcon, FolderArchiveIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import {
  collectBunnyModelOptions,
  EMPTY_PROVIDERS_ATOM,
  useBunnyCommands,
  useBunnySnapshot,
} from "./bunnyHooks";
import { BunnyLibraryDialog } from "./BunnyLibraryDialog";

export function BunnySidebarSection(props: {
  readonly environmentId: EnvironmentId | null;
  readonly projects: ReadonlyArray<{ readonly id: ProjectId; readonly title: string }>;
}) {
  const gt = useGT();
  const router = useRouter();
  const snapshot = useBunnySnapshot(props.environmentId);
  const providers =
    useAtomValue(
      props.environmentId === null
        ? EMPTY_PROVIDERS_ATOM
        : serverEnvironment.providersValueAtom(props.environmentId),
    ) ?? [];
  const commands = useBunnyCommands();

  const [spacesOpen, setSpacesOpen] = useState(true);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [setupOpen, setSetupOpen] = useState(false);
  const [selectedProjectId, setSelectedProjectId] = useState<ProjectId | "">("");
  const [chiefKey, setChiefKey] = useState("");
  const [workerKey, setWorkerKey] = useState("");
  const [busy, setBusy] = useState(false);

  if (props.environmentId === null) return null;
  const environmentId = props.environmentId;
  const modelOptions = collectBunnyModelOptions(providers);

  const openThread = (threadId: ThreadId) => {
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams({ environmentId, threadId }),
    });
  };

  const handleOpenSetup = () => {
    setSelectedProjectId(props.projects[0]?.id ?? "");
    setChiefKey(modelOptions[0]?.key ?? "");
    setWorkerKey(modelOptions[1]?.key ?? modelOptions[0]?.key ?? "");
    setSetupOpen(true);
  };

  const handleInitialize = async () => {
    const projectId = selectedProjectId || props.projects[0]?.id;
    if (!projectId) return;
    const chief = modelOptions.find((option) => option.key === chiefKey)?.selection ?? null;
    const worker = modelOptions.find((option) => option.key === workerKey)?.selection ?? chief;
    setBusy(true);
    const result = await commands.initialize({
      environmentId,
      input: {
        projectId,
        chiefModel: chief,
        workerModel: worker,
        enforceAsymmetricRouting: true,
        maxConcurrentWorkers: 20,
      },
    });
    setBusy(false);
    setSetupOpen(false);
    if (result._tag === "Success" && result.value.mainThreadId !== null) {
      openThread(result.value.mainThreadId);
    }
  };

  const runningCount =
    snapshot?.tasks.filter((task) => task.status === "running" || task.status === "queued")
      .length ?? 0;
  const urgentCount =
    snapshot?.inbox.filter((item) => item.status !== "resolved" && item.severity === "urgent_gate")
      .length ?? 0;
  const pendingClaimsCount =
    snapshot?.claims.filter((claim) => claim.status === "pending").length ?? 0;

  return (
    <div className="mt-1.5 space-y-1 px-2">
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={() => {
            if (snapshot?.initialized && snapshot.mainThreadId !== null) {
              openThread(snapshot.mainThreadId);
            } else {
              handleOpenSetup();
            }
          }}
          className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-md border border-border/70 bg-muted/35 px-2.5 py-1.5 text-left text-xs font-medium hover:bg-muted/70"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <BotIcon className="size-3.5 shrink-0 text-primary" />
            <span className="truncate">
              {snapshot?.initialized ? <T>Bunny Chief</T> : <T>Enable Bunny Chief</T>}
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-1 text-3xs">
            {runningCount > 0 ? (
              <span className="rounded bg-info/15 px-1 text-info-foreground">{runningCount}</span>
            ) : null}
            {urgentCount > 0 ? (
              <span className="rounded bg-warning-surface px-1 text-warning-foreground">
                {urgentCount}!
              </span>
            ) : null}
            {pendingClaimsCount > 0 ? (
              <span className="rounded bg-success/15 px-1 text-success-foreground">
                {pendingClaimsCount}✓
              </span>
            ) : null}
          </span>
        </button>

        {snapshot?.initialized ? (
          <Button
            size="icon-xs"
            variant="ghost"
            title={gt`Open Bunny /library deliverables`}
            aria-label={gt`Open Bunny library`}
            onClick={() => setLibraryOpen(true)}
          >
            <FolderArchiveIcon className="size-3.5" />
          </Button>
        ) : null}
      </div>

      {snapshot?.initialized && (snapshot.spaces.length > 0 || snapshot.tasks.length > 0) ? (
        <div className="space-y-0.5 pl-1">
          <button
            type="button"
            onClick={() => setSpacesOpen((open) => !open)}
            className="flex w-full items-center gap-1 px-1 py-0.5 text-3xs font-medium uppercase tracking-wide text-muted-foreground hover:text-foreground"
          >
            {spacesOpen ? (
              <ChevronDownIcon className="size-3" />
            ) : (
              <ChevronRightIcon className="size-3" />
            )}
            <T>
              /space Worklines (<Var>{snapshot.tasks.length}</Var>)
            </T>
          </button>

          {spacesOpen ? (
            <div className="space-y-0.5 pl-2">
              {snapshot.spaces
                .filter((space) => space.archivedAt === null)
                .map((space) => {
                  const spaceTasks = snapshot.tasks.filter((task) => task.spaceId === space.id);
                  return (
                    <div key={space.id} className="space-y-0.5">
                      <div className="truncate px-1 py-0.5 text-2xs font-medium text-foreground/80">
                        {space.name} ({spaceTasks.length})
                      </div>
                      {spaceTasks.slice(0, 6).map((task) => (
                        <button
                          key={task.id}
                          type="button"
                          onClick={() => openThread(task.workerThreadId)}
                          className="flex w-full items-center justify-between gap-1 rounded px-1.5 py-0.5 text-left text-2xs text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                        >
                          <span className="truncate">{task.title}</span>
                          <span className="shrink-0 text-3xs uppercase">{task.status}</span>
                        </button>
                      ))}
                    </div>
                  );
                })}
              {snapshot.tasks
                .filter((task) => task.spaceId === null)
                .slice(0, 8)
                .map((task) => (
                  <button
                    key={task.id}
                    type="button"
                    onClick={() => openThread(task.workerThreadId)}
                    className="flex w-full items-center justify-between gap-1 rounded px-1.5 py-0.5 text-left text-2xs text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                  >
                    <span className="truncate">{task.title}</span>
                    <span className="shrink-0 text-3xs uppercase">{task.status}</span>
                  </button>
                ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {setupOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
          role="dialog"
          aria-modal="true"
          aria-label={gt`Initialize Bunny Chief`}
        >
          <div className="w-full max-w-md space-y-3 rounded-xl border border-border bg-background p-4 shadow-2xl">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-semibold">
                <BotIcon className="size-4 text-primary" />
                <T>Initialize Bunny Chief</T>
              </div>
              <Button variant="ghost" size="icon-xs" onClick={() => setSetupOpen(false)}>
                <XIcon className="size-4" />
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              <T>
                Launch a persistent coordinator conversation with execution tools stripped and
                Depth-1 worker routing across Claude Code, Codex, Antigravity, or Trae.
              </T>
            </p>
            <div className="space-y-2 text-xs">
              <label className="block space-y-1">
                <span className="text-muted-foreground">
                  <T>Default Project</T>
                </span>
                <select
                  className="w-full rounded-md border border-border bg-background px-2 py-1.5"
                  value={selectedProjectId}
                  onChange={(event) => setSelectedProjectId(event.target.value as ProjectId)}
                >
                  {props.projects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.title}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block space-y-1">
                <span className="text-muted-foreground">
                  <T>Chief Model (Flagship ~10%)</T>
                </span>
                <select
                  className="w-full rounded-md border border-border bg-background px-2 py-1.5"
                  value={chiefKey}
                  onChange={(event) => setChiefKey(event.target.value)}
                >
                  {modelOptions.map((option) => (
                    <option key={option.key} value={option.key}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block space-y-1">
                <span className="text-muted-foreground">
                  <T>Worker Model (Fast ~90%)</T>
                </span>
                <select
                  className="w-full rounded-md border border-border bg-background px-2 py-1.5"
                  value={workerKey}
                  onChange={(event) => setWorkerKey(event.target.value)}
                >
                  {modelOptions.map((option) => (
                    <option key={option.key} value={option.key}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <Button variant="ghost" size="xs" onClick={() => setSetupOpen(false)}>
                <T>Cancel</T>
              </Button>
              <Button
                size="xs"
                disabled={busy || props.projects.length === 0 || modelOptions.length === 0}
                onClick={() => void handleInitialize()}
              >
                <T>Launch Bunny Chief</T>
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      {snapshot ? (
        <BunnyLibraryDialog
          open={libraryOpen}
          snapshot={snapshot}
          onClose={() => setLibraryOpen(false)}
          onOpenThread={openThread}
        />
      ) : null}
    </div>
  );
}
