import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { scheduledTaskWorktreeBaseRef } from "@t3tools/client-runtime/scheduled-task-worktree";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { PlayIcon } from "lucide-react";
import { useState } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { usePaginatedBranches } from "../../state/queries";
import { sortScopedProjectsForSidebar } from "../Sidebar.logic";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { WorktreeBaseBranchPicker } from "../WorktreeBaseBranchPicker";
import { kanbanImagesToComposerAttachments } from "./kanbanImages";
import { KANBAN_CARD_KIND_PROMPTS } from "./kanbanCardTemplates";
import { kanbanProjectKey, type KanbanManualCard, useKanbanStore } from "./kanbanStore";

/**
 * Opens a draft for the card in a new worktree of `project`, with the card's text and images, and
 * links the card to it. The Start thread dialog and the board's AI both start threads this way.
 */
export function startKanbanCardThread(
  handleNewThread: ReturnType<typeof useNewThreadHandler>,
  input: {
    readonly card: KanbanManualCard;
    readonly project: { readonly environmentId: EnvironmentId; readonly id: ProjectId };
    /** Null lets the draft use its usual worktree base. */
    readonly baseBranch: string | null;
    readonly startFromOrigin: boolean;
  },
): Promise<boolean> {
  const { card, project } = input;
  const prompt = [
    card.kind === null ? "" : KANBAN_CARD_KIND_PROMPTS[card.kind],
    card.title,
    card.notes.trim(),
  ]
    .filter(Boolean)
    .join("\n\n");
  return handleNewThread(scopeProjectRef(project.environmentId, project.id), {
    prompt,
    envMode: "worktree",
    ...(input.baseBranch === null ? {} : { branch: input.baseBranch }),
    worktreePath: null,
    startFromOrigin: input.startFromOrigin,
  }).then((opened) => {
    if (opened === null) return false;
    if (card.images.length > 0) {
      useComposerDraftStore
        .getState()
        .addImages(opened.draftId, kanbanImagesToComposerAttachments(card.images));
    }
    useKanbanStore
      .getState()
      .linkThread(card.id, scopedThreadKey(scopeThreadRef(project.environmentId, opened.threadId)));
    return true;
  });
}

/** Opens the dialog that starts the card's thread in a new worktree. */
export function StartThreadButton(props: {
  readonly card: KanbanManualCard;
  readonly size?: "xs" | "default";
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        size={props.size ?? "xs"}
        variant={props.size === "default" ? "outline" : "ghost"}
        onClick={() => setOpen(true)}
      >
        <PlayIcon />
        <T>Start thread</T>
      </Button>
      {open ? <StartThreadDialog card={props.card} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function StartThreadDialog(props: {
  readonly card: KanbanManualCard;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const projects = useProjects();
  const threads = useVisibleThreadShells();
  const handleNewThread = useNewThreadHandler();
  const baseBranchByProject = useKanbanStore((state) => state.baseBranchByProject);
  const setProjectBaseBranch = useKanbanStore((state) => state.setProjectBaseBranch);
  const candidates = sortScopedProjectsForSidebar(
    projects.filter((project) => project.archivedAt == null && !project.isScratch),
    threads,
    "updated_at",
  );
  const [projectKey, setProjectKey] = useState<string | null>(null);
  const selected =
    candidates.find((project) => kanbanProjectKey(project) === projectKey) ?? candidates[0] ?? null;
  const selectedKey = selected === null ? null : kanbanProjectKey(selected);
  // A pick belongs to the project it was made in; switching projects starts from its default.
  const [picked, setPicked] = useState<{
    readonly project: string;
    readonly branch: string;
  } | null>(null);
  const [startFromOrigin, setStartFromOrigin] = useState(false);
  const [makeDefault, setMakeDefault] = useState(false);
  const projectDefault = selectedKey === null ? undefined : baseBranchByProject[selectedKey];
  const repositoryRefs = usePaginatedBranches({
    environmentId: selected?.environmentId ?? null,
    cwd: selected !== null && projectDefault === undefined ? selected.workspaceRoot : null,
    query: "",
  });
  const repositoryDefaultLoading =
    projectDefault === undefined &&
    selected !== null &&
    repositoryRefs.data === null &&
    repositoryRefs.error === null;
  const baseBranch =
    picked !== null && picked.project === selectedKey
      ? picked.branch
      : (projectDefault ??
        (repositoryDefaultLoading ? "" : scheduledTaskWorktreeBaseRef("", repositoryRefs.refs)));

  const start = () => {
    if (selected === null || baseBranch.length === 0) return;
    if (makeDefault && selectedKey !== null) setProjectBaseBranch(selectedKey, baseBranch);
    props.onClose();
    void startKanbanCardThread(handleNewThread, {
      card: props.card,
      project: selected,
      baseBranch,
      startFromOrigin,
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Start thread</T>
          </DialogTitle>
          <DialogDescription>
            <T>The thread works in a new worktree, so this card's changes stay apart.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {selected === null ? (
            <p className="text-sm text-muted-foreground">
              <T>Add a project first.</T>
            </p>
          ) : (
            <>
              {candidates.length > 1 ? (
                <label className="flex flex-col gap-1 text-sm">
                  <span className="font-medium">
                    <T>Project</T>
                  </span>
                  <select
                    value={kanbanProjectKey(selected)}
                    onChange={(event) => {
                      setProjectKey(event.target.value);
                      setMakeDefault(false);
                    }}
                    className="h-8 rounded-md border bg-background px-2 text-sm"
                  >
                    {candidates.map((project) => (
                      <option key={kanbanProjectKey(project)} value={kanbanProjectKey(project)}>
                        {project.title}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              <div className="flex flex-col gap-1 text-sm">
                <span className="font-medium">
                  <T>Base branch</T>
                </span>
                <WorktreeBaseBranchPicker
                  key={selectedKey}
                  environmentId={selected.environmentId}
                  cwd={selected.workspaceRoot}
                  value={baseBranch}
                  onValueChange={(branch) =>
                    setPicked(selectedKey === null ? null : { project: selectedKey, branch })
                  }
                  startFromOrigin={startFromOrigin}
                  onStartFromOriginChange={setStartFromOrigin}
                />
              </div>
              {baseBranch.length > 0 && baseBranch !== projectDefault ? (
                <label className="flex cursor-pointer items-center gap-2 text-sm">
                  <Checkbox
                    checked={makeDefault}
                    onCheckedChange={(checked) => setMakeDefault(checked === true)}
                  />
                  <T>Use as default for this project</T>
                </label>
              ) : null}
            </>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" onClick={props.onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            disabled={selected === null || baseBranch.length === 0}
            aria-label={gt`Start the thread in a new worktree`}
            onClick={start}
          >
            <PlayIcon />
            <T>Start thread</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
