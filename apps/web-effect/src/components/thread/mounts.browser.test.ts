import { Mount, UiSchema } from "effect/ui";
import { BrowserHost, Html } from "effect/ui/html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect as expectBrowser } from "vite-plus/test";

import { TrackTimelineNavigation } from "./mounts.ts";

const HostMessage = UiSchema.TaggedEnum({ NavigatedUp: {} });

let navigations = 0;

const nextFrame = Effect.promise(() => new Promise((resolve) => requestAnimationFrame(resolve)));

const Host = Html.component({
  name: "TimelineNavigationHost",
  model: Schema.Struct({}),
  message: HostMessage,
}).make({
  init: () => ({}),
  update: {
    NavigatedUp: ($) => {
      navigations++;
      return $.model;
    },
  },
  view: (h) =>
    h.div
      .attr("data-test-scroller", "")
      .style({ height: "100px", overflowY: "auto" })
      .children(
        h.div
          .onMount(
            TrackTimelineNavigation({ scrollContainer: "[data-test-scroller]" }).pipe(
              Mount.map(() => HostMessage.NavigatedUp()),
            ),
          )
          .children(
            Array.from({ length: 40 }, (_, index) =>
              h.p.key(String(index)).children(`Line ${index}`),
            ),
          ),
      ),
});

it.live("a text selection dragged past the top lets go of the live end, as apps/web (#51103)", () =>
  Effect.gen(function* () {
    navigations = 0;
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (element) => Effect.sync(() => element.remove()),
    );
    yield* Layer.build(BrowserHost.mount(Host, {}, container));
    const scroller = yield* Effect.promise(async () => {
      await expectBrowser
        .poll(() => container.querySelector("[data-test-scroller] p"))
        .not.toBe(null);
      const element = container.querySelector<HTMLElement>("[data-test-scroller]");
      if (element === null) throw new Error("no scroller");
      return element;
    });
    scroller.scrollTop = scroller.scrollHeight;
    yield* nextFrame;

    // The mouse is pressed on a line and a selection grows from it, then the list scrolls up.
    scroller.dispatchEvent(
      new PointerEvent("pointerdown", { button: 0, pointerType: "mouse", bubbles: true }),
    );
    const line = scroller.querySelectorAll("p")[30]?.firstChild;
    if (line) document.getSelection()?.setBaseAndExtent(line, 0, line, 4);
    scroller.scrollTop -= 40;
    yield* Effect.promise(() =>
      expectBrowser.poll(() => navigations, { timeout: 2_000 }).toBeGreaterThan(0),
    );

    // Released, the list's own scrolling does not count.
    window.dispatchEvent(new PointerEvent("pointerup", { button: 0, pointerType: "mouse" }));
    navigations = 0;
    scroller.scrollTop -= 40;
    // Scroll events go out with the next frame.
    yield* nextFrame;
    yield* nextFrame;
    expect(navigations).toBe(0);
    document.getSelection()?.removeAllRanges();
  }),
);
