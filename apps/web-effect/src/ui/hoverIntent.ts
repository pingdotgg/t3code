import { Mount, UiSchema } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { trackSafePolygon, type SafePolygonSide } from "../lib/safePolygon.ts";

/**
 * How the pointer's trip from a popup's trigger toward the popup goes: it `Departed` into the
 * safe polygon, `Reached` the popup or came back, or `Left` the polygon, over the trigger with id
 * `over` (one of the popup's other triggers) or over none. `Dismissed` is Escape, or a press
 * outside the popup and its trigger, which a kit close request doesn't tell apart from a hover's.
 */
export const HoverIntent = UiSchema.TaggedEnum({
  Departed: {},
  Reached: {},
  Left: { over: Schema.NullOr(Schema.String) },
  Dismissed: {},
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
 * Mounted on an open popup: every time the pointer leaves the `trigger` it is open for, it follows
 * apps/web's safe polygon toward the popup and reports the verdict: `Departed` while the pointer
 * is on its way, then `Reached` or `Left`. A leave that lands or misses at once reports only that.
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
        // The trigger the pointer is over: what it entered as it left, or later whatever `:hover` is.
        const hoveredTrigger = (reference: HTMLElement, entered: EventTarget | null) => {
          const value = current.group === null ? null : reference.getAttribute(current.group);
          if (current.group === null || value === null) return null;
          const selector = attrSelector(current.group, value);
          const over =
            entered instanceof Element
              ? entered.closest(selector)
              : [...document.querySelectorAll(selector)].find((trigger) =>
                  trigger.matches(":hover"),
                );
          return over === null || over === undefined || over.id === "" ? null : over.id;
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
          let settled = false;
          let leaving = true;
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
              settled = true;
              stopTrip = null;
              Queue.offerUnsafe(queue, HoverIntent.Reached());
            },
            onClose: () => {
              settled = true;
              stopTrip = null;
              const entered = leaving ? event.relatedTarget : null;
              Queue.offerUnsafe(
                queue,
                HoverIntent.Left({ over: hoveredTrigger(reference, entered) }),
              );
            },
          });
          leaving = false;
          if (settled) return;
          stopTrip = tracker.stop;
          Queue.offerUnsafe(queue, HoverIntent.Departed());
        };
        const onPress = (event: MouseEvent) => {
          const target = event.target;
          if (
            target instanceof Node &&
            (node.contains(target) ||
              (target instanceof Element && target.closest(current.trigger) !== null))
          ) {
            return;
          }
          Queue.offerUnsafe(queue, HoverIntent.Dismissed());
        };
        const onKey = (event: KeyboardEvent) => {
          if (event.key === "Escape") Queue.offerUnsafe(queue, HoverIntent.Dismissed());
        };
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            document.addEventListener("pointerleave", onLeave, true);
            document.addEventListener("mousedown", onPress, true);
            document.addEventListener("keydown", onKey, true);
          }),
          () =>
            Effect.sync(() => {
              document.removeEventListener("pointerleave", onLeave, true);
              document.removeEventListener("mousedown", onPress, true);
              document.removeEventListener("keydown", onKey, true);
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
