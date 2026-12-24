import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect as expectElement } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { RenderPierreFile } from "./pierreDiff.ts";

const LINE_COUNT = 301;
const text = `${Array.from({ length: LINE_COUNT }, (_, index) => `line ${index + 1}`).join("\n")}\n`;

const Host = Html.component({
  name: "SourceSelectionHost",
  props: Schema.Struct({}),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    h.div.children(
      h.p.children("Surrounding workspace chrome"),
      h.div
        .class("flex h-[400px] min-h-0 flex-col overflow-auto")
        .attr("data-scroller", "")
        .onMount(
          RenderPierreFile({ fileName: "notes.txt", contents: text, theme: "dark", wrap: false }),
        ),
    ),
});

// The browser ignores a copy event's data unless the event is cancelled.
function copiedText(target: Element) {
  const clipboardData = new DataTransfer();
  const handled = !target.dispatchEvent(
    new ClipboardEvent("copy", { clipboardData, bubbles: true, cancelable: true, composed: true }),
  );
  return handled ? clipboardData.getData("text/plain") : null;
}

it.live("copies the whole file after Select All, wherever the preview is scrolled", () =>
  Effect.gen(function* () {
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    yield* Layer.build(BrowserHost.mount(Host, {}, container));
    const rows = () => [
      ...(container.querySelector("diffs-container")?.shadowRoot?.querySelectorAll("[data-line]") ??
        []),
    ];
    yield* Effect.promise(() =>
      expectElement.poll(() => rows()[0]?.textContent, { timeout: 20_000 }).toBe("line 1"),
    );
    // Only rows near the viewport are mounted, so the browser's own copy would stop there.
    expect(rows().length).toBeLessThan(LINE_COUNT);
    const first = () => rows()[0] ?? container;

    yield* Effect.promise(() => userEvent.click(first()));
    yield* Effect.promise(() => userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}"));
    expect(document.getSelection()?.toString()).not.toContain("Surrounding workspace chrome");
    expect(copiedText(first())).toBe(text);

    // One click inside the selection clears it, as it does anywhere else.
    yield* Effect.promise(() => userEvent.click(rows()[2] ?? container));
    expect(document.getSelection()?.isCollapsed).toBe(true);
    expect(copiedText(first())).toBeNull();

    yield* Effect.promise(() => userEvent.click(first()));
    yield* Effect.promise(() => userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}"));
    const scroller = container.querySelector<HTMLElement>("[data-scroller]");
    scroller?.scrollTo({ top: scroller.scrollHeight });
    yield* Effect.promise(() =>
      expectElement.poll(() => rows()[0]?.textContent, { timeout: 20_000 }).not.toBe("line 1"),
    );
    expect(copiedText(first())).toBe(text);
  }),
);
