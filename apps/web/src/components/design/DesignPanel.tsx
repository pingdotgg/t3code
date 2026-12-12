import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type DesignBoard,
  type DesignBoardId,
  type DesignSelectedElement,
  type EnvironmentId,
  type PreviewAnnotationPayload,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import {
  GripVerticalIcon,
  LayoutGridIcon,
  MaximizeIcon,
  MinusIcon,
  PenToolIcon,
  PlusIcon,
} from "lucide-react";
import { type CSSProperties, useEffect, useEffectEvent, useRef, useState } from "react";

import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import { type ComposerThreadTarget, useComposerDraftStore } from "~/composerDraftStore";
import { observeResize } from "~/lib/observeResize";
import { cn, randomUUID } from "~/lib/utils";
import { useDesignBoards } from "~/state/design";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { DesignBoardHoverActions } from "./DesignBoardActions";
import { DesignBoardFullscreen } from "./DesignBoardFullscreen";
import { DesignElementActions } from "./DesignElementActions";
import {
  applyWheel,
  boardPointInView,
  type CanvasSize,
  type CanvasView,
  fitView,
  frameRevision,
  gridStep,
  parseDesignBridgeMessage,
  zoomAt,
} from "./designCanvas.logic";
import {
  DESIGN_COMMENT_BOX_WIDTH,
  type DesignFrameEntry,
  type DesignSelection,
  type DesignSurface,
  layoutDesignSelectionOverlays,
  postToDesignFrame,
} from "./designExport.logic";
import { DesignSnapGuides } from "./DesignSnapGuides";
import { useDesignBoardLayout } from "./useDesignBoardLayout";

const LABEL_HEIGHT = 30;
const MIN_LABEL_WIDTH = 128;

const ownRevisionKey = (surface: DesignSurface, boardId: DesignBoardId) => `${surface}:${boardId}`;

export default function DesignPanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly composerDraftTarget: ComposerThreadTarget;
}) {
  const gt = useGT();
  const boards = useDesignBoards(props.threadRef);
  if (boards === null) return null;
  if (boards.length === 0) {
    return (
      <Empty size="compact" className="h-full">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <PenToolIcon />
          </EmptyMedia>
          <EmptyTitle>{gt`No designs yet`}</EmptyTitle>
          <EmptyDescription>
            {gt`Ask the agent to design something, or start a message with /design. Its boards appear here, where you can move them, retype their text and comment on any element.`}
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  return (
    <DesignCanvas
      threadRef={props.threadRef}
      boards={boards}
      composerDraftTarget={props.composerDraftTarget}
    />
  );
}

function DesignCanvas(props: {
  readonly threadRef: ScopedThreadRef;
  readonly boards: ReadonlyArray<DesignBoard>;
  readonly composerDraftTarget: ComposerThreadTarget;
}) {
  const { threadRef, boards } = props;
  const gt = useGT();
  const [size, setSize] = useState<CanvasSize>({ width: 0, height: 0 });
  // Null follows `fitView` until the user pans or zooms, so new boards and resizes stay in view.
  const [view, setView] = useState<CanvasView | null>(null);
  const [panning, setPanning] = useState(false);
  const [selection, setSelection] = useState<DesignSelection | null>(null);
  const [fullscreenBoardId, setFullscreenBoardId] = useState<DesignBoardId | null>(null);
  const [fullscreenSelection, setFullscreenSelection] = useState<DesignSelection | null>(null);
  const [ownRevisions, setOwnRevisions] = useState<ReadonlyMap<string, ReadonlySet<number>>>(
    new Map(),
  );
  const [reloads, setReloads] = useState<ReadonlyMap<DesignBoardId, number>>(new Map());
  const [deleting, setDeleting] = useState<DesignBoard | null>(null);
  const frames = useRef(new Map<Window, DesignFrameEntry>());
  const fullscreenZoom = useRef(1);
  const fullscreenFocusRef = useRef<(() => void) | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const editText = useAtomCommand(serverEnvironment.editDesignText, { reportFailure: false });
  const removeBoard = useAtomCommand(serverEnvironment.removeDesignBoard, { reportFailure: false });
  const canWrite = useAtomValue(
    serverEnvironment.editDesignText.permissionAtom(threadRef.environmentId),
  );
  const { placed, guides, draggingBoardId, canTidy, tidying, startMove, tidyBoards } =
    useDesignBoardLayout({
      threadRef,
      boards,
      canWrite,
      onDragStart: setView,
    });

  const shown = view ?? fitView(placed, size);
  const selectedBoard =
    selection === null ? undefined : placed.find((board) => board.id === selection.boardId);
  const fullscreenBoard =
    fullscreenBoardId === null ? undefined : placed.find((board) => board.id === fullscreenBoardId);

  const frameOf = (boardId: DesignBoardId, surface: DesignSurface = "canvas") => {
    for (const [frame, entry] of frames.current) {
      if (entry.boardId === boardId && entry.surface === surface) return frame;
    }
    return null;
  };

  const markOwn = (
    surface: DesignSurface,
    boardId: DesignBoardId,
    revision: number,
    own: boolean,
  ) =>
    setOwnRevisions((current) => {
      const key = ownRevisionKey(surface, boardId);
      const next = new Set(current.get(key));
      if (own) next.add(revision);
      else next.delete(revision);
      return new Map(current).set(key, next);
    });

  const reportFailure = (title: string, description: string) =>
    toastManager.add({ type: "error", title, description });

  const saveText = async (
    surface: DesignSurface,
    boardId: DesignBoardId,
    revision: number,
    elementId: string,
    text: string,
  ) => {
    markOwn(surface, boardId, revision + 1, true);
    const result = await editText({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, boardId, revision, elementId, text },
    });
    if (result._tag === "Success") {
      postToDesignFrame(frameOf(boardId, surface), {
        type: "revision",
        revision: result.value.revision,
      });
      return;
    }
    markOwn(surface, boardId, revision + 1, false);
    setReloads((current) => new Map(current).set(boardId, (current.get(boardId) ?? 0) + 1));
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    reportFailure(gt`Text not saved`, error instanceof Error ? error.message : String(error));
  };

  const onBridgeMessage = useEffectEvent((event: MessageEvent) => {
    const entry = event.source === null ? undefined : frames.current.get(event.source as Window);
    if (entry === undefined) return;
    const message = parseDesignBridgeMessage(event.data);
    const board = placed.find((candidate) => candidate.id === entry.boardId);
    if (message === null || board === undefined) return;
    switch (message.type) {
      case "ready":
        postToDesignFrame(event.source as Window, {
          type: "zoom",
          zoom: entry.surface === "fullscreen" ? fullscreenZoom.current : shown.zoom,
        });
        return;
      case "wheel":
        if (entry.surface === "fullscreen") return;
        setView(
          applyWheel(
            shown,
            message,
            boardPointInView(shown, board, {
              x: message.clientX,
              y: message.clientY,
            }),
            size,
          ),
        );
        return;
      case "select":
        if (entry.surface === "fullscreen") {
          if (message.element === null) {
            if (fullscreenSelection?.boardId === board.id) setFullscreenSelection(null);
            fullscreenFocusRef.current?.();
            return;
          }
          setFullscreenSelection({
            boardId: board.id,
            element: message.element,
            editing: message.editing,
          });
          return;
        }
        if (message.element === null) {
          if (selection?.boardId === board.id) setSelection(null);
          return;
        }
        if (selection !== null && selection.boardId !== board.id) {
          postToDesignFrame(frameOf(selection.boardId, "canvas"), {
            type: "select",
            elementId: null,
          });
        }
        setSelection({ boardId: board.id, element: message.element, editing: message.editing });
        return;
      case "edit":
        if (canWrite) {
          void saveText(entry.surface, board.id, message.revision, message.elementId, message.text);
        }
        return;
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for the board frames' bridge messages, which arrive on the window
  useEffect(() => {
    const listener = (event: MessageEvent) => onBridgeMessage(event);
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, []);

  const onCanvasWheel = useEffectEvent((event: WheelEvent, box: DOMRect) => {
    const fitted = fitView(placed, size);
    const wheel = {
      deltaX: event.deltaX,
      deltaY: event.deltaY,
      deltaMode: event.deltaMode,
      zoom: event.ctrlKey || event.metaKey,
    };
    setView((current) =>
      applyWheel(
        current ?? fitted,
        wheel,
        { x: event.clientX - box.left, y: event.clientY - box.top },
        { width: box.width, height: box.height },
      ),
    );
  });

  const zoom = shown.zoom;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the board frames the zoom so their element outlines keep one screen width
  useEffect(() => {
    for (const [frame, entry] of frames.current) {
      if (entry.surface === "canvas") postToDesignFrame(frame, { type: "zoom", zoom });
    }
  }, [frames, zoom]);

  const observeCanvas = (element: HTMLDivElement) => {
    canvasRef.current = element;
    const resize = (width: number, height: number) =>
      setSize((current) =>
        current.width === width && current.height === height ? current : { width, height },
      );
    resize(element.clientWidth, element.clientHeight);
    const stopResize = observeResize(element, ([entry]) => {
      if (entry) resize(entry.contentRect.width, entry.contentRect.height);
    });
    return () => {
      stopResize();
      canvasRef.current = null;
    };
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- React's wheel listener is passive, and the canvas must keep the page from scrolling
  useEffect(() => {
    const element = canvasRef.current;
    if (element === null) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      onCanvasWheel(event, element.getBoundingClientRect());
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, []);

  const startPan = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || event.target !== event.currentTarget) return;
    if (selection !== null) {
      postToDesignFrame(frameOf(selection.boardId, "canvas"), { type: "select", elementId: null });
      setSelection(null);
    }
    const origin = { x: event.clientX, y: event.clientY, view: shown };
    event.currentTarget.setPointerCapture(event.pointerId);
    setPanning(true);
    const target = event.currentTarget;
    const onMove = (move: PointerEvent) =>
      setView({
        ...origin.view,
        x: origin.view.x + move.clientX - origin.x,
        y: origin.view.y + move.clientY - origin.y,
      });
    const onUp = () => {
      setPanning(false);
      target.removeEventListener("pointermove", onMove);
      target.removeEventListener("pointerup", onUp);
      target.removeEventListener("pointercancel", onUp);
    };
    target.addEventListener("pointermove", onMove);
    target.addEventListener("pointerup", onUp);
    target.addEventListener("pointercancel", onUp);
  };

  const deleteBoard = async (board: DesignBoard) => {
    if (selection?.boardId === board.id) setSelection(null);
    if (fullscreenBoardId === board.id) {
      setFullscreenBoardId(null);
      setFullscreenSelection(null);
    }
    const result = await removeBoard({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, boardId: board.id },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      reportFailure(gt`Board not deleted`, error instanceof Error ? error.message : String(error));
    }
  };

  const zoomBy = (factor: number) =>
    setView(zoomAt(shown, factor, { x: size.width / 2, y: size.height / 2 }));

  const addComment = (comment: string, surface: DesignSurface = "canvas") => {
    const activeSelection = surface === "fullscreen" ? fullscreenSelection : selection;
    const activeBoard = surface === "fullscreen" ? fullscreenBoard : selectedBoard;
    if (activeSelection === null || activeBoard === undefined) return;
    const now = new Date().toISOString();
    const pageUrl = `k2-design:board/${activeBoard.id}`;
    const pageTitle = `Design board "${activeBoard.title}" (${activeBoard.id})`;
    const annotation: PreviewAnnotationPayload = {
      id: randomUUID(),
      pageUrl,
      pageTitle,
      comment,
      elements: [
        {
          id: activeSelection.element.id,
          element: {
            pageUrl,
            pageTitle,
            tagName: activeSelection.element.tagName,
            selector: null,
            htmlPreview: activeSelection.element.html,
            componentName: null,
            source: null,
            stack: [],
            styles: "",
            pickedAt: now,
          },
          rect: activeSelection.element.rect,
        },
      ],
      regions: [],
      strokes: [],
      styleChanges: [],
      screenshot: null,
      createdAt: now,
    };
    useComposerDraftStore.getState().addPreviewAnnotation(props.composerDraftTarget, annotation);
    postToDesignFrame(frameOf(activeSelection.boardId, surface), {
      type: "select",
      elementId: null,
    });
    if (surface === "fullscreen") setFullscreenSelection(null);
    else setSelection(null);
  };

  const cancelFullscreenSelection = () => {
    if (fullscreenSelection !== null) {
      postToDesignFrame(frameOf(fullscreenSelection.boardId, "fullscreen"), {
        type: "select",
        elementId: null,
      });
      setFullscreenSelection(null);
    }
  };

  const activeSelection =
    selection !== null &&
    !selection.editing &&
    selectedBoard !== undefined &&
    size.width > 0 &&
    size.height > 0
      ? { board: selectedBoard, element: selection.element }
      : null;

  const selectionTopLeft =
    activeSelection === null
      ? null
      : boardPointInView(shown, activeSelection.board, {
          x: activeSelection.element.rect.x,
          y: activeSelection.element.rect.y,
        });

  const selectionLayout =
    activeSelection === null || selectionTopLeft === null
      ? null
      : layoutDesignSelectionOverlays({
          element: {
            left: selectionTopLeft.x,
            top: selectionTopLeft.y,
            width: activeSelection.element.rect.width * shown.zoom,
            height: activeSelection.element.rect.height * shown.zoom,
          },
          viewport: size,
          hasCommentBox: canWrite,
        });

  const dotStep = gridStep(shown.zoom);
  const tidyLabel = gt({ context: "verb, arranges design boards into neat rows" })`Tidy up`;

  return (
    <div
      ref={observeCanvas}
      className={cn(
        "relative size-full touch-none overflow-hidden bg-muted/40 select-none",
        panning || draggingBoardId !== null ? "cursor-grabbing" : "cursor-grab",
      )}
      style={{
        backgroundImage:
          "radial-gradient(circle, color-mix(in srgb, var(--color-muted-foreground) 28%, transparent) 1px, transparent 1px)",
        backgroundSize: `${dotStep}px ${dotStep}px`,
        backgroundPosition: `${shown.x}px ${shown.y}px`,
      }}
      onPointerDown={startPan}
    >
      <div
        className={cn(
          "absolute top-0 left-0 origin-top-left",
          (panning || draggingBoardId !== null) && "pointer-events-none",
        )}
        style={
          {
            transform: `translate(${shown.x}px, ${shown.y}px) scale(${shown.zoom})`,
            "--design-zoom": shown.zoom,
          } as CSSProperties
        }
      >
        {placed.map((board) => (
          <DesignBoardFrame
            key={board.id}
            environmentId={threadRef.environmentId}
            board={board}
            selected={selection?.boardId === board.id}
            ownRevisions={ownRevisions.get(ownRevisionKey("canvas", board.id))}
            reload={reloads.get(board.id) ?? 0}
            locked={!canWrite}
            frames={frames}
            surface="canvas"
          />
        ))}
      </div>
      <DesignSnapGuides guides={guides} view={shown} />
      {placed.map((board) => {
        const corner = boardPointInView(shown, board, { x: 0, y: 0 });
        return (
          <div
            key={board.id}
            className={cn(
              "group absolute flex touch-none items-center gap-1 px-0.5 pb-0.5 text-muted-foreground text-xs",
              canWrite &&
                (draggingBoardId === board.id
                  ? "cursor-grabbing text-foreground"
                  : "cursor-grab hover:text-foreground"),
              selection?.boardId === board.id && "text-foreground",
            )}
            style={{
              left: corner.x,
              top: corner.y - LABEL_HEIGHT,
              height: LABEL_HEIGHT,
              width: Math.max(board.width * shown.zoom, MIN_LABEL_WIDTH),
            }}
            onPointerDown={(event) => startMove(board, event, shown)}
          >
            {canWrite ? (
              <GripVerticalIcon
                className={cn(
                  "size-3 shrink-0 transition-opacity",
                  draggingBoardId === board.id
                    ? "opacity-100"
                    : "opacity-45 group-hover:opacity-90",
                )}
                aria-hidden="true"
              />
            ) : null}
            <SharedTooltipTrigger render={<span className="truncate" />} label={board.title}>
              {board.title}
            </SharedTooltipTrigger>
            <span
              className="absolute end-0 bottom-0.5 flex cursor-default items-center gap-1 rounded-lg bg-background p-0.5 opacity-0 group-hover:opacity-100 has-focus-visible:opacity-100 has-data-popup-open:opacity-100"
              onPointerDown={(event) => event.stopPropagation()}
            >
              <DesignBoardHoverActions
                environmentId={threadRef.environmentId}
                board={board}
                canWrite={canWrite}
                onFullscreen={() => {
                  setFullscreenSelection(null);
                  setFullscreenBoardId(board.id);
                }}
                onDelete={() => setDeleting(board)}
              />
            </span>
          </div>
        );
      })}
      {activeSelection !== null && selectionLayout !== null ? (
        <DesignElementActions
          environmentId={threadRef.environmentId}
          board={activeSelection.board}
          element={activeSelection.element}
          left={selectionLayout.actions.left}
          top={selectionLayout.actions.top}
        />
      ) : null}
      {activeSelection !== null && selectionLayout !== null && selectionLayout.comment !== null ? (
        <DesignCommentBox
          key={`${activeSelection.board.id}:${activeSelection.element.id}`}
          element={activeSelection.element}
          left={selectionLayout.comment.left}
          top={selectionLayout.comment.top}
          onSubmit={addComment}
          onCancel={() => {
            postToDesignFrame(frameOf(activeSelection.board.id, "canvas"), {
              type: "select",
              elementId: null,
            });
            setSelection(null);
          }}
        />
      ) : null}
      <div
        className="absolute end-3 bottom-3 flex items-center gap-0.5 rounded-lg border bg-popover p-0.5 shadow-sm"
        onPointerDown={(event) => event.stopPropagation()}
      >
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Zoom out`}
          onClick={() => zoomBy(1 / 1.25)}
        >
          <MinusIcon />
        </Button>
        <span className="w-10 text-center text-muted-foreground text-xs tabular-nums">
          {Math.round(shown.zoom * 100)}%
        </span>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Zoom in`}
          onClick={() => zoomBy(1.25)}
        >
          <PlusIcon />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Fit all boards`}
          onClick={() => setView(null)}
        >
          <MaximizeIcon />
        </Button>
        {canWrite ? (
          <SharedTooltipTrigger
            label={tidyLabel}
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={tidyLabel}
                disabled={!canTidy || tidying}
                onClick={() => void tidyBoards()}
              />
            }
          >
            <LayoutGridIcon />
          </SharedTooltipTrigger>
        ) : null}
      </div>
      <DeleteBoardDialog
        board={deleting}
        onClose={() => setDeleting(null)}
        onDelete={deleteBoard}
      />
      {fullscreenBoard !== undefined ? (
        <DesignBoardFullscreen
          environmentId={threadRef.environmentId}
          boards={placed}
          board={fullscreenBoard}
          selection={fullscreenSelection}
          canWrite={canWrite}
          frames={frames}
          zoomRef={fullscreenZoom}
          focusRef={fullscreenFocusRef}
          frame={
            <DesignBoardFrame
              key={fullscreenBoard.id}
              environmentId={threadRef.environmentId}
              board={fullscreenBoard}
              selected={fullscreenSelection !== null}
              ownRevisions={ownRevisions.get(ownRevisionKey("fullscreen", fullscreenBoard.id))}
              reload={reloads.get(fullscreenBoard.id) ?? 0}
              locked={!canWrite}
              frames={frames}
              surface="fullscreen"
            />
          }
          commentBox={
            fullscreenSelection !== null && !fullscreenSelection.editing && canWrite ? (
              <DesignCommentBox
                key={`${fullscreenSelection.boardId}:${fullscreenSelection.element.id}`}
                element={fullscreenSelection.element}
                left={0}
                top={0}
                onSubmit={(comment) => {
                  addComment(comment, "fullscreen");
                  fullscreenFocusRef.current?.();
                }}
                onCancel={() => {
                  cancelFullscreenSelection();
                  fullscreenFocusRef.current?.();
                }}
              />
            ) : null
          }
          onSelectBoard={(nextBoardId) => {
            setFullscreenSelection(null);
            setFullscreenBoardId(nextBoardId);
          }}
          onCancelSelection={cancelFullscreenSelection}
          onClose={() => {
            setFullscreenSelection(null);
            setFullscreenBoardId(null);
          }}
        />
      ) : null}
    </div>
  );
}

function DeleteBoardDialog(props: {
  readonly board: DesignBoard | null;
  readonly onClose: () => void;
  readonly onDelete: (board: DesignBoard) => void;
}) {
  const gt = useGT();
  const { board } = props;
  return (
    <AlertDialog
      open={board !== null}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{gt`Delete this board?`}</AlertDialogTitle>
          <AlertDialogDescription>
            {gt`"${{ title: board?.title ?? "" }}" and your text edits on it will be gone. The agent can draw it again if you ask.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>{gt`Cancel`}</AlertDialogClose>
          <Button
            variant="destructive"
            onClick={() => {
              if (board !== null) props.onDelete(board);
              props.onClose();
            }}
          >
            {gt`Delete board`}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

interface FrameDocument {
  readonly key: string;
  readonly src: string;
}

function DesignBoardFrame(props: {
  readonly environmentId: EnvironmentId;
  readonly board: DesignBoard;
  readonly selected: boolean;
  readonly ownRevisions: ReadonlySet<number> | undefined;
  readonly reload: number;
  readonly locked: boolean;
  readonly frames: React.RefObject<Map<Window, DesignFrameEntry>>;
  readonly surface: DesignSurface;
}) {
  const { board } = props;
  const assetUrl = useLongLivedAssetUrl(props.environmentId, {
    _tag: "design-board",
    threadId: board.threadId,
    boardId: board.id,
  });
  const [documents, setDocuments] = useState<{
    readonly revision: number;
    readonly reload: number;
    readonly locked: boolean;
    readonly shown: FrameDocument | null;
    readonly pending: FrameDocument | null;
  }>({
    revision: board.revision,
    reload: props.reload,
    locked: props.locked,
    shown: null,
    pending: null,
  });
  const revision = frameRevision({
    loaded: documents.revision,
    current: board.revision,
    own: props.ownRevisions ?? new Set(),
  });
  const stale =
    documents.shown === null && documents.pending === null
      ? true
      : revision !== documents.revision ||
        props.reload !== documents.reload ||
        props.locked !== documents.locked;
  if (stale && assetUrl._tag === "Success") {
    const url = new URL(assetUrl.url);
    url.searchParams.set("r", String(revision));
    if (props.reload > 0) url.searchParams.set("n", String(props.reload));
    if (props.locked) url.searchParams.set("ro", "1");
    setDocuments({
      revision,
      reload: props.reload,
      locked: props.locked,
      shown: documents.shown,
      pending: { key: `${revision}:${props.reload}:${props.locked}`, src: url.href },
    });
  }

  const { frames, surface } = props;
  const register = (frame: HTMLIFrameElement) => {
    const window = frame.contentWindow;
    if (window === null) return;
    frames.current.set(window, { boardId: board.id, surface });
    return () => {
      frames.current.delete(window);
    };
  };
  // The previous revision stays on screen until the next one has loaded.
  const promote = (document: FrameDocument) =>
    setDocuments((current) =>
      current.pending?.key === document.key
        ? { ...current, shown: document, pending: null }
        : current,
    );

  return (
    <div
      className="absolute overflow-hidden bg-white"
      style={{
        left: board.x,
        top: board.y,
        width: board.width,
        height: board.height,
        // Divided by the zoom so the outline keeps its screen width at any zoom.
        boxShadow: props.selected
          ? "0 0 0 calc(2px / var(--design-zoom)) var(--color-primary)"
          : "0 0 0 calc(1px / var(--design-zoom)) var(--color-border), 0 calc(4px / var(--design-zoom)) calc(16px / var(--design-zoom)) rgb(0 0 0 / 0.16)",
      }}
    >
      {[documents.shown, documents.pending].map((document) =>
        document === null ? null : (
          <iframe
            key={document.key}
            ref={register}
            src={document.src}
            onLoad={() => promote(document)}
            title={board.title}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            className={cn(
              "absolute inset-0 size-full border-0",
              document === documents.pending &&
                documents.shown !== null &&
                "pointer-events-none opacity-0",
            )}
          />
        ),
      )}
    </div>
  );
}

function DesignCommentBox(props: {
  readonly element: DesignSelectedElement;
  readonly left: number;
  readonly top: number;
  readonly onSubmit: (comment: string) => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const [comment, setComment] = useState("");
  const submit = () => {
    if (comment.trim() !== "") props.onSubmit(comment.trim());
  };
  return (
    <div
      className="absolute flex cursor-default flex-col gap-2 rounded-lg border bg-popover p-2 shadow-lg"
      style={{ left: props.left, top: props.top, width: DESIGN_COMMENT_BOX_WIDTH }}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div className="truncate text-muted-foreground text-xs">
        <span className="font-mono">{props.element.tagName}</span>
        {props.element.text === "" ? null : ` · ${props.element.text}`}
      </div>
      <Textarea
        size="sm"
        value={comment}
        placeholder={gt`What should change here?`}
        onChange={(event) => setComment(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            submit();
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            props.onCancel();
          }
        }}
      />
      <div className="flex justify-end gap-1">
        <Button size="xs" variant="ghost" onClick={props.onCancel}>
          {gt`Cancel`}
        </Button>
        <Button size="xs" disabled={comment.trim() === ""} onClick={submit}>
          {gt`Add to message`}
        </Button>
      </div>
    </div>
  );
}
