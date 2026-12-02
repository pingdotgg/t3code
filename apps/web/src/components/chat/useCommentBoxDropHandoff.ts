import { useEffect, useEffectEvent, useRef, type RefObject } from "react";
import { isMacPlatform } from "~/lib/utils";
import { dataTransferHasComposerMention } from "./composerMentionDrag";
import { closestThreadContextDropTarget, THREAD_CONTEXT_DROP_EVENT } from "./threadContextDrag";
import { closestWorkspaceFileDropTarget } from "./workspaceFileDrop";

function composerAcceptsDrop(types: ReadonlyArray<string>): boolean {
  return types.includes("Files") || dataTransferHasComposerMention(types);
}

/**
 * Keeps a composer comment box open while a press outside it may become a drag onto it, and
 * hands threads and files dropped on the box to the composer it belongs to.
 *
 * Returns `deferClose`, which the box's popover calls on a close request; true means the close
 * waits for the press to end.
 */
export function useCommentBoxDropHandoff({
  open,
  boxRef,
  anchorRef,
  close,
  onRestoreFocus,
}: {
  open: boolean;
  boxRef: RefObject<HTMLElement | null>;
  /** An element inside the composer, which the portaled box belongs to. */
  anchorRef: RefObject<HTMLElement | null>;
  /** Saves the comment and closes the box; false while it can't close yet. */
  close: () => boolean;
  onRestoreFocus: (() => void) | undefined;
}) {
  const pressHeldRef = useRef(false);
  const closeOnReleaseRef = useRef(false);
  const settledForDropRef = useRef(false);
  const closeNow = (): boolean => {
    closeOnReleaseRef.current = false;
    return close();
  };
  const onPressEnd = useEffectEvent(() => {
    pressHeldRef.current = false;
    if (closeOnReleaseRef.current) closeNow();
  });
  // The composer rewriting its text under an open box discards the comment, so a drop saves
  // the comment first. A drop on the box itself then goes to the composer.
  const settleBeforeDrop = useEffectEvent((event: Event) => {
    if (settledForDropRef.current || !(event.target instanceof Node)) return;
    const onBox = boxRef.current?.contains(event.target) ?? false;
    const composer = anchorRef.current ? closestThreadContextDropTarget(anchorRef.current) : null;
    // Files dropped anywhere in the chat pane go to the composer too.
    const pane =
      (anchorRef.current ? closestWorkspaceFileDropTarget(anchorRef.current) : null) ?? composer;
    const drag = event instanceof DragEvent ? event : null;
    if (onBox && drag?.dataTransfer && !composerAcceptsDrop(drag.dataTransfer.types)) {
      // Text dragged into the box stays there, so the press that started the drag closes nothing.
      closeOnReleaseRef.current = false;
      return;
    }
    if (!closeNow()) {
      if (onBox || pane?.contains(event.target)) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    settledForDropRef.current = true;
    if (!onBox || !composer) return;
    event.preventDefault();
    event.stopPropagation();
    // Puts the caret after the citation, where a dropped thread lands.
    onRestoreFocus?.();
    composer.dispatchEvent(
      drag
        ? new DragEvent("drop", {
            bubbles: true,
            cancelable: true,
            clientX: drag.clientX,
            clientY: drag.clientY,
            dataTransfer: drag.dataTransfer,
          })
        : new CustomEvent(THREAD_CONTEXT_DROP_EVENT, { detail: (event as CustomEvent).detail }),
    );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks document presses and drops while the comment box is open, which happen outside React's event tree
  useEffect(() => {
    if (!open) return;
    settledForDropRef.current = false;
    const onPressStart = (event: PointerEvent) => {
      if (event.target instanceof Node && boxRef.current?.contains(event.target)) {
        closeOnReleaseRef.current = false;
        return;
      }
      // Control-click opens the context menu on macOS, which can swallow the release.
      if (event.button !== 0 || (event.ctrlKey && isMacPlatform(navigator.platform))) return;
      pressHeldRef.current = true;
    };
    const onPressCancel = () => {
      pressHeldRef.current = false;
    };
    document.addEventListener("pointerdown", onPressStart, true);
    window.addEventListener("pointercancel", onPressCancel);
    window.addEventListener("blur", onPressCancel);
    window.addEventListener("pointerup", onPressEnd);
    window.addEventListener("dragend", onPressEnd);
    window.addEventListener("drop", settleBeforeDrop, true);
    window.addEventListener(THREAD_CONTEXT_DROP_EVENT, settleBeforeDrop, true);
    return () => {
      document.removeEventListener("pointerdown", onPressStart, true);
      window.removeEventListener("pointercancel", onPressCancel);
      window.removeEventListener("blur", onPressCancel);
      window.removeEventListener("pointerup", onPressEnd);
      window.removeEventListener("dragend", onPressEnd);
      window.removeEventListener("drop", settleBeforeDrop, true);
      window.removeEventListener(THREAD_CONTEXT_DROP_EVENT, settleBeforeDrop, true);
      pressHeldRef.current = false;
      closeOnReleaseRef.current = false;
    };
  }, [open, boxRef]);
  return (reason: string): boolean => {
    // Escape after focus left for a held press only cancels the drag; the release saves.
    const heldClose =
      reason === "focus-out" || (reason === "escape-key" && closeOnReleaseRef.current);
    if (!heldClose || !pressHeldRef.current) return false;
    closeOnReleaseRef.current = true;
    return true;
  };
}
