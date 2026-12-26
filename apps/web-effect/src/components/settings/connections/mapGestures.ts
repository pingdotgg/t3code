import * as Mount from "effect/ui/Mount";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { isPressMove } from "../../../lib/pressPointer.ts";

/** What a gesture on the environments map asks for; the map's model applies it. */
export type MapGesture =
  | { readonly _tag: "Panned"; readonly x: number; readonly y: number }
  | { readonly _tag: "Zoomed"; readonly factor: number }
  | { readonly _tag: "Boxed"; readonly ids: ReadonlyArray<string> }
  | { readonly _tag: "TappedEmpty" };

/** Marks an element the map's gestures leave alone, such as a machine card. */
export const MAP_ITEM_ATTRIBUTE = "data-map-item";
/** The element that moves while a pan drags; its transform is written directly until release. */
export const MAP_PAN_ATTRIBUTE = "data-map-pan";

const DRAG_THRESHOLD = 4;

const intersects = (a: DOMRect, b: DOMRect) =>
  a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

/**
 * apps/web's EnvironmentsMap gestures on its canvas: drag empty space to pan, Shift-drag to box
 * select cards, and pinch or Ctrl/Cmd + wheel to zoom (plain scrolling stays the page's). The pan
 * is written to the canvas's style while dragging, so the component re-renders once, on release.
 */
export const TrackMapGestures = Mount.makeStream(
  "TrackMapGestures",
  { args: { panX: Schema.Number, panY: Schema.Number } },
  (canvas: HTMLElement, initial, changes) =>
    Stream.callback<MapGesture>((queue) =>
      Effect.gen(function* () {
        let pan = { x: initial.panX, y: initial.panY };
        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            pan = { x: next.panX, y: next.panY };
          }),
        ).pipe(Effect.forkScoped);
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            let drag: {
              readonly pointerId: number;
              readonly pointerType: string;
              readonly mode: "pan" | "box";
              readonly x: number;
              readonly y: number;
              moved: boolean;
              box: HTMLDivElement | null;
            } | null = null;
            const panLayer = () => canvas.querySelector<HTMLElement>(`[${MAP_PAN_ATTRIBUTE}]`);
            const boxRect = (current: NonNullable<typeof drag>, event: PointerEvent) =>
              new DOMRect(
                Math.min(current.x, event.clientX),
                Math.min(current.y, event.clientY),
                Math.abs(event.clientX - current.x),
                Math.abs(event.clientY - current.y),
              );
            const onDown = (event: PointerEvent) => {
              // One pointer owns a drag: a second finger neither restarts it nor ends it.
              if (event.button !== 0 || drag !== null) return;
              if ((event.target as Element).closest(`[${MAP_ITEM_ATTRIBUTE}]`)) return;
              drag = {
                pointerId: event.pointerId,
                pointerType: event.pointerType,
                mode: event.shiftKey ? "box" : "pan",
                x: event.clientX,
                y: event.clientY,
                moved: false,
                box: null,
              };
              canvas.setPointerCapture(event.pointerId);
            };
            const onMove = (event: PointerEvent) => {
              const current = drag;
              if (current === null || !isPressMove(current, event)) return;
              const dx = event.clientX - current.x;
              const dy = event.clientY - current.y;
              if (!current.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
              current.moved = true;
              if (current.mode === "box") {
                const bounds = canvas.getBoundingClientRect();
                const rect = boxRect(current, event);
                const box = current.box ?? document.createElement("div");
                if (current.box === null) {
                  box.className =
                    "pointer-events-none absolute z-10 rounded-sm border border-primary/60 bg-primary/10";
                  canvas.append(box);
                  current.box = box;
                }
                box.style.left = `${rect.left - bounds.left}px`;
                box.style.top = `${rect.top - bounds.top}px`;
                box.style.width = `${rect.width}px`;
                box.style.height = `${rect.height}px`;
                return;
              }
              canvas.dataset.dragging = "true";
              const layer = panLayer();
              if (layer !== null) layer.style.translate = `${pan.x + dx}px ${pan.y + dy}px`;
            };
            const end = (event: PointerEvent, cancelled: boolean) => {
              const current = drag;
              if (current === null || current.pointerId !== event.pointerId) return;
              drag = null;
              delete canvas.dataset.dragging;
              current.box?.remove();
              if (cancelled) {
                const layer = panLayer();
                if (layer !== null) layer.style.translate = `${pan.x}px ${pan.y}px`;
                return;
              }
              if (!current.moved) {
                if (current.mode === "pan") Queue.offerUnsafe(queue, { _tag: "TappedEmpty" });
                return;
              }
              if (current.mode === "box") {
                const rect = boxRect(current, event);
                const ids = [...canvas.querySelectorAll<HTMLElement>(`[${MAP_ITEM_ATTRIBUTE}]`)]
                  .filter((node) => intersects(rect, node.getBoundingClientRect()))
                  .map((node) => node.getAttribute(MAP_ITEM_ATTRIBUTE) ?? "")
                  .filter((id) => id !== "");
                Queue.offerUnsafe(queue, { _tag: "Boxed", ids });
                return;
              }
              Queue.offerUnsafe(queue, {
                _tag: "Panned",
                x: pan.x + event.clientX - current.x,
                y: pan.y + event.clientY - current.y,
              });
            };
            const onUp = (event: PointerEvent) => end(event, false);
            const onCancel = (event: PointerEvent) => end(event, true);
            const onWheel = (event: WheelEvent) => {
              // A trackpad pinch arrives as a Ctrl + wheel.
              if (!event.ctrlKey && !event.metaKey) return;
              event.preventDefault();
              Queue.offerUnsafe(queue, { _tag: "Zoomed", factor: Math.exp(-event.deltaY * 0.01) });
            };
            canvas.addEventListener("pointerdown", onDown);
            canvas.addEventListener("pointermove", onMove);
            canvas.addEventListener("pointerup", onUp);
            canvas.addEventListener("pointercancel", onCancel);
            // React-style passive listeners cannot stop the page zooming.
            canvas.addEventListener("wheel", onWheel, { passive: false });
            return { onDown, onMove, onUp, onCancel, onWheel };
          }),
          (listeners) =>
            Effect.sync(() => {
              canvas.removeEventListener("pointerdown", listeners.onDown);
              canvas.removeEventListener("pointermove", listeners.onMove);
              canvas.removeEventListener("pointerup", listeners.onUp);
              canvas.removeEventListener("pointercancel", listeners.onCancel);
              canvas.removeEventListener("wheel", listeners.onWheel);
            }),
        );
      }),
    ),
);
