import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect as expectElement } from "vite-plus/test";

import { RenderPierreFile } from "./pierreDiff.ts";

const text = Array.from({ length: 2000 }, (_, index) => `const line${index} = ${index};`).join(
  "\n",
);

// Lines of different lengths, so wrapped rows are of heights a view must measure.
const wrapped = Array.from(
  { length: 600 },
  (_, index) => `const line${index} = "${"word ".repeat((index % 7) * 40)}";`,
).join("\n");

const Host = Html.component({
  name: "FileScrollHost",
  props: Schema.Struct({
    positionKey: Schema.String,
    revealLine: Schema.Number,
    wrap: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    h.div
      .class("t3-pierre-diff h-[400px] overflow-auto")
      .attr("data-scroller", "")
      .onMount(
        RenderPierreFile({
          fileName: "linked.ts",
          contents: h.props.wrap === true ? wrapped : text,
          theme: "dark",
          wrap: h.props.wrap === true,
          positionKey: h.props.positionKey,
          revealLine: h.props.revealLine,
        }),
      ),
});

const poll = <A>(read: () => A) => expectElement.poll(read, { timeout: 20_000 });
const scroller = () => document.querySelector<HTMLElement>("[data-scroller]");
/** The line at the top of the view, and how far the view is past its top. */
const reading = () => {
  const list = scroller();
  const rows = list
    ?.querySelector("diffs-container")
    ?.shadowRoot?.querySelectorAll<HTMLElement>("[data-content] [data-line]");
  const viewportTop = list?.getBoundingClientRect().top ?? 0;
  const row = [...(rows ?? [])].find((row) => row.getBoundingClientRect().bottom > viewportTop);
  return row === undefined
    ? null
    : { line: Number(row.dataset["line"]), offset: viewportTop - row.getBoundingClientRect().top };
};
const topLine = () => reading()?.line ?? null;
/**
 * The view is at `read` again. Not its scroll offset: rows the first view measured as it was
 * scrolled are estimated anew, so the same line can be a few pixels further down the file.
 */
const backAt = (read: ReturnType<typeof reading>) =>
  poll(() => {
    const now = reading();
    return now !== null && now.line === read?.line && Math.abs(now.offset - read.offset) < 1;
  }).toBe(true);

const shown = (props: typeof Host.props.Type) =>
  Effect.acquireRelease(
    Effect.sync(() => document.body.appendChild(document.createElement("div"))),
    (container) => Effect.sync(() => container.remove()),
  ).pipe(Effect.tap((container) => Layer.build(BrowserHost.mount(Host, props, container))));

// The view sizes rows as they come into view, so it grows as it is scrolled.
const readTo = (top: number) =>
  Effect.promise(async () => {
    await poll(() => {
      const list = scroller()!;
      list.scrollTop = Math.min(top, list.scrollTop + 2000);
      return list.scrollTop;
    }).toBe(top);
    // The view goes on placing the rows it measured for a few frames, without scrolling.
    let last: string | undefined;
    for (let frame = 0; frame < 60; frame++) {
      await new Promise(requestAnimationFrame);
      const now = JSON.stringify(reading());
      if (now === last) break;
      last = now;
    }
    // The place is saved the frame after the view draws.
    await new Promise(requestAnimationFrame);
  });

it.live("a file shown again goes back to where it was read, as apps/web", () =>
  Effect.gen(function* () {
    const props = { positionKey: "env:thread:/repo:plain.ts", revealLine: 0 };
    const read = yield* Effect.scoped(
      Effect.andThen(Effect.andThen(shown(props), readTo(4000)), Effect.sync(reading)),
    );
    expect(scroller()).toBeNull();
    expect(read?.line).toBeGreaterThan(150);
    yield* Effect.scoped(
      Effect.andThen(
        shown(props),
        Effect.promise(() => backAt(read)),
      ),
    );
  }),
);

it.live(
  "a file moved from the dialog to the panel keeps its reading position, as apps/web (#69320)",
  () =>
    Effect.gen(function* () {
      const props = { positionKey: "env:thread:/repo:moved.ts", revealLine: 0 };
      const read = yield* Effect.scoped(
        Effect.gen(function* () {
          const container = yield* shown(props);
          yield* readTo(4000);
          const read = reading();
          // A closing dialog hides its contents before they unmount, which reads a scroll of 0.
          container.style.display = "none";
          return read;
        }),
      );
      expect(read?.line).toBeGreaterThan(150);
      yield* Effect.scoped(
        Effect.andThen(
          shown(props),
          Effect.promise(() => backAt(read)),
        ),
      );
    }),
);

it.live("a file opened from a line link comes back where it was read, as apps/web (#65716)", () =>
  Effect.gen(function* () {
    const props = { positionKey: "env:thread:/repo:linked.ts", revealLine: 200 };
    const read = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* shown(props);
        yield* Effect.promise(() => poll(() => scroller()?.scrollTop ?? 0).toBeGreaterThan(1000));
        // A wheel event is how the user takes the scroll position over from the reveal.
        scroller()!.dispatchEvent(new WheelEvent("wheel"));
        yield* readTo(6000);
        return reading();
      }),
    );
    // Not the revealed line, which sits in the middle of the view.
    expect(read?.line).toBeGreaterThan(250);
    yield* Effect.scoped(
      Effect.andThen(
        shown(props),
        Effect.promise(() => backAt(read)),
      ),
    );
  }),
);

it.live(
  "a wrapped file shown again goes back to the line it was read at, as apps/web (#68428)",
  () =>
    Effect.gen(function* () {
      const props = { positionKey: "env:thread:/repo:wrapped.ts", revealLine: 0, wrap: true };
      const read = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* shown(props);
          yield* readTo(20_000);
          return topLine();
        }),
      );
      expect(read).toBeGreaterThan(20);
      yield* Effect.scoped(
        Effect.andThen(
          shown(props),
          Effect.promise(() => poll(topLine).toBe(read)),
        ),
      );
    }),
);
