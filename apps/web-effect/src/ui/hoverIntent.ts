import { Mount, UiSchema } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { trackSafePolygon, type SafePolygonSide } from "../lib/safePolygon.ts";

/**
 * How the pointer's trip from a popup's trigger toward the popup goes: it `Departed` into the
 * safe polygon, `Reached` the popup or came back, or `Left` the polygon, over the trigger with id
 * `over` (one of the popup's other triggers) or over none.
 */
export const HoverIntent = UiSchema.TaggedEnum({
  Departed: {},
  Reached: {},
  Left: { over: Schema.NullOr(Schema.String) },
});
export type HoverIntent = typeof HoverIntent.Type;

/** An attribute selector for `value`, quoted for any characters. */
export const attrSelector = (name: string, value: string) => `[${name}=${JSON.stringify(value)}]`;

// Base UI's popups report a physical side; the kit can report a logical one.
const sideOf = (popup: HTMLElement, reference: HTMLElement): SafePolygonSide => {
  const side = popup.dataset.side;
  if (side === "top" || side === "bottom" || side === "left" || side === "right") return side;
  const popupBox = popup.getBoundingClientRect();
  const referenceBox = reference.getBoundingClientRect();
  return popupBox.left + popupBox.width / 2 < referenceBox.left + referenceBox.width / 2
    ? "left"
    : "right";
};

/**
 * Mounted on an open popup: when the pointer leaves the `trigger` it is open for, it follows
 * apps/web's safe polygon toward the popup and reports the trip. A leave that already lands or
 * misses the polygon reports nothing, as the kit's own hover handling covers it.
 */
export const TrackHoverIntent = Mount.makeStream(
  "TrackHoverIntent",
  {
    args: {
      /** Selects the trigger the popup is open for. */
      trigger: Schema.String,
      /**
       * The attribute a popup's triggers share a value of, for `Left`'s `over`; null for a popup
       * with one trigger.
       */
      group: Schema.NullOr(Schema.String),
    },
  },
  (node: HTMLElement, args, changes) =>
    Stream.callback<HoverIntent>((queue) =>
      Effect.gen(function* () {
        const document = node.ownerDocument;
        let current = args;
        let stopTrip: (() => void) | null = null;
        const stop = () => {
          stopTrip?.();
          stopTrip = null;
        };
        const hoveredTrigger = (reference: HTMLElement) => {
          const value = current.group === null ? null : reference.getAttribute(current.group);
          if (current.group === null || value === null) return null;
          for (const trigger of document.querySelectorAll(attrSelector(current.group, value))) {
            if (trigger.matches(":hover")) return trigger.id === "" ? null : trigger.id;
          }
          return null;
        };
        const onLeave = (event: PointerEvent) => {
          const reference = event.target;
          if (
            event.pointerType === "touch" ||
            !(reference instanceof HTMLElement) ||
            !reference.matches(current.trigger)
          ) {
            return;
          }
          stop();
          let departed = false;
          const tracker = trackSafePolygon({
            reference,
            floating: node,
            side: sideOf(node, reference),
            origin: { x: event.clientX, y: event.clientY },
            leaveEvent: {
              type: event.type,
              clientX: event.clientX,
              clientY: event.clientY,
              target: event.target,
              relatedTarget: event.relatedTarget,
            },
            onLand: () => {
              stopTrip = null;
              if (departed) Queue.offerUnsafe(queue, HoverIntent.Reached());
            },
            onClose: () => {
              stopTrip = null;
              if (departed)
                Queue.offerUnsafe(queue, HoverIntent.Left({ over: hoveredTrigger(reference) }));
            },
          });
          if (!tracker.active) return;
          departed = true;
          stopTrip = tracker.stop;
          Queue.offerUnsafe(queue, HoverIntent.Departed());
        };
        yield* Effect.acquireRelease(
          Effect.sync(() => document.addEventListener("pointerleave", onLeave, true)),
          () =>
            Effect.sync(() => {
              document.removeEventListener("pointerleave", onLeave, true);
              stop();
            }),
        );
        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            if (next.trigger !== current.trigger) stop();
            current = next;
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);
