import { type PointerEvent as ReactPointerEvent } from "react";
import { flushSync } from "react-dom";
import { type SensorProps } from "@dnd-kit/core";
import { getOwnerDocument, getWindow } from "@dnd-kit/utilities";
import { isPressMove } from "../lib/pressPointer";

type Options = {
  distance: number;
  /** The handle is `touch-none`: the browser never scrolls with a finger that starts there. */
  touchNone?: boolean;
  /**
   * Start only on a second move in a row past `distance`. In macOS fullscreen on a second display,
   * Electron follows a press near the top edge with one move far from the pointer (electron#55100).
   */
  ignoreLoneMove?: boolean;
  onAttach: (sensor: SidebarPointerSensor) => void;
  onFinish: (started: boolean) => void;
  /** Return true to claim the move and hide this position from sorting. */
  onMove?: (point: { x: number; y: number }) => boolean;
  /**
   * Return true to consume the release and cancel sorting. A promise holds the drag as it is until
   * it settles, for a release that only another window can confirm.
   */
  onDrop?: (point: { x: number; y: number }, release: PointerEvent) => boolean | Promise<boolean>;
  commitReleasePosition?: boolean;
};

// A browser that scrolls with a finger takes it over after about 15px and cancels the pointer. Safari
// can send two more moves before that, also when the page was busy, so a drag waits for a few more.
const TOUCH_SLOP = 16;
const TOUCH_MOVES_BEFORE_DRAG = 4;

export class SidebarPointerSensor {
  static activators = [
    {
      eventName: "onPointerDown" as const,
      handler: ({ nativeEvent }: ReactPointerEvent) =>
        nativeEvent.isPrimary && nativeEvent.button === 0,
    },
  ];
  autoScrollEnabled = true;
  private phase: "pending" | "dragging" | "releasing" | "finished" = "pending";
  private movesPastSlop = 0;
  private movesPastDistance = 0;
  private readonly pointer: PointerEvent;
  private readonly document: Document;
  private readonly window: Window;

  constructor(private readonly props: Omit<SensorProps<Options>, "activeNode" | "context">) {
    this.pointer = props.event as PointerEvent;
    this.document = getOwnerDocument(this.pointer.target);
    this.window = getWindow(this.pointer.target);
    this.document.addEventListener("pointermove", this.move, { passive: false, capture: true });
    this.document.addEventListener("pointerup", this.end, { capture: true });
    this.document.addEventListener("pointercancel", this.pointerCancel, { capture: true });
    this.document.addEventListener("keydown", this.keydown, { capture: true });
    this.document.addEventListener("visibilitychange", this.visibilityChange);
    this.window.addEventListener("blur", this.cancel);
    this.window.addEventListener("pagehide", this.cancel);
    this.window.addEventListener("resize", this.cancel);
    this.document.addEventListener("dragstart", this.preventDefault);
    this.document.addEventListener("contextmenu", this.preventDefault);
    props.options.onAttach(this);
    props.onPending(props.active, { distance: props.options.distance }, this.coordinates());
  }

  private coordinates = () => ({ x: this.pointer.clientX, y: this.pointer.clientY });
  private preventDefault = (event: Event) => event.preventDefault();
  private clearClickSuppression = () => {
    this.document.removeEventListener("click", this.suppressClick, { capture: true });
    this.document.removeEventListener("pointerdown", this.clearClickSuppression, { capture: true });
  };
  private suppressClick = (event: MouseEvent) => {
    // Keyboard and assistive clicks have no click count; only the gesture's own click is dropped.
    if (event.detail === 0) return;
    event.stopPropagation();
    this.clearClickSuppression();
  };
  private clearSelection = () => this.document.getSelection()?.removeAllRanges();

  private move = (event: PointerEvent) => {
    if (this.phase === "finished" || this.phase === "releasing") return;
    if (!isPressMove(this.pointer, event)) return;
    const coordinates = { x: event.clientX, y: event.clientY };
    // Desktop can report release on the final move. A missed release must not apply a sweep.
    if ((event.buttons & 1) === 0) {
      if (this.phase === "pending" || this.props.options.commitReleasePosition)
        return this.end(event);
      void this.props.options.onDrop?.(coordinates, event);
      return this.cancel();
    }
    if (this.phase === "pending") {
      const offset = {
        x: event.clientX - this.pointer.clientX,
        y: event.clientY - this.pointer.clientY,
      };
      const distance = Math.hypot(offset.x, offset.y);
      this.movesPastDistance =
        distance > this.props.options.distance ? this.movesPastDistance + 1 : 0;
      const starts =
        this.pointer.pointerType === "touch" && !this.props.options.touchNone
          ? distance > TOUCH_SLOP && ++this.movesPastSlop > TOUCH_MOVES_BEFORE_DRAG
          : this.movesPastDistance > (this.props.options.ignoreLoneMove ? 1 : 0);
      if (!starts) {
        this.props.onPending(
          this.props.active,
          { distance: this.props.options.distance },
          this.coordinates(),
          offset,
        );
        return;
      }
      this.phase = "dragging";
      this.document.addEventListener("click", this.suppressClick, { capture: true });
      this.document.addEventListener("selectionchange", this.clearSelection);
      this.clearSelection();
      this.props.onStart(this.coordinates());
    }
    if (this.phase === "dragging") {
      if (event.cancelable) event.preventDefault();
      if (this.props.options.onMove?.(coordinates) === true) return;
      this.props.onMove(coordinates);
    }
  };

  private end = (event: PointerEvent) => {
    if (event.pointerId !== this.pointer.pointerId) return;
    if (this.phase === "releasing") return;
    if (this.phase === "dragging") {
      const point = { x: event.clientX, y: event.clientY };
      const dropped = this.props.options.onDrop?.(point, event);
      if (typeof dropped === "object") {
        this.phase = "releasing";
        void dropped.then((consumed) => {
          if (this.phase !== "releasing") return;
          if (consumed) this.cancel();
          else this.commit(point);
        });
        return;
      }
      if (dropped) return this.cancel();
      return this.commit(point);
    }
    this.finish(false);
  };
  private commit(point: { x: number; y: number }) {
    // A fast release can beat React's last pointermove commit. Measure the release before dnd-kit ends.
    if (this.props.options.commitReleasePosition) flushSync(() => this.props.onMove(point));
    this.finish(false);
  }
  private pointerCancel = (event: PointerEvent) => {
    if (event.pointerId === this.pointer.pointerId) this.cancel();
  };
  private keydown = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    // A cancelled drag claims the key so page-level Escape handlers leave it alone.
    if (this.phase === "dragging") event.preventDefault();
    this.cancel();
  };
  private visibilityChange = () => {
    if (this.document.hidden) this.cancel();
  };
  cancel = () => this.finish(true);

  private finish(cancelled: boolean) {
    if (this.phase === "finished") return;
    const aborted = this.phase === "pending";
    this.phase = "finished";
    this.document.removeEventListener("pointermove", this.move, { capture: true });
    this.document.removeEventListener("pointerup", this.end, { capture: true });
    this.document.removeEventListener("pointercancel", this.pointerCancel, { capture: true });
    this.document.removeEventListener("keydown", this.keydown, { capture: true });
    this.document.removeEventListener("visibilitychange", this.visibilityChange);
    this.window.removeEventListener("blur", this.cancel);
    this.window.removeEventListener("pagehide", this.cancel);
    this.window.removeEventListener("resize", this.cancel);
    this.document.removeEventListener("dragstart", this.preventDefault);
    this.document.removeEventListener("contextmenu", this.preventDefault);
    this.document.removeEventListener("selectionchange", this.clearSelection);
    // Suppress the eventual click after cancellation; a fresh pointerdown clears suppression after
    // out-of-document release.
    if (!aborted || cancelled) {
      this.document.addEventListener("click", this.suppressClick, { capture: true });
      this.document.addEventListener("pointerdown", this.clearClickSuppression, { capture: true });
    }
    try {
      // Release the preview before dnd-kit clears transforms; end/cancel events may be omitted before first
      // layout.
      this.props.options.onFinish(!aborted);
    } finally {
      if (aborted) this.props.onAbort(this.props.active);
      if (cancelled) this.props.onCancel();
      else this.props.onEnd();
    }
  }
}
