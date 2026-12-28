import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  isMoveThreadTarget,
  pickableProjectGroups,
} from "@t3tools/client-runtime/state/project-grouping";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, useMessages } from "gt-react";
import { FolderIcon } from "lucide-react";
import { useState } from "react";

import { useOrderWhileOpen } from "../../hooks/useOrderWhileOpen";
import { reportProjectFailure, useProjectPin } from "../../hooks/useProjectGroupUpdate";
import { readProject, readThreadShell, useProject } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import type { ThreadWorkspaceDialogRequest } from "../../state/threadWorkspace";
import { useAtomCommand } from "../../state/use-atom-command";
import { type CommandPaletteActionItem, filterCommandPaletteGroups } from "../CommandPalette.logic";
import { CommandPaletteContent } from "../CommandPaletteContent";
import { useEnvironmentLookups, useSortedProjectGroups } from "../CommandPaletteLookups";
import { buildNewThreadInProjectItems } from "../CommandPaletteProjectItems";
import { CommandPaletteResults } from "../CommandPaletteResults";
import { isProjectPinShortcut } from "../ProjectPinButton";
import { CommandDialog, CommandDialogPopup } from "../ui/command";
import { toastManager } from "../ui/toast";

/** The command palette's project list, for moving threads. */
export function ThreadProjectPicker(props: {
  readonly request: ThreadWorkspaceDialogRequest;
  readonly onClose: () => void;
}) {
  const { thread, projectId: droppedOn } = props.request;
  const targets = [thread, ...(props.request.additionalThreads ?? [])];
  const bulk = targets.length > 1;
  const gt = useGT();
  const m = useMessages();
  const shell = useAtomValue(environmentThreadShells.threadWorkspaceAtom(thread));
  const currentRef = shell ? scopeProjectRef(thread.environmentId, shell.projectId) : null;
  const current = useProject(currentRef);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const { environmentLabelById, projectEnvironmentLocationById } = useEnvironmentLookups();
  const { canPinProjectGroup, toggleProjectGroupPin } = useProjectPin();
  const move = useAtomCommand(projectEnvironment.moveThreadWorkspace, { reportFailure: false });
  const [query, setQuery] = useState("");
  const [highlighted, setHighlighted] = useState<string | null>(null);

  const moveTo = async (projectId: ProjectId | null) => {
    for (const ref of targets) {
      const currentShell = readThreadShell(ref);
      if (
        bulk &&
        currentShell &&
        (projectId === null
          ? readProject(scopeProjectRef(ref.environmentId, currentShell.projectId))?.isScratch
          : currentShell.projectId === projectId && currentShell.worktreePath === null)
      )
        continue;
      const result = await move({
        environmentId: ref.environmentId,
        input: {
          threadId: ref.threadId,
          target: projectId === null ? { type: "scratch" } : { type: "project", projectId },
        },
      });
      if (result._tag === "Failure") {
        reportProjectFailure(gt`Could not change the workspace.`, result, m);
        return;
      }
    }
    toastManager.add({
      type: "success",
      title: bulk ? gt`Threads moved` : gt`Thread moved`,
      description:
        projectId === null
          ? gt`No project`
          : readProject(scopeProjectRef(thread.environmentId, projectId))?.title,
    });
  };

  const shells = bulk ? targets.map(readThreadShell) : [shell];
  const groups = pickableProjectGroups(useSortedProjectGroups(environmentLabelById));
  const projectGroupByTargetKey = new Map(
    groups.flatMap((group) =>
      group.memberProjects.map((project) => [`${project.environmentId}:${project.id}`, group]),
    ),
  );
  const projectItems = buildNewThreadInProjectItems({
    searchScope: "project",
    // Every project on the thread's machine is its own destination, also when the sidebar groups some.
    entries: groups
      .flatMap(({ memberProjects, pinned }) =>
        memberProjects
          .filter((project) =>
            shells.some((target) => isMoveThreadTarget(project, thread.environmentId, target)),
          )
          .map((project) => ({
            group: { displayName: project.title, pinned },
            targetProject: project,
            isPreferred: !bulk && project.id === shell?.projectId,
          })),
      )
      .toSorted((left, right) => Number(right.isPreferred) - Number(left.isPreferred)),
    isScratch: (project) => project.isScratch === true,
    currentProjectKey: !bulk && shell ? `${thread.environmentId}:${shell.projectId}` : null,
    projectGroupByTargetKey,
    locationByEnvironmentId: projectEnvironmentLocationById,
    pin: (project) => {
      const group = projectGroupByTargetKey.get(`${project.environmentId}:${project.id}`);
      return group && canPinProjectGroup(group)
        ? {
            name: group.displayName,
            pinned: group.pinned,
            toggle: () => toggleProjectGroupPin(group),
          }
        : null;
    },
    runProject: (project) => moveTo(project.id),
    noProject:
      current?.isScratch && shells.every((target) => target?.projectId === shell?.projectId)
        ? null
        : { title: gt`No project`, run: () => moveTo(null) },
  });
  // Enter confirms a drop, so the project it landed on leads.
  const droppedOnFirst = (item: CommandPaletteActionItem) =>
    droppedOn !== undefined && item.value.endsWith(`:${droppedOn}`) ? 0 : 1;
  const items = useOrderWhileOpen(
    projectItems.toSorted((left, right) => droppedOnFirst(left) - droppedOnFirst(right)),
    (item) => item.value,
    true,
  );
  const shownGroups = filterCommandPaletteGroups(
    {
      activeGroups: items.length > 0 ? [{ value: "projects", label: gt`Projects`, items }] : [],
      query,
      isInSubmenu: true,
      projectSearchItems: [],
      threadSearchItems: [],
    },
    m,
  );
  const shown = shownGroups.flatMap((group) => group.items);
  // Kept rows never re-trigger the primitive's auto-highlight event, so default to the first row.
  const active = shown.find((item) => item.value === highlighted) ?? shown[0];
  const label = gt`Move to project…`;

  return (
    <CommandDialog open onOpenChange={(open) => !open && props.onClose()}>
      <CommandDialogPopup
        aria-label={label}
        className="overflow-hidden"
        onBackdropPointerDown={props.onClose}
      >
        <CommandPaletteContent
          aria-label={label}
          autoHighlight="always"
          footerActionLabel={gt`Move`}
          footerTrailing={
            <span className="text-muted-foreground text-xs">
              <T>Files don't move</T>
            </span>
          }
          inputProps={{
            dir: "ltr",
            placeholder: label,
            startAddon: <FolderIcon />,
            onKeyDown: (event) => {
              if (active?.kind !== "action" || !active.pin) return;
              if (!isProjectPinShortcut(event, keybindings)) return;
              event.preventDefault();
              event.stopPropagation();
              active.pin.toggle();
            },
          }}
          items={shown.map((item) => item.value)}
          mode="none"
          onItemHighlighted={(value) => setHighlighted(typeof value === "string" ? value : null)}
          onValueChange={(value) => {
            setHighlighted(null);
            setQuery(value);
          }}
          panelSize="tall-list"
          value={query}
        >
          <CommandPaletteResults
            groups={shownGroups}
            highlightedItemValue={active?.value ?? null}
            isActionsOnly={false}
            keybindings={keybindings}
            onExecuteItem={(item) => {
              if (item.kind !== "action") return;
              props.onClose();
              void item.run();
            }}
            emptyStateMessage={gt`No matching projects.`}
          />
        </CommandPaletteContent>
      </CommandDialogPopup>
    </CommandDialog>
  );
}
