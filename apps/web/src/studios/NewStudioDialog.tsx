import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { plainErrorSentence } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  DEFAULT_SERVER_SETTINGS,
  isStudioProject,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { CheckIcon, LayersIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { Textarea } from "~/components/ui/textarea";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { resolveProjectDefaultProviderModelSelection } from "~/providerInstances";
import { useRightPanelStore } from "~/rightPanelStore";
import { useProjects, useServerConfigs } from "~/state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironmentProviders,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { cn } from "~/lib/utils";

function NewStudioForm({ onCreated }: { readonly onCreated: () => void }) {
  const gt = useGT();
  const router = useRouter();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const targetEnvironmentId: EnvironmentId | null =
    primaryEnvironmentId ?? connectedEnvironmentIds[0] ?? null;

  const projects = useProjects();
  const providersByEnvironment = useEnvironmentProviders();
  const serverConfigs = useServerConfigs();
  const createStudio = useAtomCommand(projectEnvironment.createStudio, { reportFailure: false });

  const [name, setName] = useState("");
  const [instructions, setInstructions] = useState("");
  const [linkedProjectIds, setLinkedProjectIds] = useState<ReadonlyArray<ProjectId>>([]);
  const [creating, setCreating] = useState(false);

  const linkableProjects = projects.filter(
    (project) =>
      project.environmentId === targetEnvironmentId &&
      project.archivedAt == null &&
      !project.isScratch &&
      !isStudioProject(project),
  );

  const providers = targetEnvironmentId
    ? (providersByEnvironment.get(targetEnvironmentId) ?? [])
    : [];
  const serverSettings =
    (targetEnvironmentId ? serverConfigs.get(targetEnvironmentId)?.settings : undefined) ??
    DEFAULT_SERVER_SETTINGS;
  const defaultModelSelection = resolveProjectDefaultProviderModelSelection(
    providers,
    serverSettings,
    null,
  );

  const toggleProject = (projectId: ProjectId) => {
    setLinkedProjectIds((current) =>
      current.includes(projectId)
        ? current.filter((id) => id !== projectId)
        : [...current, projectId],
    );
  };

  const trimmedName = name.trim();
  const canSubmit =
    !creating &&
    trimmedName.length > 0 &&
    targetEnvironmentId !== null &&
    defaultModelSelection !== null;

  const handleSubmit = async () => {
    if (!canSubmit || targetEnvironmentId === null || defaultModelSelection === null) return;
    setCreating(true);
    const trimmedInstructions = instructions.trim();
    const result = await createStudio({
      environmentId: targetEnvironmentId,
      input: {
        name: trimmedName,
        modelSelection: defaultModelSelection,
        ...(trimmedInstructions.length > 0 ? { instructions: trimmedInstructions } : {}),
        ...(linkedProjectIds.length > 0 ? { linkedProjectIds } : {}),
      },
    });
    setCreating(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not create Studio`,
            description: plainErrorSentence(squashAtomCommandFailure(result)),
          }),
        );
      }
      return;
    }

    const mainRef = scopeThreadRef(targetEnvironmentId, result.value.mainThreadId);
    useRightPanelStore.getState().openStudioWorkspace(mainRef, "studio-threads");
    onCreated();
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(mainRef),
    });
  };

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        void handleSubmit();
      }}
    >
      <DialogHeader>
        <DialogTitle>
          <span className="inline-flex items-center gap-2">
            <LayersIcon className="size-4 text-muted-foreground" />
            <T>New Studio</T>
          </span>
        </DialogTitle>
        <DialogDescription>
          <T>
            One main chat coordinates work, splits bigger tasks into parallel threads, and keeps
            files, instructions, and schedules in one place.
          </T>
        </DialogDescription>
      </DialogHeader>

      <DialogPanel>
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="new-studio-name">
              <T>Name</T>
            </Label>
            <Input
              id="new-studio-name"
              autoFocus
              maxLength={200}
              placeholder={gt`e.g. Frankie v2 Launch, Spring Offsite, Content`}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="new-studio-instructions">
              <T>Instructions (optional)</T>
            </Label>
            <Textarea
              id="new-studio-instructions"
              rows={3}
              placeholder={gt`Context, rules, or goals shared by the main chat and every thread it spins up.`}
              value={instructions}
              onChange={(event) => setInstructions(event.target.value)}
            />
          </div>

          {linkableProjects.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <Label>
                <T>Link coding projects (optional)</T>
              </Label>
              <div className="flex flex-wrap gap-1.5">
                {linkableProjects.map((project) => {
                  const selected = linkedProjectIds.includes(project.id);
                  return (
                    <button
                      key={project.id}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => toggleProject(project.id)}
                      className={cn(
                        "inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition-colors",
                        selected
                          ? "border-primary bg-primary/10 font-medium text-foreground"
                          : "border-border bg-background text-muted-foreground hover:border-border/80 hover:text-foreground",
                      )}
                    >
                      {selected ? <CheckIcon className="size-3 shrink-0 text-primary" /> : null}
                      <span className="max-w-44 truncate">{project.title}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          {defaultModelSelection === null && targetEnvironmentId !== null ? (
            <p className="text-xs text-warning">
              <T>Enable a provider in Settings before creating a Studio.</T>
            </p>
          ) : null}
        </div>
      </DialogPanel>

      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" />}>
          <T>Cancel</T>
        </DialogClose>
        <Button type="submit" disabled={!canSubmit}>
          {creating ? <T>Creating…</T> : <T>Create Studio</T>}
        </Button>
      </DialogFooter>
    </form>
  );
}

export function NewStudioDialog({
  open,
  onOpenChange,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-md">
        {open ? <NewStudioForm onCreated={() => onOpenChange(false)} /> : null}
      </DialogPopup>
    </Dialog>
  );
}
