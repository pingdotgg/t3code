import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { trackSafePolygon, type SafePolygonSide } from "../lib/safePolygon.ts";
import { HoverGroup } from "./HoverGroup.ts";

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
 * On an open popup: each leave of its `trigger` follows apps/web's safe polygon and reports the
 * verdict (`Departed`, then `Reached` or `Left`). For a `submenu`, the parent's items ignore the
 * pointer on its way, and the keyboard ends the trip with the submenu open, as apps/web's.
 */
export const TrackHoverIntent = Mount.makeStream(
  "TrackHoverIntent",
  {
    args: {
      /**
       * Selects the trigger the popup is open for; empty for a kit menu's, the element whose
       * `data-menu-trigger` names the popup.
       */
      trigger: Schema.String,
      /**
       * The attribute a popup's triggers share a value of, for `Left`'s `over`; null for a popup
       * with one trigger.
       */
      group: Schema.NullOr(Schema.String),
      submenu: Schema.Boolean,
      /** The popup's id in the app's HoverGroup, which holds the others while it is on its way. */
      hoverId: Schema.NullOr(Schema.String),
      /** The popup lets pointer events through, so the pointer is on it by position, never by target. */
      clickThrough: Schema.optional(Schema.Boolean),
    },
  },
  (node: HTMLElement, args, changes) =>
    Stream.callback<HoverIntent>((queue) =>
      Effect.gen(function* () {
        const document = node.ownerDocument;
        const hoverGroup = yield* HoverGroup;
        let current = args;
        let stopTrip: (() => void) | null = null;
        let unblock: (() => void) | null = null;
        let pointer: { readonly x: number; readonly y: number } | null = null;
        let missedHover: {
          readonly parent: HTMLElement;
          readonly at: { readonly x: number; readonly y: number };
        } | null = null;
        const release = () => {
          unblock?.();
          unblock = null;
        };
        const triggerSelector = () =>
          current.trigger === "" ? attrSelector("data-menu-trigger", node.id) : current.trigger;
        // Marks the popup from the pointer leaving its trigger until the verdict, for a caller that
        // must decide in the same pointer event, as a submenu's kit close request comes.
        const setTraveling = (traveling: boolean) => {
          if (traveling) node.setAttribute("data-hover-intent-traveling", "");
          else node.removeAttribute("data-hover-intent-traveling");
          if (current.hoverId !== null) hoverGroup.travel(current.hoverId, traveling);
        };
        const stop = () => {
          stopTrip?.();
          stopTrip = null;
          release();
          setTraveling(false);
        };
        // Classes, not the inline style the kit's own blocking saves and restores, so the two can't
        // restore each other's values.
        const parentPopup = () =>
          node.parentElement?.closest<HTMLElement>("[data-menu-popup]") ?? null;
        const blockParent = () => {
          const parent = parentPopup();
          if (parent === null) return;
          const added = (
            [
              [parent, "pointer-events-none"],
              [node, "pointer-events-auto"],
            ] as const
          ).filter(([element, name]) => !element.classList.contains(name));
          for (const [element, name] of added) element.classList.add(name);
          unblock = () => {
            for (const [element, name] of added) element.classList.remove(name);
          };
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
            !reference.matches(triggerSelector())
          ) {
            return;
          }
          stop();
          setTraveling(true);
          let settled = false;
          let leaving = true;
          const tracker = trackSafePolygon({
            reference,
            floating: node,
            side: sideOf(node, reference),
            clickThrough: current.clickThrough === true,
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
              release();
              setTraveling(false);
              Queue.offerUnsafe(queue, HoverIntent.Reached());
            },
            onClose: () => {
              settled = true;
              stopTrip = null;
              const parent = unblock === null ? null : parentPopup();
              release();
              setTraveling(false);
              if (parent !== null && pointer !== null) missedHover = { parent, at: pointer };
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
          if (current.submenu) blockParent();
          Queue.offerUnsafe(queue, HoverIntent.Departed());
        };
        // The parent's items heard nothing while blocked, and the browser sends no enter when they
        // can hear again under a resting pointer: once this submenu has closed, and the kit has given
        // focus back to its trigger, the item under the pointer gets the hover it missed.
        const hoverMissedItem = (
          parent: HTMLElement,
          at: { readonly x: number; readonly y: number },
        ) => {
          if (!parent.isConnected) return;
          // By box: the kit's own blocking can still hide the parent from hit testing.
          const item = [...parent.querySelectorAll<HTMLElement>("[data-menu-item]")].find(
            (each) => {
              const box = each.getBoundingClientRect();
              return at.x >= box.left && at.x <= box.right && at.y >= box.top && at.y <= box.bottom;
            },
          );
          item?.dispatchEvent(
            new PointerEvent("pointerenter", {
              pointerType: "mouse",
              clientX: at.x,
              clientY: at.y,
            }),
          );
        };
        const onMove = (event: PointerEvent) => {
          pointer = { x: event.clientX, y: event.clientY };
        };
        const onPress = (event: MouseEvent) => {
          const target = event.target;
          if (
            target instanceof Node &&
            (node.contains(target) ||
              (target instanceof Element && target.closest(triggerSelector()) !== null))
          ) {
            return;
          }
          Queue.offerUnsafe(queue, HoverIntent.Dismissed());
        };
        const onKey = (event: KeyboardEvent) => {
          if (event.key === "Escape") {
            Queue.offerUnsafe(queue, HoverIntent.Dismissed());
          } else if (current.submenu && stopTrip !== null) {
            stop();
            Queue.offerUnsafe(queue, HoverIntent.Reached());
          }
        };
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            document.addEventListener("pointerleave", onLeave, true);
            document.addEventListener("pointermove", onMove, { capture: true, passive: true });
            document.addEventListener("mousedown", onPress, true);
            document.addEventListener("keydown", onKey, true);
          }),
          () =>
            Effect.sync(() => {
              document.removeEventListener("pointerleave", onLeave, true);
              document.removeEventListener("pointermove", onMove, true);
              document.removeEventListener("mousedown", onPress, true);
              document.removeEventListener("keydown", onKey, true);
              stop();
              const missed = missedHover;
              if (missed !== null) {
                requestAnimationFrame(() => hoverMissedItem(missed.parent, missed.at));
              }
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
