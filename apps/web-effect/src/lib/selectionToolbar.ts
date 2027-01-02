import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
} from "./selectionActions.ts";

const SelectionBox = Schema.Struct({
  left: Schema.Number,
  top: Schema.Number,
  right: Schema.Number,
  bottom: Schema.Number,
});

/**
 * Where a selection's toolbar goes: the timeline's visible box, the selection's top and bottom, and
 * the message's left edge, so every selection in one message shows its actions in one column.
 */
export const SelectionPlacement = Schema.Struct({
  bounds: SelectionBox,
  selectionTop: Schema.Number,
  selectionBottom: Schema.Number,
  anchorLeft: Schema.Number,
  /** Where across a mouse drag let go, which the toolbar's first action lines up with. */
  releaseX: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Room left below a touch selection for the browser's own handles or Copy bar. */
  touchClearance: Schema.optional(Schema.Number),
});
export type SelectionPlacement = typeof SelectionPlacement.Type;

/** apps/web's selection toolbar placement: below the selection, inside the visible box. */
export const PlaceSelectionToolbar = Mount.make(
  "PlaceSelectionToolbar",
  { args: { placement: SelectionPlacement, actions: Schema.String } },
  (node: HTMLElement, initial, changes) =>
    Effect.gen(function* () {
      const place = ({ placement }: { readonly placement: SelectionPlacement }) => {
        const view = node.ownerDocument.defaultView ?? window;
        const viewport = { width: view.innerWidth, height: view.innerHeight };
        // Set before measuring: wrapped actions change the height, and an earlier position near
        // the right edge would wrap them sooner.
        node.style.left = "0px";
        node.style.maxWidth = `${resolveSelectionToolbarMaxWidth({ bounds: placement.bounds, viewport })}px`;
        const position = resolveSelectionToolbarPosition({
          bounds: placement.bounds,
          selection: { top: placement.selectionTop, bottom: placement.selectionBottom },
          anchorLeft: placement.anchorLeft,
          releaseX: placement.releaseX ?? null,
          touchClearance: placement.touchClearance ?? 0,
          size: { width: node.offsetWidth, height: node.offsetHeight },
          viewport,
        });
        node.style.left = `${position.x}px`;
        node.style.top = `${position.y}px`;
      };
      place(initial);
      yield* Stream.runForEach(changes, (next) => Effect.sync(() => place(next)));
      return Component.noop;
    }),
);
