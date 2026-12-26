import * as Effect from "effect/Effect";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";

/**
 * apps/web's ComposerStashMenu focusBeforeOpen: the element focused when the drawer opened takes
 * focus back once Escape has closed it, so focus never drops to the page from a removed entry.
 */
export const ReturnStashFocus = Mount.make("ReturnStashFocus", { args: {} }, (node: HTMLElement) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const owner = node.ownerDocument;
      const view = owner.defaultView;
      const active = owner.activeElement;
      const before =
        active instanceof HTMLElement && active !== owner.body && !node.contains(active)
          ? active
          : null;
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key !== "Escape" || event.isComposing || before === null || view === null) return;
        // The composer closes the drawer for this key; once it has, the opener takes focus back.
        view.requestAnimationFrame(() => {
          if (!node.isConnected && before.isConnected) before.focus({ preventScroll: true });
        });
      };
      owner.addEventListener("keydown", onKeyDown);
      return onKeyDown;
    }),
    (onKeyDown) => Effect.sync(() => node.ownerDocument.removeEventListener("keydown", onKeyDown)),
  ).pipe(Effect.as(Component.noop)),
);
