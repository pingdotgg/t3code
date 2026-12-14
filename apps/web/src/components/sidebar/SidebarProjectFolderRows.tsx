import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ContextMenuSource, EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { REVEAL_ROW_CLASS_NAME } from "./SidebarListMarkers";
import { SidebarEnvironmentHeader } from "./SidebarEnvironmentHeader";
import { SidebarProjectFolderHeader } from "./SidebarProjectFolderHeader";
import type { SidebarFolderEnvironment, SidebarProjectFolder } from "./useSidebarProjectFolders";

function SidebarFolderShowMoreRow(props: {
  folderRow: string;
  hiddenCount: number;
  showMore: boolean;
  onClick: () => void;
}) {
  const gt = useGT();
  return (
    <li className="list-none">
      <button
        type="button"
        data-sidebar-row={`${props.folderRow}:more`}
        data-sidebar-parent={props.folderRow}
        onClick={props.onClick}
        className={REVEAL_ROW_CLASS_NAME}
      >
        <ChevronDownIcon
          aria-hidden
          className={cn("size-4 shrink-0", !props.showMore && "rotate-180")}
        />
        {props.showMore
          ? gt("{count, plural, one {Show {count} more} other {Show {count} more}}", {
              count: props.hiddenCount,
            })
          : gt("Show less")}
      </button>
    </li>
  );
}

type FolderRowsInput = {
  readonly folders: readonly SidebarProjectFolder[];
  readonly environments: readonly SidebarFolderEnvironment[] | null;
  readonly renderThreadRow: (thread: EnvironmentThreadShell, folderRow: string) => ReactNode;
  readonly onToggleEnvironment: (environmentId: EnvironmentId) => void;
  readonly onDragProject: ((key: string | null) => void) | undefined;
  readonly draggedProject: SidebarProjectSnapshot | undefined;
  readonly onDropProject: (group: SidebarProjectSnapshot) => void;
  readonly onToggle: (folder: SidebarProjectFolder) => void;
  readonly onToggleShowAll: (folderKey: string) => void;
  readonly onNewThread: (group: SidebarProjectSnapshot) => void;
  readonly onContextMenu: (
    folder: SidebarProjectFolder,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
};

function folderRows(folder: SidebarProjectFolder, input: FolderRowsInput): ReactNode[] {
  const showMore = !folder.collapsed && folder.hiddenThreads.length > 0;
  return [
    <SidebarProjectFolderHeader
      key={`project-folder:${folder.key}`}
      group={folder.group}
      rowId={folder.rowId}
      parentRowId={folder.parentRowId}
      collapsed={folder.collapsed}
      hiddenThreads={folder.hiddenThreads}
      onDragProject={input.onDragProject}
      draggedProject={input.draggedProject}
      onDropProject={input.onDropProject}
      onToggle={() => input.onToggle(folder)}
      onNewThread={() => input.onNewThread(folder.targetGroup)}
      onContextMenu={(position, source) => input.onContextMenu(folder, position, source)}
    />,
    ...folder.threads.map((thread) => input.renderThreadRow(thread, folder.rowId)),
    ...(showMore || folder.canShowLess
      ? [
          <SidebarFolderShowMoreRow
            key={`project-folder-more:${folder.key}`}
            folderRow={folder.rowId}
            hiddenCount={folder.hiddenThreads.length}
            showMore={showMore}
            onClick={() => input.onToggleShowAll(folder.key)}
          />,
        ]
      : []),
  ];
}

// Rows stay siblings of the list's other rows, so a thread moving between a folder
// and a shelf keeps its element.
export function sidebarProjectFolderRows(input: FolderRowsInput): ReactNode[] {
  if (input.environments === null)
    return input.folders.flatMap((folder) => folderRows(folder, input));
  return input.environments.flatMap((environment) => [
    <SidebarEnvironmentHeader
      key={environment.rowId}
      environment={environment.environment}
      rowId={environment.rowId}
      collapsed={environment.collapsed}
      activeCount={environment.activeCount}
      onToggle={input.onToggleEnvironment}
    />,
    ...environment.folders.flatMap((folder) => folderRows(folder, input)),
  ]);
}
