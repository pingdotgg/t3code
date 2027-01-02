import * as Effect from "effect/Effect";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";

/**
 * apps/web's suggested-prompt hint: screen readers can focus it from browse mode, and a letter
 * typed there starts the draft. Focus moves to the prompt before the browser inserts the key;
 * Space still presses the hint.
 */
export const TypeIntoPromptFromHint = Mount.make(
  "TypeIntoPromptFromHint",
  { args: {} },
  (node: HTMLElement) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const onKeyDown = (event: KeyboardEvent) => {
          if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
          if (event.key === " " || !/^.$/u.test(event.key)) return;
          node
            .closest("[data-chat-composer-surface]")
            ?.querySelector<HTMLElement>("[data-composer-prompt]")
            ?.focus();
        };
        node.addEventListener("keydown", onKeyDown);
        return onKeyDown;
      }),
      (onKeyDown) => Effect.sync(() => node.removeEventListener("keydown", onKeyDown)),
    ).pipe(Effect.as(Component.noop)),
);
