import * as Mount from "effect/ui/Mount";
import type * as Html from "effect/ui/html/Html";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { isPressMove } from "../../lib/pressPointer.ts";

/**
 * Drags the size of the handle's parent. The size is written to the parent's
 * style while dragging, so the component only re-renders once, on release.
 */
export const TrackResizeDrag = Mount.makeStream(
  "TrackResizeDrag",
  {
    args: {
      axis: Schema.Literals(["x", "y"]),
      /** 1 when dragging toward larger coordinates grows the target, -1 otherwise. */
      direction: Schema.Number,
      min: Schema.Number,
      max: Schema.Number,
      /** Room the target's siblings keep in its parent; 0 leaves the parent unmeasured. */
      siblingMin: Schema.Number,
      /** The largest share of the window the target may take; 0 for no cap. */
      maxFraction: Schema.Number,
    },
    // Starts with the commit that adds the handle, as apps/web's handlers do: a press on it in
    // that frame otherwise finds no listener yet.
    beforeCommit: true,
  },
  (handle: HTMLElement, initial, changes) =>
    Stream.callback<number>((queue) =>
      Effect.gen(function* () {
        let args = initial;
        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            args = next;
          }),
        ).pipe(Effect.forkScoped);
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const onPointerDown = (event: PointerEvent) => {
              if (event.button !== 0) return;
              const target = handle.parentElement;
              if (!target) return;
              event.preventDefault();
              const rect = target.getBoundingClientRect();
              const startSize = args.axis === "x" ? rect.width : rect.height;
              const startPos = args.axis === "x" ? event.clientX : event.clientY;
              const room = target.parentElement?.getBoundingClientRect();
              const max = Math.max(
                args.min,
                Math.min(
                  args.max,
                  args.maxFraction > 0
                    ? Math.floor(
                        (args.axis === "x" ? window.innerWidth : window.innerHeight) *
                          args.maxFraction,
                      )
                    : Infinity,
                  args.siblingMin > 0 && room
                    ? Math.floor(args.axis === "x" ? room.width : room.height) - args.siblingMin
                    : Infinity,
                ),
              );
              let size = startSize;
              handle.setPointerCapture(event.pointerId);
              document.body.style.userSelect = "none";
              // A target whose size animates (the right panel's open/close) follows the pointer
              // without its transition while dragged.
              target.setAttribute("data-resizing", "");
              const press = { pointerId: event.pointerId, pointerType: event.pointerType };
              const onMove = (move: PointerEvent) => {
                if (!isPressMove(press, move)) return;
                const pos = args.axis === "x" ? move.clientX : move.clientY;
                size = Math.round(
                  Math.min(max, Math.max(args.min, startSize + (pos - startPos) * args.direction)),
                );
                target.style[args.axis === "x" ? "width" : "height"] = `${size}px`;
              };
              const onUp = () => {
                handle.removeEventListener("pointermove", onMove);
                handle.removeEventListener("pointerup", onUp);
                handle.removeEventListener("pointercancel", onUp);
                document.body.style.userSelect = "";
                target.removeAttribute("data-resizing");
                if (size !== startSize) Queue.offerUnsafe(queue, size);
              };
              handle.addEventListener("pointermove", onMove);
              handle.addEventListener("pointerup", onUp);
              handle.addEventListener("pointercancel", onUp);
            };
            handle.addEventListener("pointerdown", onPointerDown);
            return onPointerDown;
          }),
          (onPointerDown) =>
            Effect.sync(() => handle.removeEventListener("pointerdown", onPointerDown)),
        );
      }),
    ),
);

/** A thin drag handle on one edge of its (relatively positioned) parent. */
export const ResizeHandle = <M>(
  h: Html.H<M>,
  options: {
    readonly edge: "left" | "top";
    readonly label: string;
    readonly value: number;
    readonly min: number;
    readonly max: number;
    /** apps/web's cap from the row: the room the siblings keep, and a share of the window. */
    readonly siblingMin?: number;
    readonly maxFraction?: number;
    readonly onResize: (size: number) => M;
  },
) =>
  h.div
    .attr("role", "separator")
    .attr("aria-label", options.label)
    .attr("aria-orientation", options.edge === "left" ? "vertical" : "horizontal")
    .attr("aria-valuenow", String(options.value))
    .attr("aria-valuemin", String(options.min))
    .attr("aria-valuemax", String(options.max))
    .attr("tabindex", "0")
    .class(
      "absolute z-20 bg-transparent transition-colors hover:bg-ring/40 focus-visible:bg-ring/60 focus-visible:outline-none",
      options.edge === "left"
        ? "inset-y-0 -left-1 w-2 cursor-col-resize"
        : "inset-x-0 -top-0.5 h-1 cursor-row-resize",
    )
    .on(
      "keydown",
      ({ key }) => {
        const step = 16;
        const grow =
          options.edge === "left"
            ? key === "ArrowLeft"
              ? step
              : key === "ArrowRight"
                ? -step
                : 0
            : key === "ArrowUp"
              ? step
              : key === "ArrowDown"
                ? -step
                : 0;
        if (key === "Home") return options.onResize(options.min);
        if (key === "End") return options.onResize(options.max);
        if (grow === 0) return undefined;
        return options.onResize(Math.min(options.max, Math.max(options.min, options.value + grow)));
      },
      { preventDefault: true },
    )
    .onMount(
      TrackResizeDrag({
        axis: options.edge === "left" ? "x" : "y",
        direction: -1,
        min: options.min,
        max: options.max,
        siblingMin: options.siblingMin ?? 0,
        maxFraction: options.maxFraction ?? 0,
      }).pipe(Mount.map(options.onResize)),
    );
