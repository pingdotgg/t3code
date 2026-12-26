import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import type * as Html from "effect/ui/html/Html";
import type { M } from "gt-i18n";
import { msg } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  ResizeDirection,
  resizeViewportFromRail,
  VIEWPORT_RESIZE_RAIL,
} from "./browserViewport.ts";
import { isPressMove } from "../../lib/pressPointer.ts";

const Size = Schema.Struct({ width: Schema.Number, height: Schema.Number });

/** Where a drag starts from: the page's size, the room for it, its on-screen scale and lock. */
export interface ViewportDragStart {
  readonly start: typeof Size.Type;
  readonly available: typeof Size.Type;
  readonly scale: number;
  readonly aspectRatio: number | null;
}

/** The page area's size as it resizes, which places the resize handles. */
export const MeasurePageArea = Mount.makeStream(
  "MeasurePageArea",
  { args: {} },
  (node: HTMLDivElement) =>
    Stream.callback<typeof Size.Type>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const observer = new ResizeObserver(() => {
            const rect = node.getBoundingClientRect();
            Queue.offerUnsafe(queue, { width: rect.width, height: rect.height });
          });
          observer.observe(node);
          return observer;
        }),
        (observer) => Effect.sync(() => observer.disconnect()),
      ),
    ),
);

export const ViewportDragEvent = UiSchema.TaggedEnum({
  Moved: { width: Schema.Number, height: Schema.Number },
  Finished: {},
  Cancelled: {},
});
export type ViewportDragEvent = typeof ViewportDragEvent.Type;

/**
 * apps/web's handleResizePointerDown: a drag from one handle, sized from where it started. The
 * latest args are read when the press starts, so a drag keeps the size it began from.
 */
export const DragViewportEdge = Mount.makeStream(
  "DragViewportEdge",
  {
    args: {
      direction: ResizeDirection,
      start: Size,
      available: Size,
      scale: Schema.Number,
      aspectRatio: Schema.NullOr(Schema.Number),
    },
  },
  (node: HTMLButtonElement, initial, changes) =>
    Stream.callback<ViewportDragEvent>((queue) =>
      Effect.gen(function* () {
        let args = initial;
        yield* Stream.runForEach(changes, (next) => Effect.sync(() => (args = next))).pipe(
          Effect.forkScoped,
        );
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            let stop: (() => void) | null = null;
            const down = (event: PointerEvent) => {
              if (event.button !== 0) return;
              event.preventDefault();
              event.stopPropagation();
              stop?.();
              const drag = args;
              const { pointerId, pointerType } = event;
              const startX = event.clientX;
              const startY = event.clientY;
              const move = (moveEvent: PointerEvent) => {
                if (!isPressMove({ pointerId, pointerType }, moveEvent)) return;
                moveEvent.preventDefault();
                const size = resizeViewportFromRail(
                  drag.start,
                  { x: moveEvent.clientX - startX, y: moveEvent.clientY - startY },
                  drag.available,
                  drag.scale,
                  drag.direction,
                  drag.aspectRatio,
                );
                Queue.offerUnsafe(queue, ViewportDragEvent.Moved(size));
              };
              const end = (endEvent: PointerEvent) => {
                if (endEvent.pointerId !== pointerId) return;
                stop?.();
                Queue.offerUnsafe(
                  queue,
                  endEvent.type === "pointerup"
                    ? ViewportDragEvent.Finished()
                    : ViewportDragEvent.Cancelled(),
                );
              };
              try {
                node.setPointerCapture(pointerId);
              } catch {
                // A synthetic press has no pointer to capture.
              }
              window.addEventListener("pointermove", move, { passive: false });
              window.addEventListener("pointerup", end);
              window.addEventListener("pointercancel", end);
              stop = () => {
                stop = null;
                window.removeEventListener("pointermove", move);
                window.removeEventListener("pointerup", end);
                window.removeEventListener("pointercancel", end);
              };
            };
            node.addEventListener("pointerdown", down);
            return () => {
              node.removeEventListener("pointerdown", down);
              stop?.();
            };
          }),
          (release) => Effect.sync(release),
        );
      }),
    ),
);

type Rect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

const HANDLE =
  "group pointer-events-auto absolute z-20 touch-none border-0 bg-transparent p-0 outline-none before:absolute before:-inset-1 before:content-[''] focus-visible:bg-foreground/[0.04]";
const GRIP =
  "pointer-events-none absolute left-1/2 top-1/2 flex -translate-x-1/2 -translate-y-1/2 items-center justify-center text-muted-foreground/55 transition-colors duration-150 group-hover:text-foreground/85 group-focus-visible:text-foreground group-active:text-foreground";

/**
 * apps/web's BrowserViewportResizeHandles: the page's left, right and bottom edges and its bottom
 * corners, each dragged or moved with the arrow keys. `rect` is the page in the handles' parent.
 */
export function ViewportResizeHandles<Msg>(
  h: Html.H<Msg>,
  input: {
    readonly rect: Rect;
    readonly drag: ViewportDragStart;
    readonly active: ResizeDirection | null;
    readonly onKey: (direction: ResizeDirection, key: string, shift: boolean) => Msg | undefined;
    readonly onDrag: (direction: ResizeDirection, event: ViewportDragEvent) => Msg;
    readonly m: M;
  },
) {
  const { rect, m } = input;
  const rail = VIEWPORT_RESIZE_RAIL;
  const right = rect.x + rect.width;
  const bottom = rect.y + rect.height;
  const handle = (
    direction: ResizeDirection,
    label: string,
    kind: "vertical" | "horizontal" | "corner",
    cursor: string,
    box: Rect,
  ) =>
    h.button
      .key(`resize:${direction}`)
      .attr("type", "button")
      .attr("aria-label", m(msg`${{ label }}. Use arrow keys to resize.`))
      .class(HANDLE, kind === "corner" ? "z-30" : "", cursor)
      .style({
        left: `${box.x}px`,
        top: `${box.y}px`,
        width: `${box.width}px`,
        height: `${box.height}px`,
      })
      .on("keydown", ({ key, shift }) => input.onKey(direction, key, shift), {
        preventDefault: true,
      })
      .onMount(
        DragViewportEdge({ ...input.drag, direction }).pipe(
          Mount.map((event) => input.onDrag(direction, event)),
        ),
      )
      .children(
        h.span
          .attr("aria-hidden", "true")
          .class(
            GRIP,
            kind === "vertical" ? "h-8 w-1.5" : kind === "horizontal" ? "h-1.5 w-8" : "size-3",
            input.active === direction ? "text-foreground" : "",
          )
          .children(
            kind === "vertical"
              ? h.span
                  .class("flex gap-px")
                  .children(
                    h.span.class("h-6 w-px rounded-full bg-current"),
                    h.span.class("h-6 w-px rounded-full bg-current"),
                  )
              : kind === "horizontal"
                ? h.span
                    .class("flex flex-col gap-px")
                    .children(
                      h.span.class("h-px w-6 rounded-full bg-current"),
                      h.span.class("h-px w-6 rounded-full bg-current"),
                    )
                : h.span
                    .class(
                      direction === "southwest"
                        ? "relative block size-3 -scale-x-100"
                        : "relative block size-3",
                    )
                    .children(
                      h.span.class(
                        "absolute bottom-[3px] left-0 h-px w-3 -rotate-45 rounded-full bg-current",
                      ),
                      h.span.class(
                        "absolute bottom-0 left-[5px] h-px w-2 -rotate-45 rounded-full bg-current",
                      ),
                    ),
          ),
      );
  return [
    handle(
      "west",
      m(msg("Resize browser viewport from left edge")),
      "vertical",
      "cursor-ew-resize",
      {
        x: rect.x - rail,
        y: rect.y,
        width: rail,
        height: rect.height,
      },
    ),
    handle(
      "east",
      m(msg("Resize browser viewport from right edge")),
      "vertical",
      "cursor-ew-resize",
      {
        x: right,
        y: rect.y,
        width: rail,
        height: rect.height,
      },
    ),
    handle(
      "south",
      m(msg("Resize browser viewport from bottom edge")),
      "horizontal",
      "cursor-ns-resize",
      { x: rect.x, y: bottom, width: rect.width, height: rail },
    ),
    handle(
      "southwest",
      m(msg("Resize browser viewport from bottom-left corner")),
      "corner",
      "cursor-nesw-resize",
      { x: rect.x - rail, y: bottom, width: rail, height: rail },
    ),
    handle(
      "southeast",
      m(msg("Resize browser viewport from bottom-right corner")),
      "corner",
      "cursor-nwse-resize",
      { x: right, y: bottom, width: rail, height: rail },
    ),
  ];
}
