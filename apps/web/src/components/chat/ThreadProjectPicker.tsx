import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import { T, useGT, useMessages } from "gt-react";
import { FolderIcon, FolderPlusIcon } from "lucide-react";
import { use, useState } from "react";

import { openCommandPalette } from "../../commandPaletteBus";
import { useMoveThreadToProject } from "../../hooks/useMoveThreadToProject";
import { useOrderWhileOpen } from "../../hooks/useOrderWhileOpen";
import { useProjectPin } from "../../hooks/useProjectGroupUpdate";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import { buildSidebarProjectPickerEntries } from "../../sidebarProjectGrouping";
import { useProject } from "../../state/entities";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import type { ThreadWorkspaceDialogRequest } from "../../state/threadWorkspace";
import {
  type CommandPaletteActionItem,
  filterCommandPaletteGroups,
  ITEM_ICON_CLASS,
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
  const currentRef = shell ? scopeProjectRef(thread.environmentId, shell.projectId) : null;
  const current = useProject(currentRef);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const { environmentLabelById, projectEnvironmentLocationById } = useEnvironmentLookups();
  const projectPin = useProjectPin();
  const moveThread = useMoveThreadToProject();
  // The palette opens in the main window only, so a thread pop-out cannot show its Add project steps.
  const isPopout = use(OwnerWindowContext) !== null;
  const [query, setQuery] = useState("");
  const [highlighted, setHighlighted] = useState<string | null>(null);

  const groups = pickableProjectGroups(useSortedProjectGroups(environmentLabelById));
  const projectItems = buildNewThreadInProjectItems({
    entries: buildSidebarProjectPickerEntries({
      // Every project on the thread's machine is its own destination, also when the sidebar groups some.
      groups: groups.flatMap((group) =>
        group.memberProjects
          .filter(
            (project) =>
              project.environmentId === thread.environmentId &&
              (project.id !== shell?.projectId || shell.worktreePath !== null),
          )
          .map((project) => ({
            ...group,
            displayName: project.title,
            memberProjects: [project],
            memberProjectRefs: [scopeProjectRef(project.environmentId, project.id)],
          })),
      ),
      preferredProjectRef: currentRef,
    }),
    isScratch: (project) => project.isScratch === true,
    currentProjectKey: shell ? `${thread.environmentId}:${shell.projectId}` : null,
    projectGroupByTargetKey: new Map(
      groups.flatMap((group) =>
        group.memberProjects.map((project) => [`${project.environmentId}:${project.id}`, group]),
      ),
    ),
    locationByEnvironmentId: projectEnvironmentLocationById,
    projectPin,
    runProject: (project) => moveThread(thread, project.id),
    noProject: current?.isScratch
      ? null
      : { title: gt`No project`, run: () => moveThread(thread, null) },
  });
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
  const orderedItems = useOrderWhileOpen(
    projectItems.toSorted((left, right) => droppedOnFirst(left) - droppedOnFirst(right)),
    (item) => item.value,
    true,
  );
  const items = isPopout ? orderedItems : [...orderedItems, addProjectItem];
  const shownGroups = filterCommandPaletteGroups(
    {
      activeGroups: [{ value: "projects", label: gt`Projects`, items }],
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
          footerActionLabel={active?.value === addProjectItem.value ? gt`Select` : gt`Move`}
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
