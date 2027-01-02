import * as UiSchema from "effect/ui/UiSchema";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { page } from "vite-plus/test/browser";

import { KeepPanelTerminalFocus } from "./DiffView.ts";

const Message = UiSchema.TaggedEnum({ Narrowed: {} });

// DiffView's panel: one dialog, open in the row, that narrowing shows as a modal sheet.
const Panel = Html.component({
  name: "Panel",
  model: Schema.Struct({ modal: Schema.Boolean }),
  message: Message,
}).make({
  init: () => ({ modal: false }),
  update: { Narrowed: ($) => $.evolve({ modal: true }) },
  view: (h, model) => {
    const panel = h.dialog.attr("data-layout-panel", "").attr("aria-label", "Workspace panel");
    return h.div.children(
      h.button.attr("type", "button").on("click", Message.Narrowed()).children("Narrow"),
      (model.modal ? panel.modal(true) : panel.open(true)).children(
        h.span.attr("hidden", "").onMount(KeepPanelTerminalFocus({ modal: model.modal })),
        h.button.attr("type", "button").children("Close Terminal"),
        h.div
          .attr("data-terminal-owner", "right-panel")
          .children(h.textarea.attr("aria-label", "Terminal input")),
      ),
    );
  },
});

it.live("narrowing the window keeps focus in the right panel terminal, as apps/web (#71055)", () =>
  Effect.gen(function* () {
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    yield* Layer.build(BrowserHost.mount(Panel, {}, container));
    yield* Effect.promise(async () => {
      const input = page.getByRole("textbox", { name: "Terminal input" });
      (input.element() as HTMLElement).focus();
      expect(document.activeElement).toBe(input.element());
      // Pressed from script, so the press itself moves no focus.
      (page.getByRole("button", { name: "Narrow" }).element() as HTMLElement).click();
      await expect
        .element(page.getByRole("dialog", { name: "Workspace panel" }))
        .toHaveAttribute("open");
      await new Promise((resolve) => requestAnimationFrame(resolve));
      expect(document.querySelector("dialog")!.matches(":modal")).toBe(true);
      expect(document.activeElement).toBe(input.element());
    });
  }),
);
