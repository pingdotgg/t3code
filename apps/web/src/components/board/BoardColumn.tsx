import { useDroppable } from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { BoardCardId, BoardColumn as BoardColumnData } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowRightLeftIcon,
  BotIcon,
  EllipsisIcon,
  InboxIcon,
  MessagesSquareIcon,
  SettingsIcon,
  Trash2Icon,
} from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuItemDetail, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { cn } from "~/lib/utils";

export function BoardColumn(props: {
  readonly column: BoardColumnData;
  readonly cardIds: ReadonlyArray<BoardCardId>;
  readonly isDropTarget: boolean;
  readonly canOperate: boolean;
  readonly onEdit: () => void;
  readonly onMoveLeft: (() => void) | null;
  readonly onMoveRight: (() => void) | null;
  readonly onDelete: () => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const { column } = props;
  const { setNodeRef } = useDroppable({ id: column.id, disabled: !props.canOperate });
  const headingId = `board-column-${column.id}`;
  return (
    <section
      aria-labelledby={headingId}
      className={cn(
        "flex w-66 shrink-0 flex-col rounded-lg border bg-muted",
        props.isDropTarget && "border-ring ring-1 ring-ring ring-inset",
      )}
    >
      <div className="grid gap-1.5 px-2.5 pt-2.5 pb-2">
        <div className="flex items-center gap-1.5 font-semibold text-sm">
          <h2 id={headingId} className="truncate">
            {column.name}
          </h2>
          <span className="font-medium text-muted-foreground tabular-nums">
            {props.cardIds.length}
          </span>
          <span className="ms-auto">
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={!props.canOperate}
                    aria-label={gt`Actions for ${{ column: column.name }}`}
                  />
                }
              >
                <EllipsisIcon />
              </MenuTrigger>
              <MenuPopup align="end">
                <MenuItem onClick={props.onEdit}>
                  <SettingsIcon />
                  <T context="menu item, opens a board column's settings">Settings</T>
                </MenuItem>
                <MenuItem
                  disabled={props.onMoveLeft === null}
                  onClick={props.onMoveLeft ?? undefined}
                >
                  <ArrowLeftIcon />
                  <T context="menu item, moves a board column one place to the left">Move left</T>
                </MenuItem>
                <MenuItem
                  disabled={props.onMoveRight === null}
                  onClick={props.onMoveRight ?? undefined}
                >
                  <ArrowRightIcon />
                  <T context="menu item, moves a board column one place to the right">Move right</T>
                </MenuItem>
                <MenuItem
                  variant="destructive"
                  disabled={props.cardIds.length > 0}
                  onClick={props.onDelete}
                >
                  <Trash2Icon />
                  <T context="verb, deletes a board column">Delete</T>
                  {props.cardIds.length > 0 ? (
                    <MenuItemDetail>
                      <T>Move its cards first</T>
                    </MenuItemDetail>
                  ) : null}
                </MenuItem>
              </MenuPopup>
            </Menu>
          </span>
        </div>
        {column.instruction !== null || column.trackerState !== null ? (
          <button
            type="button"
            disabled={!props.canOperate}
            onClick={props.onEdit}
            aria-label={gt`Settings for ${{ column: column.name }}`}
            className="grid gap-1 rounded-md border bg-card px-2 py-1.5 text-start text-muted-foreground text-xs hover:border-foreground/20"
          >
            <span className="flex items-center gap-1.5">
              {column.instruction !== null ? (
                <>
                  {column.sessionMode === "new" ? (
                    <BotIcon aria-hidden className="size-3.5 shrink-0" />
                  ) : (
                    <MessagesSquareIcon aria-hidden className="size-3.5 shrink-0" />
                  )}
                  <span className="font-medium text-foreground">
                    {column.sessionMode === "new" ? (
                      <T>New session</T>
                    ) : (
                      <T>Continue last session</T>
                    )}
                  </span>
                </>
              ) : null}
              {column.instruction !== null && column.trackerState !== null ? (
                <span aria-hidden className="h-2.5 w-px bg-border" />
              ) : null}
              {column.trackerState !== null ? (
                <>
                  <ArrowRightLeftIcon aria-hidden className="size-3.5 shrink-0" />
                  <span className="truncate">{column.trackerState}</span>
                </>
              ) : null}
            </span>
            {column.instruction !== null ? (
              <span className="truncate">{column.instruction}</span>
            ) : null}
          </button>
        ) : null}
      </div>
      <SortableContext items={[...props.cardIds]} strategy={verticalListSortingStrategy}>
        <div ref={setNodeRef} className="grid min-h-16 content-start gap-1.5 px-2 pb-2.5">
          {props.cardIds.length === 0 ? (
            <div className="grid place-items-center gap-1 rounded-md border border-dashed px-2.5 py-4 text-center text-muted-foreground text-xs">
              <InboxIcon aria-hidden className="size-4" />
              {column.instruction !== null
                ? gt`Drag a card here to start ${{ stage: column.name }}`
                : gt`Drop issues here`}
            </div>
          ) : (
            props.children
          )}
        </div>
      </SortableContext>
    </section>
  );
}

export function SortableBoardCard(props: {
  readonly id: BoardCardId;
  readonly disabled: boolean;
  readonly children: ReactNode;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: props.id,
    disabled: props.disabled,
  });
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      {...attributes}
      {...listeners}
      className={cn(
        "rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        isDragging && "border border-primary/70 border-dashed bg-primary/5 *:invisible",
      )}
    >
      {props.children}
    </div>
  );
}
