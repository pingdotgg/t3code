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

it.live(
  "follows an iOS Safari long press and handle drag, then a mouse drag, as apps/web (#69832)",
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
        const text = element.firstChild!;
        const selection = window.getSelection()!;
        let shown: string | null = null;
        let placement: { releaseX: number | null; touchClearance: number } | null = null;
        const actions = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const observed = observeSelectionActions({
              element,
              canHandleTouchSelection: () => true,
              onSelection: (releaseX, touchClearance) => {
                shown = selection.toString();
                placement = { releaseX, touchClearance };
              },
              onDismiss: () => {
                shown = null;
              },
            });
            document.addEventListener("selectionchange", observed.selectionChanged);
            return observed;
          }),
          (observed) =>
            Effect.sync(() => {
              document.removeEventListener("selectionchange", observed.selectionChanged);
              observed.dispose();
            }),
        );
        const select = (end: number) =>
          Effect.promise(() => {
            const changed = new Promise((resolve) =>
              document.addEventListener("selectionchange", resolve, { once: true }),
            );
            selection.setBaseAndExtent(text, 0, text, end);
            return changed;
          });
        const touch = { pointerType: "touch", isPrimary: true, bubbles: true };

        // Safari sends no contextmenu, pointercancel or mouseup for the long press.
        element.dispatchEvent(new PointerEvent("pointerdown", touch));
        yield* select(8);
        element.dispatchEvent(new PointerEvent("pointerup", touch));
        yield* Effect.promise(() => expectElement.poll(() => shown).toBe("Selected"));

        // It never reports the end of a press on a handle.
        element.dispatchEvent(new PointerEvent("pointerdown", touch));
        yield* select(14);
        yield* Effect.promise(() => expectElement.poll(() => shown).toBe("Selected reply"));

        // A mouse drag that follows still waits for its release and opens there.
        const mouse = { pointerType: "mouse", isPrimary: true, bubbles: true };
        element.dispatchEvent(new PointerEvent("pointerdown", mouse));
        yield* select(19);
        expect(actions.pending).toBe(false);
        element.dispatchEvent(new PointerEvent("pointerup", mouse));
        element.dispatchEvent(
          new MouseEvent("mouseup", { bubbles: true, detail: 1, clientX: 120 }),
        );
        yield* Effect.promise(() => expectElement.poll(() => shown).toBe("Selected reply text"));
        expect(placement).toEqual({ releaseX: 120, touchClearance: 0 });
      }),
    ),
);
