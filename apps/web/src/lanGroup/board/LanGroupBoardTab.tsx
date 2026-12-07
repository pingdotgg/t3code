import type { BoardColumn } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { FolderGit2Icon, PlusIcon, SquareKanbanIcon } from "lucide-react";
import { useState } from "react";

import { BOARD_COLUMN_ORDER } from "../../components/board/board.logic";
import { Button } from "../../components/ui/button";
import {
  BOARD_COLUMN_DOT,
  useBoardColumnLabels,
} from "../../components/board/useBoardColumnLabels";
import { cn } from "../../lib/utils";
import type { LanGroupBoardTabProps } from "../slots";
import {
  indexTasks,
  isRemoved,
  sharedRequirement,
  taskNumbers,
  tasksByColumn,
} from "./lanGroupBoard.logic";
import { LanGroupNewTaskDialog } from "./LanGroupNewTaskDialog";
import { LanGroupTaskCard } from "./LanGroupTaskCard";
import { LanGroupTaskDetail } from "./LanGroupTaskDetail";

/**
 * Board line ③: the group board tab, four columns in the personal board's look, and the task
 * detail sliding over them from the right with “通过 / 退回并写原因”.
 */
export function LanGroupBoardTab({
  groupId,
  view,
  selectedTaskId,
  onSelectTask,
}: LanGroupBoardTabProps) {
  const gt = useGT();
  const columnLabels = useBoardColumnLabels();
  const [creating, setCreating] = useState(false);
  const snapshot = view.snapshot;
  if (snapshot === null) {
    return <p className="p-4 text-xs text-muted-foreground">{gt("Loading the group board…")}</p>;
  }
  const { members, me } = snapshot;
  // A removed task leaves the board; numbers stay as they were when it was on it.
  const tasks = snapshot.tasks.filter((task) => !isRemoved(task));
  const byId = indexTasks(snapshot.tasks);
  const numbers = taskNumbers(snapshot.tasks);
  const columns = tasksByColumn(tasks);
  const requirement = sharedRequirement(tasks);
  const projectLabel = snapshot.group.groupAi.projectLabel;
  const selected = selectedTaskId === null ? null : (byId.get(selectedTaskId) ?? null);

  const emptyHint = (column: BoardColumn) =>
    column === "todo"
      ? gt("Nothing to do yet")
      : column === "doing"
        ? gt("Nothing in progress")
        : column === "review"
          ? gt("Nothing waits for a check")
          : gt("Nothing finished yet");

  return (
    <div className="relative flex min-h-0 flex-1 flex-col gap-3 p-4">
      <header className="flex flex-col gap-1">
        {projectLabel !== null ? (
          <span className="flex items-center gap-1 text-xs text-muted-foreground">
            <FolderGit2Icon aria-hidden className="size-3.5" />
            {projectLabel}
          </span>
        ) : null}
        {requirement !== null ? (
          <h1 className="text-lg font-semibold text-foreground">{requirement}</h1>
        ) : null}
        <div className="flex items-center gap-2 text-sm">
          <SquareKanbanIcon aria-hidden className="size-4 text-muted-foreground" />
          {gt("Group board")}
          <span className="rounded-full bg-secondary px-1.5 text-2xs text-muted-foreground tabular-nums">
            {gt("{count} tasks", { count: tasks.length })}
          </span>
          <span className="flex-1" />
          <span className="text-xs text-muted-foreground tabular-nums">
            {gt("{done} / {total} done", { done: columns.done.length, total: tasks.length })}
          </span>
          <Button size="xs" variant="outline" onClick={() => setCreating(true)}>
            <PlusIcon />
            {gt("New task", { $context: "button, adds a task to the group board" })}
          </Button>
        </div>
      </header>

      <div className="grid min-h-0 min-w-0 flex-1 grid-cols-[repeat(4,minmax(12rem,1fr))] gap-2 overflow-x-auto">
        {BOARD_COLUMN_ORDER.map((column) => (
          <section
            key={column}
            aria-label={columnLabels[column]}
            className="flex min-h-0 min-w-0 flex-col gap-2 rounded-xl bg-muted/60 p-2"
          >
            <div className="flex min-w-0 items-center gap-1.5 px-0.5 text-xs font-medium whitespace-nowrap">
              <span
                aria-hidden
                className={cn("size-2 shrink-0 rounded-full", BOARD_COLUMN_DOT[column])}
              />
              {columnLabels[column]}
              <span className="rounded-full bg-secondary px-1.5 text-2xs font-normal text-muted-foreground tabular-nums">
                {columns[column].length}
              </span>
            </div>
            <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto pb-4">
              {columns[column].map((task) => (
                <LanGroupTaskCard
                  key={task.id}
                  task={task}
                  number={numbers.get(task.id) ?? 0}
                  byId={byId}
                  members={members}
                  me={me}
                  showRequirement={requirement === null}
                  selected={task.id === selectedTaskId}
                  onOpen={() => onSelectTask(task.id)}
                />
              ))}
              {columns[column].length === 0 ? (
                <p className="px-1 py-2 text-2xs text-muted-foreground/70">{emptyHint(column)}</p>
              ) : null}
            </div>
          </section>
        ))}
      </div>

      {selected !== null ? (
        // Slides over the board from the right, so the columns keep their width.
        <div className="absolute inset-y-2 right-2 z-10 flex w-[min(27.5rem,100%)] flex-col overflow-hidden rounded-xl border border-border bg-background shadow-xl">
          <LanGroupTaskDetail
            key={selected.id}
            groupId={groupId}
            task={selected}
            context={{ byId, numbers, members, me }}
            snapshot={snapshot}
            onSelectTask={onSelectTask}
          />
        </div>
      ) : null}
      {creating ? (
        <LanGroupNewTaskDialog
          groupId={groupId}
          snapshot={snapshot}
          onClose={() => setCreating(false)}
          onCreated={onSelectTask}
        />
      ) : null}
    </div>
  );
}
