import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  isMoveThreadTarget,
  pickableProjectGroups,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { useRouter } from "@tanstack/react-router";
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
import { isolateTextDirection } from "~/textDirection";
import { resolveThreadRouteRef } from "../../threadRoutes";
import { type CommandPaletteActionItem, filterCommandPaletteGroups } from "../CommandPalette.logic";
import { CommandPaletteContent } from "../CommandPaletteContent";
import { useEnvironmentLookups, useSortedProjectGroups } from "../CommandPaletteLookups";
import { buildNewThreadInProjectItems } from "../CommandPaletteProjectItems";
import { CommandPaletteResults } from "../CommandPaletteResults";
import { isProjectPinShortcut } from "../ProjectPinButton";
import { CommandDialog, CommandDialogPopup } from "../ui/command";
import { toastManager } from "../ui/toast";

const hasActiveRun = (shell: EnvironmentThreadShell | null) => shell?.runtime?.activeRunId != null;

/** The command palette's project list, for moving one thread. */
export function ThreadProjectPicker(props: {
  readonly request: ThreadWorkspaceDialogRequest;
  readonly onClose: () => void;
}) {
  const { thread, projectId: droppedOn } = props.request;
  const gt = useGT();
  const m = useMessages();
  const router = useRouter();
  const shell = useAtomValue(environmentThreadShells.threadWorkspaceAtom(thread));
  const running = useAtomValue(environmentThreadShells.threadShellAtom(thread), hasActiveRun);
  const currentRef = shell ? scopeProjectRef(thread.environmentId, shell.projectId) : null;
  const current = useProject(currentRef);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const { environmentLabelById, projectEnvironmentLocationById } = useEnvironmentLookups();
  const { canPinProjectGroup, toggleProjectGroupPin } = useProjectPin();
  const move = useAtomCommand(projectEnvironment.moveThreadWorkspace, { reportFailure: false });
  const [query, setQuery] = useState("");
  const [highlighted, setHighlighted] = useState<string | null>(null);

  const moveTo = async (projectId: ProjectId | null) => {
    const result = await move({
      environmentId: thread.environmentId,
      input: {
        threadId: thread.threadId,
        target: projectId === null ? { type: "scratch" } : { type: "project", projectId },
      },
    });
    if (result._tag === "Failure") {
      reportProjectFailure(gt`Could not change the workspace.`, result, m);
      return;
    }
    const title =
      projectId === null
        ? gt`No project`
        : readProject(scopeProjectRef(thread.environmentId, projectId))?.title;
    if (result.value.deferred) {
      // The composer banner already says so for the thread on screen.
      const shown = resolveThreadRouteRef(router.state.matches.at(-1)?.params ?? {});
      if (shown !== null && scopedThreadKey(shown) === scopedThreadKey(thread)) return;
      const machine = isolateTextDirection(title ?? "");
      toastManager.add({
        type: "info",
        title: gt`Moving to ${{ machine }} when this turn ends`,
        description: readThreadShell(thread)?.title,
      });
      return;
    }
    toastManager.add({ type: "success", title: gt`Thread moved`, description: title });
  };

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
          .filter((project) => isMoveThreadTarget(project, thread.environmentId, shell))
          .map((project) => ({
            group: { displayName: project.title, pinned },
            targetProject: project,
            isPreferred: project.id === shell?.projectId,
          })),
      )
      .toSorted((left, right) => Number(right.isPreferred) - Number(left.isPreferred)),
    isScratch: (project) => project.isScratch === true,
    currentProjectKey: shell ? `${thread.environmentId}:${shell.projectId}` : null,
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
      running || current?.isScratch ? null : { title: gt`No project`, run: () => moveTo(null) },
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
          footerActionLabel={running ? gt`Move after this turn` : gt`Move`}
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
