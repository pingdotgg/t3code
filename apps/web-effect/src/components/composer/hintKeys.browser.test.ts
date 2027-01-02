import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { userEvent } from "vite-plus/test/browser";

import { TypeIntoPromptFromHint } from "./hintKeys.ts";

const HintHost = Html.component({
  name: "SuggestedPromptHintHost",
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    h.div
      .attr("data-chat-composer-surface", "true")
      .children(
        h.div.attr("data-composer-prompt", "true").attr("contenteditable", "true"),
        h.button.attr("type", "button").onMount(TypeIntoPromptFromHint({})).children("Tab"),
      ),
});

it.live(
  "a letter typed on the focused suggested-prompt hint goes into the prompt, as apps/web (#56710)",
  () =>
    Effect.gen(function* () {
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (element) => Effect.sync(() => element.remove()),
      );
      yield* Layer.build(BrowserHost.mount(HintHost, {}, container));
      const prompt = container.querySelector<HTMLElement>("[data-composer-prompt]")!;
      const hint = container.querySelector("button")!;
      // Screen readers can focus it from browse mode.
      hint.focus();
      yield* Effect.promise(() => userEvent.keyboard("a"));
      expect(document.activeElement).toBe(prompt);
      expect(prompt.textContent).toBe("a");
      // Space still presses the hint.
      hint.focus();
      yield* Effect.promise(() => userEvent.keyboard(" "));
      expect(document.activeElement).toBe(hint);
    }),
);
