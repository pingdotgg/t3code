import { UiSchema } from "effect/ui";
import { BrowserHost, Html } from "effect/ui/html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect as expectBrowser } from "vite-plus/test";

import * as VirtualList from "../../ui/VirtualList.ts";

const KEYS = Array.from({ length: 30 }, (_, index) => `row-${index}`);
const TARGET = "row-27";

// ThreadTimeline's list: it follows the end, and opening at the last user message is a `scrollTo`
// of that row aligned to the top, as ThreadView asks for it.
const Host = Html.component({
  name: "TimelineOpeningHost",
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({ Noop: {} }),
}).make({
  init: () => ({}),
  update: { Noop: ($) => $.model },
  view: (h) =>
    h.div
      .class("h-[400px] overflow-y-auto")
      .attr("data-testid", "scroller")
      .children(
        h.div.attr("data-testid", "header").class("h-10"),
        VirtualList.Root(h, {
          props: {
            keys: KEYS,
            itemSize: 120,
            initialCount: 12,
            overscan: 3,
            dataset: "thread",
            scrollContainer: "nearest",
            followEnd: { threshold: 80 },
            scrollTo: {
              target: VirtualList.ScrollTarget.Key({ key: TARGET }),
              align: "start",
              id: "thread:0:1",
            },
          },
          view: (list) =>
            VirtualList.List(h, list).children(
              list.items.map((index) =>
                VirtualList.Item(h, list, { index, key: KEYS[index] ?? "" }).children(
                  h.div.attr("data-row", KEYS[index] ?? "").class("h-[60px]"),
                ),
              ),
            ),
        }),
      ),
});

const rowTop = (container: HTMLElement, key: string) => {
  const scroller = container.querySelector<HTMLElement>("[data-testid=scroller]");
  const row = container.querySelector<HTMLElement>(`[data-row="${key}"]`);
  if (scroller === null || row === null) return null;
  return Math.round(row.getBoundingClientRect().top - scroller.getBoundingClientRect().top);
};

const grow = (container: HTMLElement, selector: string, height: string) => {
  const element = container.querySelector<HTMLElement>(selector);
  if (element !== null) element.style.height = height;
};

it.live("an opening on the last user message stays put as rows load images, as apps/web", () =>
  Effect.gen(function* () {
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (element) => Effect.sync(() => element.remove()),
    );
    yield* Layer.build(BrowserHost.mount(Host, {}, container));
    // The reply below is short: the message can't reach the top yet, so the list rests at its end.
    yield* Effect.promise(() => expectBrowser.poll(() => rowTop(container, TARGET)).toBe(220));
    // The reply's image loads: the message now reaches the top.
    grow(container, '[data-row="row-29"]', "600px");
    yield* Effect.promise(() => expectBrowser.poll(() => rowTop(container, TARGET)).toBe(0));
    // An earlier turn's image loads and the header grows: the message stays at the top.
    grow(container, '[data-row="row-26"]', "300px");
    grow(container, "[data-testid=header]", "200px");
    yield* Effect.promise(() => expectBrowser.poll(() => rowTop(container, TARGET)).toBe(0));
    // A later image doesn't carry it off the top either.
    grow(container, '[data-row="row-28"]', "500px");
    yield* Effect.promise(() => expectBrowser.poll(() => rowTop(container, TARGET)).toBe(0));
    expect(rowTop(container, TARGET)).toBe(0);
  }),
);
