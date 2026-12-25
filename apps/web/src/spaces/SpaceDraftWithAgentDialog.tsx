import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { useNavigate } from "@tanstack/react-router";
import { useContext, useState } from "react";
import { draftPageTitle, spaceAskErrorMessage } from "@t2code/client-runtime/spaces";
import type { SpaceRootReorder } from "@t2code/client-runtime/spaces";
import { runAtomCommand, squashAtomCommandFailure } from "@t2code/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t2code/contracts/baseSchemas";
import type { ModelSelection } from "@t2code/contracts/modelSelection";
import {
  SPACE_AGENT_ASK_LIMITS,
  type SpaceAgentAskInput,
  type SpacePageSummary,
  type SpaceSummary,
} from "@t2code/contracts/spaces";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { randomUUID } from "~/lib/utils";
import { useEnvironment } from "~/state/environments";
import { useProjects } from "~/state/entities";
import { spacesEnvironment } from "~/state/spaces";
import { buildThreadRouteParams } from "~/threadRoutes";
import { useSpaceAskTargetMemory } from "./agent/askTargetStorage";
import { SpaceAgentModelPicker } from "./agent/SpaceAgentModelPicker";

/**
 * Creates an empty page named after the prompt, asks a new session to draft it, and opens the
 * page. A failed ask leaves the page in place with a toast that retries the same request.
 */
export function SpaceDraftWithAgentDialog({
  environmentId,
  space,
  owner,
  open,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly space: SpaceSummary;
  readonly owner: SpaceRootReorder;
  readonly open: (page: Pick<SpacePageSummary, "id" | "spaceId">) => unknown;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const resolveCopy = useMessages();
  const navigate = useNavigate();
  const registry = useContext(RegistryContext);
  const maxTitleBytes =
    useEnvironment(environmentId)?.serverConfig?.environment.capabilities.spaces?.limits
      .maxTitleBytes;
  const canAsk = useAtomValue(spacesEnvironment.askAgent.permissionAtom(environmentId));
  const projects = useProjects().filter(
    (project) =>
      project.environmentId === environmentId && !project.archivedAt && !project.isScratch,
  );
  const { remembered, remember } = useSpaceAskTargetMemory();
  const last = remembered[environmentId];
  const [picked, setPicked] = useState<ProjectId | null>(null);
  const project =
    projects.find(
      (candidate) => candidate.id === (picked ?? (last?.kind === "new" ? last.projectId : null)),
    ) ?? projects[0];
  const [model, setModel] = useState<ModelSelection | null>(null);
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = canAsk && project !== undefined && prompt.trim() !== "" && !busy;

  const ask = async (input: SpaceAgentAskInput) => {
    const result = await runAtomCommand(
      registry,
      spacesEnvironment.askAgent,
      { environmentId, input },
      { reportFailure: false },
    );
    return result._tag === "Success"
      ? { threadId: result.value.threadId }
      : { error: spaceAskErrorMessage(squashAtomCommandFailure(result), resolveCopy) };
  };
  const report = async (input: SpaceAgentAskInput): Promise<void> => {
    const outcome = await ask(input);
    if ("threadId" in outcome) {
      const { threadId } = outcome;
      toastManager.add({
        type: "success",
        title: gt`A session is drafting the page`,
        actionProps: {
          children: gt`Open session`,
          onClick: () =>
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams({ environmentId, threadId }),
            }),
        },
      });
      return;
    }
    toastManager.add({
      type: "error",
      title: gt`The page was created, but the agent couldn't start`,
      description: outcome.error,
      actionProps: { children: gt`Try again`, onClick: () => void report(input) },
    });
  };

  const draft = async () => {
    if (!ready || project === undefined) return;
    setBusy(true);
    setError(null);
    try {
      await owner.createRootPage(space, draftPageTitle(prompt, maxTitleBytes));
      const page = owner.getSnapshot().libraryResult?.page;
      if (page === undefined) {
        setError(gt`Couldn't create the page.`);
        setBusy(false);
        return;
      }
      if (last === undefined || last.kind === "new")
        remember(environmentId, { kind: "new", projectId: project.id });
      const input: SpaceAgentAskInput = {
        environmentId,
        requestId: randomUUID(),
        pageId: page.id,
        prompt: prompt.trim().slice(0, SPACE_AGENT_ASK_LIMITS.maxPromptChars),
        action: "draft",
        mode: "edit",
        target: { kind: "new", projectId: project.id },
        creationSource: "web",
        ...(model === null ? {} : { modelSelection: model }),
      };
      await report(input);
      onClose();
      await open(page);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : gt`Couldn't create the page.`);
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Draft with agent</T>
          </DialogTitle>
          <DialogDescription>
            <T>An agent writes the first draft of a new page.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            <Textarea
              autoFocus
              aria-label={gt`What is this page for?`}
              placeholder={gt`What is this page for?`}
              value={prompt}
              maxLength={SPACE_AGENT_ASK_LIMITS.maxPromptChars}
              disabled={busy}
              onChange={(event) => setPrompt(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) {
                  if (event.key === "Escape" || event.key === "Enter") event.stopPropagation();
                  return;
                }
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  void draft();
                }
              }}
            />
            <div className="flex flex-wrap items-center gap-2">
              {project === undefined ? (
                <p className="text-muted-foreground text-sm">
                  <T>Add a project to start a session.</T>
                </p>
              ) : (
                <Select
                  value={project.id}
                  onValueChange={(value) => {
                    const next = projects.find((candidate) => candidate.id === value);
                    if (next) {
                      setPicked(next.id);
                      setModel(null);
                    }
                  }}
                  items={projects.map((candidate) => ({
                    value: candidate.id,
                    label: candidate.title,
                  }))}
                >
                  <SelectTrigger size="sm" aria-label={gt`Project`} disabled={busy}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {projects.map((candidate) => (
                      <SelectItem key={candidate.id} value={candidate.id}>
                        {candidate.title}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              )}
              <SpaceAgentModelPicker
                environmentId={environmentId}
                projectId={project?.id ?? null}
                value={model}
                disabled={busy}
                onChange={setModel}
              />
            </div>
            {error === null ? null : (
              <p role="alert" className="text-destructive-foreground text-xs">
                {error}
              </p>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button disabled={!ready} onClick={() => void draft()}>
            <T>Draft</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
