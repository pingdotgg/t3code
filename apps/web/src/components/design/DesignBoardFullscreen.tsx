import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import type { DesignBoard, DesignBoardId, EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronLeftIcon, ChevronRightIcon, CopyIcon, ImageDownIcon, XIcon } from "lucide-react";
import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";

import { isContextMenuOpen } from "~/contextMenuFallback";
import { isEditableFocused } from "~/lib/editableFocus";
import { observeResize } from "~/lib/observeResize";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { useNativeTitlebarHeight } from "~/lib/windowControlsOverlay";
import { Button } from "../ui/button";
import { DialogBackdrop } from "../ui/dialog";
import { closeOpenPopups } from "../ui/open-popups";
import { usePortalContainer } from "../ui/portal-container";
import { Separator } from "../ui/separator";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { useDesignBoardExport } from "./DesignBoardActions";
import { DesignElementActions } from "./DesignElementActions";
import { gridStep } from "./designCanvas.logic";
import {
  type DesignFrameEntry,
  type DesignSelection,
  fitBoardInViewport,
  layoutDesignSelectionOverlays,
  postToDesignFrame,
  stepBoardId,
} from "./designExport.logic";

export function DesignBoardFullscreen(props: {
  readonly environmentId: EnvironmentId;
  readonly boards: ReadonlyArray<DesignBoard>;
  readonly board: DesignBoard;
  readonly selection: DesignSelection | null;
  readonly canWrite: boolean;
  readonly frames: RefObject<Map<Window, DesignFrameEntry>>;
  readonly zoomRef: RefObject<number>;
  readonly focusRef: RefObject<(() => void) | null>;
  readonly frame: ReactNode;
  readonly commentBox: ReactNode;
  readonly onSelectBoard: (boardId: DesignBoardId) => void;
  readonly onCancelSelection: () => void;
  readonly onClose: () => void;
}) {
  const { board, boards, frames, zoomRef, focusRef } = props;
  const gt = useGT();
  const ownerWindow = useOwnerWindow();
  const portalContainer = usePortalContainer();
  const nativeTitlebarHeight = useNativeTitlebarHeight();
  const popupRef = useRef<HTMLDivElement>(null);
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [returnFocus] = useState(() =>
    ownerWindow.document.activeElement instanceof HTMLElement
      ? ownerWindow.document.activeElement
      : null,
  );
  const { busy, copySupported, copyUnavailableReason, savePng, copyPng } = useDesignBoardExport(
    props.environmentId,
    board,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismisses any hover menu or tooltip that opened full screen
  useEffect(closeOpenPopups, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- exposes a focus callback so bridge deselection returns focus for Esc and arrows
  useEffect(() => {
    focusRef.current = () => popupRef.current?.focus({ preventScroll: true });
    return () => {
      focusRef.current = null;
    };
  }, [focusRef]);

  const observeStage = (element: HTMLDivElement) => {
    const resize = (width: number, height: number) =>
      setStageSize((current) =>
        current.width === width && current.height === height ? current : { width, height },
      );
    resize(element.clientWidth, element.clientHeight);
    return observeResize(element, ([entry]) => {
      if (entry) resize(entry.contentRect.width, entry.contentRect.height);
    });
  };

  const fit = fitBoardInViewport(board, stageSize);
  const scale = fit.scale;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sends the fitted scale to the fullscreen frame so outlines stay one screen pixel wide
  useEffect(() => {
    zoomRef.current = scale;
    for (const [frame, entry] of frames.current) {
      if (entry.surface === "fullscreen") postToDesignFrame(frame, { type: "zoom", zoom: scale });
    }
  }, [frames, zoomRef, scale]);

  const close = (restoreKeyboardFocus: boolean) => {
    flushSync(props.onClose);
    if (restoreKeyboardFocus && returnFocus?.isConnected) {
      returnFocus.focus({ preventScroll: true });
    }
  };

  const boardIndex = boards.findIndex((candidate) => candidate.id === board.id);
  const canStep = boards.length > 1;
  const step = (delta: -1 | 1) => {
    const nextId = stepBoardId(boards, board.id, delta);
    if (nextId !== null && nextId !== board.id) props.onSelectBoard(nextId);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      event.defaultPrevented ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey ||
      isContextMenuOpen() ||
      isEditableFocused(event.target) ||
      props.selection?.editing ||
      !canStep
    ) {
      return;
    }
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      event.stopPropagation();
      step(-1);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      event.stopPropagation();
      step(1);
    }
  };

  const activeSelection =
    props.selection !== null &&
    props.selection.boardId === board.id &&
    !props.selection.editing &&
    stageSize.width > 0 &&
    stageSize.height > 0
      ? props.selection
      : null;
  const selectionLayout =
    activeSelection === null
      ? null
      : layoutDesignSelectionOverlays({
          element: {
            left: fit.x + activeSelection.element.rect.x * fit.scale,
            top: fit.y + activeSelection.element.rect.y * fit.scale,
            width: activeSelection.element.rect.width * fit.scale,
            height: activeSelection.element.rect.height * fit.scale,
          },
          viewport: stageSize,
          hasCommentBox: props.canWrite && props.commentBox !== null,
        });
  const dotStep = gridStep(fit.scale);

  const previousLabel = gt`Previous board`;
  const nextLabel = gt`Next board`;
  const copyTooltip = copySupported ? gt`Copy board as PNG` : copyUnavailableReason;
  const saveTooltip = gt`Save board as PNG`;
  const closeLabel = gt({ context: "button, closes full-screen board view" })`Close`;

  return (
    <DialogPrimitive.Root
      open
      disablePointerDismissal
      onOpenChange={(open, eventDetails) => {
        if (open) return;
        const isEscape = eventDetails.reason === "escape-key";
        if (isEscape) {
          const keyEvent = eventDetails.event;
          if (
            keyEvent.repeat ||
            keyEvent.defaultPrevented ||
            keyEvent.isComposing ||
            keyEvent.keyCode === 229 ||
            isContextMenuOpen()
          ) {
            eventDetails.cancel();
            return;
          }
          if (props.selection !== null) {
            eventDetails.cancel();
            if (!props.selection.editing) {
              props.onCancelSelection();
              popupRef.current?.focus({ preventScroll: true });
            }
            return;
          }
          keyEvent.preventDefault();
          keyEvent.stopPropagation();
        }
        close(isEscape);
      }}
    >
      <DialogPrimitive.Portal container={portalContainer}>
        <DialogBackdrop className="z-[60]" variant="media" />
        <DialogPrimitive.Viewport className="fixed inset-0 z-[60] flex [-webkit-app-region:no-drag]">
          <DialogPrimitive.Popup
            ref={popupRef}
            tabIndex={-1}
            initialFocus={popupRef}
            data-slot="dialog-popup"
            className="relative flex size-full min-h-0 min-w-0 flex-col bg-background text-foreground outline-none [-webkit-app-region:no-drag]"
            style={
              nativeTitlebarHeight > 0
                ? ({ paddingTop: `${nativeTitlebarHeight}px` } as CSSProperties)
                : undefined
            }
            onKeyDown={handleKeyDown}
          >
            {nativeTitlebarHeight > 0 ? (
              <div
                aria-hidden
                className="absolute inset-x-0 top-0 [-webkit-app-region:drag]"
                style={{ height: `${nativeTitlebarHeight}px` }}
              />
            ) : null}
            <header className="flex shrink-0 items-center justify-between gap-2 border-b bg-background/95 px-3 py-2">
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <SharedTooltipTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={previousLabel}
                      disabled={!canStep}
                      onClick={() => step(-1)}
                    />
                  }
                  label={gt`Previous board (←)`}
                >
                  <ChevronLeftIcon />
                </SharedTooltipTrigger>
                <SharedTooltipTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={nextLabel}
                      disabled={!canStep}
                      onClick={() => step(1)}
                    />
                  }
                  label={gt`Next board (→)`}
                >
                  <ChevronRightIcon />
                </SharedTooltipTrigger>
                {canStep && boardIndex >= 0 ? (
                  <span className="shrink-0 px-1 text-muted-foreground text-xs tabular-nums">
                    {boardIndex + 1} / {boards.length}
                  </span>
                ) : null}
                <DialogPrimitive.Title className="min-w-0 truncate font-medium text-sm">
                  {board.title}
                </DialogPrimitive.Title>
                <span className="hidden shrink-0 text-muted-foreground text-xs tabular-nums md:inline">
                  {board.width} × {board.height}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <SharedTooltipTrigger
                  render={
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label={gt`Copy PNG`}
                      aria-disabled={busy !== null || !copySupported || undefined}
                      onClick={copySupported && busy === null ? copyPng : undefined}
                    />
                  }
                  label={copyTooltip}
                >
                  {busy === "copy-png" ? <Spinner /> : <CopyIcon />}
                  <span className="hidden sm:inline">{gt`Copy PNG`}</span>
                </SharedTooltipTrigger>
                <SharedTooltipTrigger
                  render={
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label={gt`Save PNG`}
                      disabled={busy !== null}
                      onClick={savePng}
                    />
                  }
                  label={saveTooltip}
                >
                  {busy === "save-png" ? <Spinner /> : <ImageDownIcon />}
                  <span className="hidden sm:inline">{gt`Save PNG`}</span>
                </SharedTooltipTrigger>
                <Separator orientation="vertical" className="mx-1 h-4" />
                <SharedTooltipTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={closeLabel}
                      onClick={() => close(false)}
                    />
                  }
                  label={gt`Close (Esc)`}
                >
                  <XIcon />
                </SharedTooltipTrigger>
              </div>
            </header>
            <div
              ref={observeStage}
              className="relative min-h-0 flex-1 overflow-hidden bg-muted/40 select-none"
              style={{
                backgroundImage:
                  "radial-gradient(circle, color-mix(in srgb, var(--color-muted-foreground) 28%, transparent) 1px, transparent 1px)",
                backgroundSize: `${dotStep}px ${dotStep}px`,
                backgroundPosition: `${fit.x}px ${fit.y}px`,
              }}
              onPointerDown={(event) => {
                if (event.target !== event.currentTarget) return;
                if (props.selection !== null) props.onCancelSelection();
                popupRef.current?.focus({ preventScroll: true });
              }}
            >
              {stageSize.width > 0 && stageSize.height > 0 ? (
                <div
                  className="absolute top-0 left-0 origin-top-left"
                  style={
                    {
                      transform: `translate(${fit.x - board.x * fit.scale}px, ${fit.y - board.y * fit.scale}px) scale(${fit.scale})`,
                      "--design-zoom": fit.scale,
                    } as CSSProperties
                  }
                >
                  {props.frame}
                </div>
              ) : null}
              {activeSelection !== null && selectionLayout !== null ? (
                <DesignElementActions
                  environmentId={props.environmentId}
                  board={board}
                  element={activeSelection.element}
                  left={selectionLayout.actions.left}
                  top={selectionLayout.actions.top}
                />
              ) : null}
              {selectionLayout !== null && selectionLayout.comment !== null ? (
                <div
                  className="absolute"
                  style={{
                    left: selectionLayout.comment.left,
                    top: selectionLayout.comment.top,
                  }}
                >
                  {props.commentBox}
                </div>
              ) : null}
            </div>
          </DialogPrimitive.Popup>
        </DialogPrimitive.Viewport>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
