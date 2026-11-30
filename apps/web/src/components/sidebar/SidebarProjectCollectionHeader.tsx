import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ContextMenuSource } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import { memo, type DragEvent } from "react";

import { cn } from "~/lib/utils";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { type ProjectCollection, useUiStateStore } from "../../uiStateStore";
import { resolveSidebarFolderStatus, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Spinner } from "../ui/spinner";

const DOT_CLASS_NAME = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
} as const;

const DOT_LABEL = {
  attention: msg(", needs you", { $context: "project folder status, read after its name" }),
  failed: msg(", failed", { $context: "project folder status, read after its name" }),
  unread: msg(", done", { $context: "project folder status, read after its name" }),
} as const;

/** The collection's sidebar tree row; its project folders name it as their parent. */
export function sidebarProjectCollectionRowId(collectionId: string) {
  return `collection:${collectionId}`;
}

/**
 * Heads a boring-sidebar folder of projects. It reads like a shelf header with its
 * project count; a closed one also shows the most urgent status of the threads it hides.
 */
export const SidebarProjectCollectionHeader = memo(function SidebarProjectCollectionHeader(props: {
  collection: ProjectCollection;
  collapsed: boolean;
  projectCount: number;
  hiddenThreads: readonly EnvironmentThreadShell[];
  isDropTarget: boolean;
  onToggle: (collectionId: string) => void;
  onContextMenu: (
    collection: ProjectCollection,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  onDragOver: (collectionId: string, event: DragEvent) => void;
  onDragLeave: (collectionId: string, event: DragEvent) => void;
  onDrop: (collectionId: string, event: DragEvent) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { collection, collapsed, hiddenThreads } = props;
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const status = collapsed
    ? resolveSidebarFolderStatus(
        hiddenThreads.map((thread) => ({
          ...thread,
          lastVisitedAt: resolveThreadLastVisitedAt(
            thread.lastVisitedAt,
            localLastVisitedAtById[
              scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))
            ],
          ),
        })),
      )
    : null;
  return (
    <li
      data-thread-selection-safe
      data-testid="sidebar-project-collection"
      onDragOver={(event) => props.onDragOver(collection.id, event)}
      onDragLeave={(event) => props.onDragLeave(collection.id, event)}
      onDrop={(event) => props.onDrop(collection.id, event)}
      className="relative mx-0.5 mt-2 h-8 list-none first:mt-0"
    >
      <CollapsibleSectionHeader
        data-sidebar-row={sidebarProjectCollectionRowId(collection.id)}
        onClick={() => props.onToggle(collection.id)}
        onContextMenu={(event) => {
          event.preventDefault();
          props.onContextMenu(
            collection,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        }}
        expanded={!collapsed}
        tone={props.isDropTarget ? "accent" : "muted"}
        accessory={
          <span className="flex items-center gap-1.5">
            {status?.working ? <Spinner aria-label={gt("working")} size="xs" tone="muted" /> : null}
            {status?.dot ? (
              <span className={cn("size-1.5 shrink-0 rounded-full", DOT_CLASS_NAME[status.dot])}>
                <span className="sr-only">{m(DOT_LABEL[status.dot])}</span>
              </span>
            ) : null}
            <span className="font-normal tabular-nums">{props.projectCount}</span>
          </span>
        }
      >
        {collection.name}
      </CollapsibleSectionHeader>
    </li>
  );
});
