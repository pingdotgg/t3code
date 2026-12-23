import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import { T, useGT, useMessages } from "gt-react";
import { FolderIcon, FolderPlusIcon, MessageSquareDashedIcon } from "lucide-react";
import { use, useState } from "react";

import { openCommandPalette } from "../../commandPaletteBus";
import { useMoveThreadToProject } from "../../hooks/useMoveThreadToProject";
import { useOrderWhileOpen } from "../../hooks/useOrderWhileOpen";
import { useProjectPin } from "../../hooks/useProjectGroupUpdate";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useProject } from "../../state/entities";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import type { ThreadWorkspaceDialogRequest } from "../../state/threadWorkspace";
import {
  type CommandPaletteActionItem,
  filterCommandPaletteGroups,
  ITEM_ICON_CLASS,
  newThreadNoProjectIndex,
} from "../CommandPalette.logic";
import { CommandPaletteContent } from "../CommandPaletteContent";
import { useEnvironmentLookups, useSortedProjectGroups } from "../CommandPaletteLookups";
import { buildNewThreadInProjectItems } from "../CommandPaletteProjectItems";
import { CommandPaletteResults } from "../CommandPaletteResults";
import { isProjectPinShortcut } from "../ProjectPinButton";
import { CommandDialog, CommandDialogPopup } from "../ui/command";

/** The command palette's project list, for moving one thread. */
export function ThreadProjectPicker(props: {
  readonly request: ThreadWorkspaceDialogRequest;
  readonly onClose: () => void;
}) {
  const { thread, projectId: droppedOn } = props.request;
  const gt = useGT();
  const m = useMessages();
  const shell = useAtomValue(environmentThreadShells.threadWorkspaceAtom(thread));
  const current = useProject(shell ? scopeProjectRef(thread.environmentId, shell.projectId) : null);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const { environmentLabelById, projectEnvironmentLocationById } = useEnvironmentLookups();
  const { canPinProjectGroup, toggleProjectGroupPin } = useProjectPin();
  const moveThread = useMoveThreadToProject();
  // The palette opens in the main window only, so a thread pop-out cannot show its Add project steps.
  const isPopout = use(OwnerWindowContext) !== null;
  const [query, setQuery] = useState("");
  const [highlighted, setHighlighted] = useState<string | null>(null);

  const groupByKey = new Map<string, SidebarProjectSnapshot>();
  const projects = pickableProjectGroups(useSortedProjectGroups(environmentLabelById)).flatMap(
    (group) =>
      group.memberProjects.flatMap((project) => {
        if (project.environmentId !== thread.environmentId) return [];
        const isCurrent = project.id === shell?.projectId;
        if (project.archivedAt != null || project.isScratch) return [];
        if (isCurrent && shell.worktreePath === null) return [];
        groupByKey.set(`${project.environmentId}:${project.id}`, group);
        return [{ ...project, displayName: project.title }];
      }),
  );
  const move = (projectId: Parameters<typeof moveThread>[1]) => moveThread(thread, projectId);
  const projectItems = buildNewThreadInProjectItems({
    projects,
    currentProjectKey: shell ? `${thread.environmentId}:${shell.projectId}` : null,
    projectGroupByTargetKey: groupByKey,
    locationByEnvironmentId: projectEnvironmentLocationById,
    pin: (project) => {
      const group = groupByKey.get(`${project.environmentId}:${project.id}`);
      return group && canPinProjectGroup(group)
        ? {
            name: project.displayName,
            pinned: group.pinned,
            toggle: () => toggleProjectGroupPin(group),
          }
        : null;
    },
    runProject: (project) => move(project.id),
  });
  const noProjectIndex = newThreadNoProjectIndex(
    projectItems.map((item) => ({
      isScratch: false,
      pinned: item.pin?.pinned === true,
      isPreferred: false,
    })),
  );
  const noProjectItem: CommandPaletteActionItem = {
    kind: "action",
    value: "no-project",
    searchTerms: ["no project", "without project", "none"],
    title: gt`No project`,
    icon: <MessageSquareDashedIcon className={ITEM_ICON_CLASS} />,
    run: () => move(null),
  };
  const addProjectItem: CommandPaletteActionItem = {
    kind: "action",
    value: "add-project",
    searchTerms: ["add project"],
    title: gt`Add project`,
    icon: <FolderPlusIcon className={ITEM_ICON_CLASS} />,
    run: async () => openCommandPalette({ open: "add-project", moveThread: thread }),
  };
  // Enter confirms a drop, so the project it landed on leads.
  const droppedOnFirst = (item: CommandPaletteActionItem) =>
    droppedOn !== undefined && item.value.endsWith(`:${droppedOn}`) ? 0 : 1;
  const items = useOrderWhileOpen(
    [
      ...(isPopout ? [] : [addProjectItem]),
      ...projectItems.slice(0, noProjectIndex),
      ...(current?.isScratch ? [] : [noProjectItem]),
      ...projectItems.slice(noProjectIndex),
    ].toSorted((left, right) => droppedOnFirst(left) - droppedOnFirst(right)),
    (item) => item.value,
    true,
  );
  const groups = filterCommandPaletteGroups(
    {
      activeGroups: [{ value: "projects", label: gt`Projects`, items }],
      query,
      isInSubmenu: true,
      projectSearchItems: [],
      threadSearchItems: [],
    },
    m,
  );
  const shown = groups.flatMap((group) => group.items);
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
          footerActionLabel={active?.value === addProjectItem.value ? gt`Select` : gt`Move`}
          footerTrailing={
            <span className="text-muted-foreground text-xs">
              <T>Files don't move</T>
            </span>
          }
          inputProps={{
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
            groups={groups}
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
