import { Component, Mount } from "@effect/ui";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

/**
 * Moves focus to the tree row named by `path` after a keyboard move. Only a new `request`
 * moves it, and only while focus is already inside the tree, so a re-render never steals focus.
 */
export const FocusTreeRow = Mount.make(
  "FocusTreeRow",
  { args: { path: Schema.String, request: Schema.Number } },
  (node: HTMLElement, initial, changes) =>
    Effect.gen(function* () {
      let lastRequest = initial.request;
      yield* Stream.runForEach(changes, ({ path, request }) =>
        Effect.sync(() => {
          if (request === lastRequest) return;
          lastRequest = request;
          if (!node.contains(document.activeElement)) return;
          // The virtual list renders the row on the next frame when it was scrolled out.
          requestAnimationFrame(() => {
            for (const row of node.querySelectorAll<HTMLElement>("[data-tree-path]")) {
              if (row.dataset.treePath === path) {
                row.focus();
                return;
              }
            }
          });
        }),
      ).pipe(Effect.forkScoped);
      return Component.noop;
    }),
);
