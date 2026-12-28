import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expect as expectElement } from "vite-plus/test";

import { observeSelectionActions } from "./selectionActions.ts";

it.live(
  "Cite shows again when the window regains focus with the same selection, as apps/web (#63769)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const element = yield* Effect.acquireRelease(
          Effect.sync(() => document.body.appendChild(document.createElement("p"))),
          (element) =>
            Effect.sync(() => {
              window.getSelection()?.removeAllRanges();
              element.remove();
            }),
        );
        element.textContent = "Selected reply text";
        let shown = false;
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            observeSelectionActions({
              element,
              restoreAfterScroll: true,
              onSelection: () => {
                shown = window.getSelection()?.toString() === "Selected reply text";
              },
              onDismiss: () => {
                shown = false;
              },
            }),
          ),
          (actions) => Effect.sync(() => actions.dispose()),
        );
        element.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true }));
        window.getSelection()?.selectAllChildren(element);
        element.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, isPrimary: true }));
        element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, detail: 1 }));
        yield* Effect.promise(() => expectElement.poll(() => shown).toBe(true));

        window.dispatchEvent(new FocusEvent("blur"));
        expect(shown).toBe(false);
        window.dispatchEvent(new FocusEvent("focus"));

        expect(window.getSelection()?.toString()).toBe("Selected reply text");
        yield* Effect.promise(() => expectElement.poll(() => shown).toBe(true));
      }),
    ),
);

it.live(
  "Cite stays while a scroller that does not hold the selection scrolls, as apps/web (#67106)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const element = yield* Effect.acquireRelease(
          Effect.sync(() => document.body.appendChild(document.createElement("div"))),
          (element) =>
            Effect.sync(() => {
              window.getSelection()?.removeAllRanges();
              element.remove();
            }),
        );
        const reply = element.appendChild(document.createElement("p"));
        reply.textContent = "Selected reply text";
        // A running command's output follows its own end beside the reply.
        const output = element.appendChild(document.createElement("div"));
        output.style.cssText = "height: 40px; overflow: auto";
        output.appendChild(document.createElement("div")).style.height = "400px";
        let shown = false;
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            observeSelectionActions({
              element,
              restoreAfterScroll: true,
              onSelection: () => {
                shown = true;
              },
              onDismiss: () => {
                shown = false;
              },
            }),
          ),
          (actions) => Effect.sync(() => actions.dispose()),
        );
        reply.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true }));
        window.getSelection()?.selectAllChildren(reply);
        reply.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, isPrimary: true }));
        reply.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, detail: 1 }));
        yield* Effect.promise(() => expectElement.poll(() => shown).toBe(true));

        const scrolled = new Promise((resolve) =>
          output.addEventListener("scroll", resolve, { once: true }),
        );
        output.scrollTop = output.scrollHeight;
        yield* Effect.promise(() => scrolled);

        expect(shown).toBe(true);
      }),
    ),
);
