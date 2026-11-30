import { useState, type DragEvent } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useUiStateStore } from "../../uiStateStore";
import {
  orderSidebarProjectFolders,
  projectCollectionMemberKeys,
  projectCollectionOf,
} from "../Sidebar.logic";

// Native drag, so it stays clear of the dnd-kit pointer drags thread rows use.
const FOLDER_DRAG_TYPE = "application/x-t3code-project-folder";
const COLLECTION_DRAG_TYPE = "application/x-t3code-project-collection";

export type ProjectFolderDropEdge = "before" | "after";

/**
 * Boring-sidebar folder order, and dragging a folder header to change it. Dropping
 * next to a folder also files the dragged one in that folder's collection, and
 * dropping on a collection header files it there. Collection headers drag among
 * themselves to reorder the collections.
 */
export function useProjectFolderOrder(groups: readonly SidebarProjectSnapshot[]) {
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const projectCollections = useUiStateStore((store) => store.projectCollections);
  const reorderProjects = useUiStateStore((store) => store.reorderProjects);
  const moveProjectsToCollection = useUiStateStore((store) => store.moveProjectsToCollection);
  const reorderProjectCollections = useUiStateStore((store) => store.reorderProjectCollections);
  const [drag, setDrag] = useState<{
    key: string;
    overKey: string | null;
    overCollectionId: string | null;
  } | null>(null);
  const [collectionDrag, setCollectionDrag] = useState<{
    id: string;
    overId: string | null;
  } | null>(null);
  const orderedGroups = orderSidebarProjectFolders(groups, projectOrder);
  const indexOf = (key: string) => orderedGroups.findIndex((group) => group.projectKey === key);
  const dragged = drag === null ? undefined : orderedGroups[indexOf(drag.key)];
  const collectionIdOf = (group: SidebarProjectSnapshot) =>
    projectCollectionOf(group, projectCollections)?.id ?? null;
  // Pinned projects lead and archived ones trail, so a folder moves only among its peers.
  const canDrop = (target: SidebarProjectSnapshot) =>
    dragged !== undefined &&
    dragged.projectKey !== target.projectKey &&
    !target.archived &&
    dragged.pinned === target.pinned;
  const canDropOnCollection = (collectionId: string) =>
    dragged !== undefined && collectionIdOf(dragged) !== collectionId;

  const collectionIndexOf = (id: string) =>
    projectCollections.findIndex((collection) => collection.id === id);
  const canReorderOnto = (collectionId: string) =>
    collectionDrag !== null && collectionDrag.id !== collectionId;
  const collectionDropEdge = (collectionId: string): ProjectFolderDropEdge | null => {
    if (collectionDrag?.overId !== collectionId || !canReorderOnto(collectionId)) return null;
    return collectionIndexOf(collectionDrag.id) < collectionIndexOf(collectionId)
      ? "after"
      : "before";
  };

  const dropEdge = (target: SidebarProjectSnapshot): ProjectFolderDropEdge | null => {
    if (drag === null || drag.overKey !== target.projectKey || !canDrop(target)) return null;
    return indexOf(drag.key) < indexOf(target.projectKey) ? "after" : "before";
  };

  const onDragStart = useStableCallback((group: SidebarProjectSnapshot, event: DragEvent) => {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(FOLDER_DRAG_TYPE, group.projectKey);
    setDrag({ key: group.projectKey, overKey: null, overCollectionId: null });
  });
  const onDragOver = useStableCallback((group: SidebarProjectSnapshot, event: DragEvent) => {
    if (!event.dataTransfer.types.includes(FOLDER_DRAG_TYPE) || !canDrop(group)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (drag?.overKey !== group.projectKey) {
      setDrag((current) =>
        current === null ? null : { ...current, overKey: group.projectKey, overCollectionId: null },
      );
    }
  });
  const onDragLeave = useStableCallback((group: SidebarProjectSnapshot, event: DragEvent) => {
    const next = event.relatedTarget;
    if (next instanceof Node && event.currentTarget.contains(next)) return;
    setDrag((current) =>
      current?.overKey === group.projectKey ? { ...current, overKey: null } : current,
    );
  });
  const onDrop = useStableCallback((group: SidebarProjectSnapshot, event: DragEvent) => {
    if (dragged === undefined || !canDrop(group)) return;
    event.preventDefault();
    setDrag(null);
    reorderProjects(
      orderedGroups.flatMap(projectCollectionMemberKeys),
      projectCollectionMemberKeys(dragged),
      projectCollectionMemberKeys(group),
    );
    const targetCollectionId = collectionIdOf(group);
    if (collectionIdOf(dragged) !== targetCollectionId) {
      moveProjectsToCollection(projectCollectionMemberKeys(dragged), targetCollectionId);
    }
  });
  const onCollectionDragStart = useStableCallback((collectionId: string, event: DragEvent) => {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(COLLECTION_DRAG_TYPE, collectionId);
    setCollectionDrag({ id: collectionId, overId: null });
  });
  const onCollectionDragOver = useStableCallback((collectionId: string, event: DragEvent) => {
    if (event.dataTransfer.types.includes(COLLECTION_DRAG_TYPE)) {
      if (!canReorderOnto(collectionId)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      if (collectionDrag?.overId !== collectionId) {
        setCollectionDrag((current) =>
          current === null ? null : { ...current, overId: collectionId },
        );
      }
      return;
    }
    if (!event.dataTransfer.types.includes(FOLDER_DRAG_TYPE)) return;
    if (!canDropOnCollection(collectionId)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (drag?.overCollectionId !== collectionId) {
      setDrag((current) =>
        current === null ? null : { ...current, overKey: null, overCollectionId: collectionId },
      );
    }
  });
  const onCollectionDragLeave = useStableCallback((collectionId: string, event: DragEvent) => {
    const next = event.relatedTarget;
    if (next instanceof Node && event.currentTarget.contains(next)) return;
    setDrag((current) =>
      current?.overCollectionId === collectionId ? { ...current, overCollectionId: null } : current,
    );
    setCollectionDrag((current) =>
      current?.overId === collectionId ? { ...current, overId: null } : current,
    );
  });
  const onCollectionDrop = useStableCallback((collectionId: string, event: DragEvent) => {
    if (collectionDrag !== null) {
      if (!canReorderOnto(collectionId)) return;
      event.preventDefault();
      setCollectionDrag(null);
      reorderProjectCollections(collectionDrag.id, collectionId);
      return;
    }
    if (dragged === undefined || !canDropOnCollection(collectionId)) return;
    event.preventDefault();
    setDrag(null);
    moveProjectsToCollection(projectCollectionMemberKeys(dragged), collectionId);
  });
  const onDragEnd = useStableCallback(() => setDrag(null));
  const onCollectionDragEnd = useStableCallback(() => setCollectionDrag(null));

  return {
    orderedGroups,
    draggedKey: drag?.key ?? null,
    collectionDropTargetId:
      drag?.overCollectionId != null && canDropOnCollection(drag.overCollectionId)
        ? drag.overCollectionId
        : null,
    dropEdge,
    onDragStart,
    onDragOver,
    onDragLeave,
    onDrop,
    draggedCollectionId: collectionDrag?.id ?? null,
    collectionDropEdge,
    onCollectionDragStart,
    onCollectionDragOver,
    onCollectionDragLeave,
    onCollectionDrop,
    onDragEnd,
    onCollectionDragEnd,
  };
}
