import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { DesignBoard, DesignBoardId, ScopedThreadRef } from "@t3tools/contracts";
import {
  MIN_BOARD_GAP,
  planBoardMoves,
  resolveBoardPosition,
  snapBoardPosition,
  type SnapGuide,
  tidyBoardLayout,
} from "@t3tools/shared/designLayout";
import { useGT } from "gt-react";
import { type PointerEvent as ReactPointerEvent, useEffect, useRef, useState } from "react";

import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { toastManager } from "../ui/toast";
import type { CanvasView } from "./designCanvas.logic";

const DRAG_THRESHOLD_PX = 4;
const SNAP_THRESHOLD_SCREEN_PX = 8;

interface DragPreview {
  readonly boardId: DesignBoardId;
  readonly x: number;
  readonly y: number;
  readonly guides: ReadonlyArray<SnapGuide>;
}

interface PendingMove {
  readonly x: number;
  readonly y: number;
  readonly token: number;
  readonly confirmedUpdatedAt: string | null;
}

const isInteractiveTarget = (target: EventTarget | null): boolean =>
  target !== null &&
  typeof target === "object" &&
  "closest" in target &&
  typeof target.closest === "function" &&
  target.closest("button, a, input, textarea, [role='button']") !== null;

const isPendingReconciled = (board: DesignBoard | undefined, pending: PendingMove): boolean => {
  if (board === undefined) return true;
  if (pending.confirmedUpdatedAt === null) return false;
  return (
    (board.x === pending.x && board.y === pending.y) ||
    board.updatedAt >= pending.confirmedUpdatedAt
  );
};

const prunePendingMoves = (
  pendingMoves: ReadonlyMap<DesignBoardId, PendingMove>,
  boards: ReadonlyArray<DesignBoard>,
): ReadonlyMap<DesignBoardId, PendingMove> => {
  if (pendingMoves.size === 0) return pendingMoves;
  const byId = new Map<DesignBoardId, DesignBoard>();
  for (const board of boards) byId.set(board.id, board);
  let changed = false;
  for (const [boardId, pending] of pendingMoves) {
    if (isPendingReconciled(byId.get(boardId), pending)) {
      changed = true;
      break;
    }
  }
  if (!changed) return pendingMoves;
  const next = new Map<DesignBoardId, PendingMove>();
  for (const [boardId, pending] of pendingMoves) {
    if (!isPendingReconciled(byId.get(boardId), pending)) next.set(boardId, pending);
  }
  return next;
};

export function useDesignBoardLayout(input: {
  readonly threadRef: ScopedThreadRef;
  readonly boards: ReadonlyArray<DesignBoard>;
  readonly canWrite: boolean;
  readonly onDragStart: (view: CanvasView) => void;
}) {
  const { threadRef, boards, canWrite, onDragStart } = input;
  const gt = useGT();
  const moveBoard = useAtomCommand(serverEnvironment.moveDesignBoard, { reportFailure: false });
  const [drag, setDrag] = useState<DragPreview | null>(null);
  const [pendingMoves, setPendingMoves] = useState<ReadonlyMap<DesignBoardId, PendingMove>>(
    () => new Map(),
  );
  const [tidying, setTidying] = useState(false);
  const tokenRef = useRef(0);
  const activeDragCleanupRef = useRef<(() => void) | null>(null);

  const moveErrorTitle = gt`Board not moved`;
  const tidyErrorTitle = gt`Could not tidy up boards`;

  const reportFailure = (title: string, description: string) =>
    toastManager.add({ type: "error", title, description });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- detaches DOM pointer listeners if the canvas unmounts mid-drag
  useEffect(() => () => activeDragCleanupRef.current?.(), []);

  const activePendingMoves = prunePendingMoves(pendingMoves, boards);
  if (activePendingMoves !== pendingMoves) {
    setPendingMoves(activePendingMoves);
  }

  const placed = boards.map((board) => {
    if (drag?.boardId === board.id) return { ...board, x: drag.x, y: drag.y };
    const pending = activePendingMoves.get(board.id);
    return pending === undefined ? board : { ...board, x: pending.x, y: pending.y };
  });

  const hasInFlightMove = [...activePendingMoves.values()].some(
    (pending) => pending.confirmedUpdatedAt === null,
  );
  const tidyTargets = tidyBoardLayout(placed);
  const placedById = new Map(placed.map((board) => [board.id, board]));
  const canTidy =
    placed.length > 1 &&
    !tidying &&
    !hasInFlightMove &&
    drag === null &&
    tidyTargets.some((target) => {
      const board = placedById.get(target.id);
      return board !== undefined && (board.x !== target.x || board.y !== target.y);
    });

  const nextToken = () => {
    tokenRef.current += 1;
    return tokenRef.current;
  };

  const startMove = (
    board: DesignBoard,
    event: ReactPointerEvent<HTMLDivElement>,
    view: CanvasView,
  ) => {
    if (!canWrite || !event.isPrimary || tidying) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    if (isInteractiveTarget(event.target)) return;
    event.stopPropagation();
    activeDragCleanupRef.current?.();

    const pointerId = event.pointerId;
    const target = event.currentTarget;
    const origin = { x: event.clientX, y: event.clientY, view };
    const others = placed.filter((candidate) => candidate.id !== board.id);
    target.setPointerCapture?.(pointerId);

    let started = false;
    let settled = { x: board.x, y: board.y };

    const detach = () => {
      target.removeEventListener("pointermove", onMove);
      target.removeEventListener("pointerup", onUp);
      target.removeEventListener("pointercancel", onCancel);
      if (target.hasPointerCapture?.(pointerId)) {
        target.releasePointerCapture(pointerId);
      }
      if (activeDragCleanupRef.current === cancelActive) {
        activeDragCleanupRef.current = null;
      }
    };

    const cancelActive = () => {
      detach();
      if (started) setDrag(null);
    };

    const onMove = (move: PointerEvent) => {
      if (move.pointerId !== pointerId) return;
      const screenDx = move.clientX - origin.x;
      const screenDy = move.clientY - origin.y;
      if (!started) {
        if (Math.hypot(screenDx, screenDy) < DRAG_THRESHOLD_PX) return;
        started = true;
        onDragStart(origin.view);
      }
      const raw = {
        x: Math.round(board.x + screenDx / origin.view.zoom),
        y: Math.round(board.y + screenDy / origin.view.zoom),
        width: board.width,
        height: board.height,
      };
      const snapped = snapBoardPosition(raw, others, SNAP_THRESHOLD_SCREEN_PX / origin.view.zoom);
      settled = resolveBoardPosition(
        { x: snapped.x, y: snapped.y, width: board.width, height: board.height },
        others,
        MIN_BOARD_GAP,
      );
      const guides = snapBoardPosition(
        { x: settled.x, y: settled.y, width: board.width, height: board.height },
        others,
        0,
      ).guides;
      setDrag({ boardId: board.id, x: settled.x, y: settled.y, guides });
    };

    const onCancel = (cancel: PointerEvent) => {
      if (cancel.pointerId !== pointerId) return;
      cancelActive();
    };

    const onUp = async (up: PointerEvent) => {
      if (up.pointerId !== pointerId) return;
      detach();
      setDrag(null);
      if (!started || (settled.x === board.x && settled.y === board.y)) return;

      const token = nextToken();
      const targetPosition = settled;
      setPendingMoves((current) =>
        new Map(current).set(board.id, {
          x: targetPosition.x,
          y: targetPosition.y,
          token,
          confirmedUpdatedAt: null,
        }),
      );

      const result = await moveBoard({
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          boardId: board.id,
          x: targetPosition.x,
          y: targetPosition.y,
        },
      });
      if (result._tag === "Success") {
        const moved = result.value;
        setPendingMoves((current) => {
          if (current.get(board.id)?.token !== token) return current;
          return new Map(current).set(board.id, {
            x: moved.x,
            y: moved.y,
            token,
            confirmedUpdatedAt: moved.updatedAt,
          });
        });
        return;
      }

      setPendingMoves((current) => {
        if (current.get(board.id)?.token !== token) return current;
        const next = new Map(current);
        next.delete(board.id);
        return next;
      });
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        reportFailure(moveErrorTitle, error instanceof Error ? error.message : String(error));
      }
    };

    activeDragCleanupRef.current = cancelActive;
    target.addEventListener("pointermove", onMove);
    target.addEventListener("pointerup", onUp);
    target.addEventListener("pointercancel", onCancel);
  };

  const tidyBoards = async () => {
    if (!canWrite || tidying || hasInFlightMove || drag !== null) return;
    const targets = tidyBoardLayout(placed);
    const steps = planBoardMoves(placed, targets, MIN_BOARD_GAP);
    if (steps.length === 0) return;

    const token = nextToken();
    const boardById = new Map(placed.map((board) => [board.id, board]));
    setTidying(true);
    setPendingMoves((current) => {
      const next = new Map(current);
      for (const target of targets) {
        const existing = boardById.get(target.id);
        if (existing !== undefined && (existing.x !== target.x || existing.y !== target.y)) {
          next.set(target.id, {
            x: target.x,
            y: target.y,
            token,
            confirmedUpdatedAt: null,
          });
        }
      }
      return next;
    });

    const settledByBoard = new Map<DesignBoardId, DesignBoard>();
    let failure: unknown = null;
    let interrupted = false;
    for (const step of steps) {
      const result = await moveBoard({
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          boardId: step.id,
          x: step.x,
          y: step.y,
        },
      });
      if (result._tag === "Success") {
        settledByBoard.set(step.id, result.value);
        continue;
      }
      if (isAtomCommandInterrupted(result)) {
        interrupted = true;
      } else {
        failure = squashAtomCommandFailure(result);
      }
      break;
    }

    setTidying(false);
    if (failure !== null || interrupted) {
      setPendingMoves((current) => {
        const next = new Map(current);
        for (const [boardId, entry] of current) {
          if (entry.token === token) next.delete(boardId);
        }
        return next;
      });
      if (failure !== null) {
        reportFailure(tidyErrorTitle, failure instanceof Error ? failure.message : String(failure));
      }
      return;
    }

    setPendingMoves((current) => {
      const next = new Map(current);
      for (const [boardId, settled] of settledByBoard) {
        if (next.get(boardId)?.token === token) {
          next.set(boardId, {
            x: settled.x,
            y: settled.y,
            token,
            confirmedUpdatedAt: settled.updatedAt,
          });
        }
      }
      return next;
    });
  };

  return {
    placed,
    guides: drag?.guides ?? [],
    draggingBoardId: drag?.boardId ?? null,
    canTidy,
    tidying,
    startMove,
    tidyBoards,
  };
}
