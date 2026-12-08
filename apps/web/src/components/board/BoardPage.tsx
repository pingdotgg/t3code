import {
  closestCorners,
  type CollisionDetection,
  DndContext,
  DragOverlay,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  pointerWithin,
  type UniqueIdentifier,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type {
  BoardCard as BoardCardData,
  BoardColumn as BoardColumnData,
  BoardColumnId,
  BoardMoveId,
  EnvironmentId,
  ProjectId,
} from "@t3tools/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { msg, T, useGT } from "gt-react";
import { ChevronsUpDownIcon, FolderIcon, PlusIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "~/components/WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { Button } from "~/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "~/components/ui/empty";
import { Menu, MenuItem, MenuItemDetail, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { SidebarInset } from "~/components/ui/sidebar";
import { Spinner } from "~/components/ui/spinner";
import { toastManager } from "~/components/ui/toast";
import { requestConfirmDialog } from "~/confirmDialog";
import { isElectron } from "~/env";
import { m } from "~/i18n/messages";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { useProjects, useThreadShellsForProjectRefs } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { BoardAddIssueDialog } from "./BoardAddIssueDialog";
import { BoardCard } from "./BoardCard";
import { BoardColumn, SortableBoardCard } from "./BoardColumn";
import { BoardColumnSettingsDialog } from "./BoardColumnSettingsDialog";
import { BoardIssuePanel } from "./BoardIssuePanel";
import { cardsByColumn, dropTarget, threadsForCard } from "./board.logic";
import { reportBoardFailure } from "./boardFailure";
import { BOARD_TRASH_ID, BoardTrashZone } from "./BoardTrashZone";

const boardCollisions: CollisionDetection = (args) => {
  const trash = pointerWithin({
    ...args,
    droppableContainers: args.droppableContainers.filter((c) => c.id === BOARD_TRASH_ID),
  });
  if (trash.length > 0) return trash;
  return closestCorners({
    ...args,
    droppableContainers: args.droppableContainers.filter((c) => c.id !== BOARD_TRASH_ID),
  });
};

export function BoardPage() {
  const gt = useGT();
  const search = useSearch({ from: "/_chat/board" });
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const projects = useProjects().filter((project) =>
    environments.some(
      (environment) =>
        environment.environmentId === project.environmentId &&
        environment.serverConfig?.environment.capabilities.issues === true,
    ),
  );
  const project =
    projects.find(
      (candidate) =>
        candidate.environmentId === search.environmentId && candidate.id === search.projectId,
    ) ?? null;
  const projectMenu = (
    <Menu>
      <MenuTrigger render={<Button size="sm" variant="outline" />}>
        <FolderIcon />
        {project?.title ?? gt`Choose a project`}
        <ChevronsUpDownIcon />
      </MenuTrigger>
      <MenuPopup align="start">
        {projects.map((candidate) => (
          <MenuItem
            key={`${candidate.environmentId}:${candidate.id}`}
            onClick={() =>
              void navigate({
                to: "/board",
                search: { environmentId: candidate.environmentId, projectId: candidate.id },
              })
            }
          >
            {candidate.title}
            {environments.length > 1 ? (
              <MenuItemDetail>
                {environments.find(
                  (environment) => environment.environmentId === candidate.environmentId,
                )?.label ?? null}
              </MenuItemDetail>
            ) : null}
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );

  return (
    <SidebarInset
      {...workspaceAreaProps("board", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <WorkspacePageHeader electron={isElectron} className="bg-background">
        <WorkspaceBreadcrumb ariaLabel={gt`Board breadcrumb`}>
          <WorkspaceBreadcrumbItem current>
            <h1 className="truncate">
              <T context="page title, kanban board of issues">Board</T>
            </h1>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
      </WorkspacePageHeader>
      {project === null ? (
        <div className="flex min-h-0 flex-1 flex-col gap-3 px-5 pb-4">
          <div>{projectMenu}</div>
          <Empty>
            <EmptyHeader>
              <EmptyTitle>
                <T>Choose a project</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>Each project has its own board of issues.</T>
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </div>
      ) : (
        <ProjectBoard
          key={`${project.environmentId}:${project.id}`}
          project={project}
          projectMenu={projectMenu}
        />
      )}
    </SidebarInset>
  );
}

function ProjectBoard(props: {
  readonly project: EnvironmentProject;
  readonly projectMenu: ReactNode;
}) {
  const gt = useGT();
  const environmentId: EnvironmentId = props.project.environmentId;
  const projectId: ProjectId = props.project.id;
  const query = useEnvironmentQuery(
    serverEnvironment.boardLive({ environmentId, input: { projectId } }),
  );
  const shells = useThreadShellsForProjectRefs([scopeProjectRef(environmentId, projectId)]);
  const canOperate = useAtomValue(serverEnvironment.boardMoveCard.permissionAtom(environmentId));
  const moveCard = useAtomCommand(serverEnvironment.boardMoveCard, { label: "board move card" });
  const undoMove = useAtomCommand(serverEnvironment.boardUndoMove, { label: "board undo move" });
  const retryCard = useAtomCommand(serverEnvironment.boardRetryCard, { label: "board retry card" });
  const removeCard = useAtomCommand(serverEnvironment.boardRemoveCard, {
    label: "board remove card",
  });
  const deleteColumn = useAtomCommand(serverEnvironment.boardDeleteColumn, {
    label: "board delete column",
  });
  const reorderColumns = useAtomCommand(serverEnvironment.boardReorderColumns, {
    label: "board reorder columns",
  });
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const [activeId, setActiveId] = useState<UniqueIdentifier | null>(null);
  const [overColumnId, setOverColumnId] = useState<BoardColumnId | null>(null);
  const [editing, setEditing] = useState<BoardColumnData | "new" | null>(null);
  const [addingIssues, setAddingIssues] = useState(false);
  const [openCardId, setOpenCardId] = useState<string | null>(null);

  const board = query.data;
  if (board === null) {
    return (
      <div className="flex flex-1 items-center justify-center text-muted-foreground text-sm">
        {query.error ?? <Spinner />}
      </div>
    );
  }

  const grouped = cardsByColumn(board);
  const activeCard = board.cards.find((card) => card.id === activeId);
  const openCard = board.cards.find((card) => card.id === openCardId);
  const nameOf = (id: UniqueIdentifier) =>
    (id === BOARD_TRASH_ID ? gt`Remove from board` : undefined) ??
    board.cards.find((card) => card.id === id)?.displayKey ??
    board.columns.find((column) => column.id === id)?.name ??
    String(id);
  const columnOf = (id: UniqueIdentifier) =>
    board.cards.find((card) => card.id === id)?.columnId ??
    board.columns.find((column) => column.id === id)?.id ??
    null;

  const undo = async (card: BoardCardData, moveId: BoardMoveId) => {
    const result = await undoMove({ environmentId, input: { projectId, id: card.id, moveId } });
    reportBoardFailure(result, gt`Could not undo the move`);
  };

  const move = async (card: BoardCardData, columnId: BoardColumnId, position: number) => {
    const target = board.columns.find((column) => column.id === columnId);
    const result = await moveCard({
      environmentId,
      input: { projectId, id: card.id, columnId, position, undoable: true },
    });
    if (result._tag !== "Success") return reportBoardFailure(result, gt`Could not move the card`);
    const { moveId } = result.value;
    if (moveId === null || target === undefined) return;
    if (target.instruction === null && target.trackerState === null) return;
    const toastId = toastManager.add({
      type: "info",
      title: m(msg`Moved to ${{ column: target.name }}`),
      timeout: 5_000,
      actionProps: {
        children: m(msg({ context: "verb, reverts a board card move" })`Undo`),
        onClick: () => {
          toastManager.close(toastId);
          void undo(card, moveId);
        },
      },
    });
  };

  const remove = (card: BoardCardData) =>
    void removeCard({ environmentId, input: { projectId, id: card.id } }).then((result) =>
      reportBoardFailure(result, gt`Could not remove the card`),
    );

  const handleDragEnd = (event: DragEndEvent) => {
    setActiveId(null);
    setOverColumnId(null);
    const card = board.cards.find((candidate) => candidate.id === event.active.id);
    if (card === undefined || event.over === null) return;
    if (event.over.id === BOARD_TRASH_ID) return remove(card);
    const target = dropTarget(board, card.id, String(event.over.id));
    if (target === null) return;
    const from = grouped.get(card.columnId)!.indexOf(card);
    if (target.columnId === card.columnId && target.position === from) return;
    void move(card, target.columnId, target.position);
  };

  const deleteStage = async (column: BoardColumnData) => {
    const message = gt`Delete the ${{ column: column.name }} stage?`;
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (!confirmed) return;
    const result = await deleteColumn({ environmentId, input: { projectId, id: column.id } });
    reportBoardFailure(result, gt`Could not delete the stage`);
  };

  const swapStages = async (index: number, other: number) => {
    const ids = board.columns.map((column) => column.id);
    [ids[index], ids[other]] = [ids[other]!, ids[index]!];
    const result = await reorderColumns({ environmentId, input: { projectId, ids } });
    reportBoardFailure(result, gt`Could not move the stage`);
  };

  const renderCard = (card: BoardCardData, lifted: boolean) => (
    <BoardCard
      card={card}
      columns={board.columns}
      threads={threadsForCard(card, shells, projectId)}
      environmentId={environmentId}
      canOperate={canOperate}
      lifted={lifted}
      onMove={(columnId) => void move(card, columnId, grouped.get(columnId)!.length)}
      onRemove={() => remove(card)}
      onRetry={() =>
        void retryCard({ environmentId, input: { projectId, id: card.id } }).then((result) =>
          reportBoardFailure(result, gt`Could not retry the card`),
        )
      }
      onUndo={(moveId) => void undo(card, moveId)}
      onOpen={() => setOpenCardId(card.id)}
    />
  );

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 px-5">
        <div className="flex items-center gap-2">
          {props.projectMenu}
          <div className="min-w-0 flex-1" />
          <Button size="sm" disabled={!canOperate} onClick={() => setAddingIssues(true)}>
            <PlusIcon />
            <T>Add issue</T>
          </Button>
        </div>
        <DndContext
          sensors={sensors}
          collisionDetection={boardCollisions}
          accessibility={{
            screenReaderInstructions: {
              draggable: gt`To pick up a card, press Space or Enter. Use the arrow keys to move it, Space or Enter to drop it, and Escape to cancel.`,
            },
            announcements: {
              onDragStart: ({ active }) => gt`Picked up ${{ item: nameOf(active.id) }}.`,
              onDragOver: ({ active, over }) =>
                over === null || over.id === active.id
                  ? undefined
                  : gt`${{ item: nameOf(active.id) }} is over ${{ target: nameOf(over.id) }}.`,
              onDragMove: () => undefined,
              onDragEnd: ({ active, over }) =>
                over === null || over.id === active.id
                  ? gt`Put ${{ item: nameOf(active.id) }} back.`
                  : gt`Dropped ${{ item: nameOf(active.id) }} at ${{ target: nameOf(over.id) }}.`,
              onDragCancel: ({ active }) => gt`Put ${{ item: nameOf(active.id) }} back.`,
            },
          }}
          onDragStart={(event) => setActiveId(event.active.id)}
          onDragOver={(event) =>
            setOverColumnId(event.over === null ? null : columnOf(event.over.id))
          }
          onDragEnd={handleDragEnd}
          onDragCancel={() => {
            setActiveId(null);
            setOverColumnId(null);
          }}
        >
          <div className="flex min-h-0 flex-1 items-start gap-2.5 overflow-auto pb-3.5">
            {board.columns.map((column, index) => (
              <BoardColumn
                key={column.id}
                column={column}
                cardIds={grouped.get(column.id)!.map((card) => card.id)}
                isDropTarget={
                  activeCard !== undefined &&
                  overColumnId === column.id &&
                  activeCard.columnId !== column.id
                }
                canOperate={canOperate}
                onEdit={() => setEditing(column)}
                onMoveLeft={index === 0 ? null : () => void swapStages(index, index - 1)}
                onMoveRight={
                  index === board.columns.length - 1
                    ? null
                    : () => void swapStages(index, index + 1)
                }
                onDelete={() => void deleteStage(column)}
              >
                {grouped.get(column.id)!.map((card) => (
                  <SortableBoardCard key={card.id} id={card.id} disabled={!canOperate}>
                    {renderCard(card, false)}
                  </SortableBoardCard>
                ))}
              </BoardColumn>
            ))}
            <button
              type="button"
              disabled={!canOperate}
              onClick={() => setEditing("new")}
              className="flex h-11 w-50 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-dashed text-sm text-muted-foreground hover:text-foreground"
            >
              <PlusIcon aria-hidden className="size-4" />
              <T>Add stage</T>
            </button>
          </div>
          <BoardTrashZone visible={activeCard !== undefined && canOperate} />
          {createPortal(
            <DragOverlay dropAnimation={null}>
              {activeCard === undefined ? null : (
                <div className="w-62">{renderCard(activeCard, true)}</div>
              )}
            </DragOverlay>,
            document.body,
          )}
        </DndContext>
        {editing === null ? null : (
          <BoardColumnSettingsDialog
            environmentId={environmentId}
            projectId={projectId}
            workspaceRoot={props.project.workspaceRoot}
            column={editing === "new" ? null : editing}
            onClose={() => setEditing(null)}
          />
        )}
        {addingIssues ? (
          <BoardAddIssueDialog
            project={props.project}
            board={board}
            onClose={() => setAddingIssues(false)}
          />
        ) : null}
      </div>
      {openCard === undefined ? null : (
        <BoardIssuePanel
          environmentId={environmentId}
          projectId={projectId}
          card={openCard}
          onClose={() => setOpenCardId(null)}
        />
      )}
    </div>
  );
}
