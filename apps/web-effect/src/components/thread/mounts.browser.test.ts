import { Mount, UiSchema } from "effect/ui";
import { BrowserHost, Html } from "effect/ui/html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect as expectBrowser } from "vite-plus/test";

import { TrackMinimapGutter, TrackTimelineNavigation } from "./mounts.ts";

const HostMessage = UiSchema.TaggedEnum({ NavigatedUp: {} });

const navigationArgs = {
  scrollContainer: "[data-test-scroller]",
  hasEarlier: false,
  startRequest: 0,
  scrollRequest: 0,
};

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
            TrackTimelineNavigation(navigationArgs).pipe(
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

const ThreadHost = Html.component({
  name: "ComposerPageKeysHost",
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
    h.div.attr("data-thread-view", "").children(
      h.div
        .attr("data-test-scroller", "")
        .style({ height: "200px", overflowY: "auto" })
        .children(
          h.div
            .onMount(
              TrackTimelineNavigation(navigationArgs).pipe(
                Mount.map(() => HostMessage.NavigatedUp()),
              ),
            )
            .children(
              Array.from({ length: 80 }, (_, index) =>
                h.p.key(String(index)).children(`Line ${index}`),
              ),
            ),
        ),
      h.div
        .attr("data-chat-composer-surface", "true")
        .children(
          h.div.attr("contenteditable", "true").attr("data-test-prompt", "").children("Hi"),
        ),
    ),
});

it.live(
  "PageDown in the composer pages the timeline, and PageUp lets go of its end, as apps/web",
  () =>
    Effect.gen(function* () {
      navigations = 0;
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (element) => Effect.sync(() => element.remove()),
      );
      yield* Layer.build(BrowserHost.mount(ThreadHost, {}, container));
      const scroller = yield* Effect.promise(async () => {
        await expectBrowser
          .poll(() => container.querySelector("[data-test-scroller] p"))
          .not.toBe(null);
        const element = container.querySelector<HTMLElement>("[data-test-scroller]");
        if (element === null) throw new Error("no scroller");
        return element;
      });
      const prompt = container.querySelector<HTMLElement>("[data-test-prompt]");
      prompt?.focus();
      const key = (type: "keydown" | "keyup", name: string) =>
        prompt?.dispatchEvent(
          new KeyboardEvent(type, { key: name, bubbles: true, cancelable: true }),
        );
      key("keydown", "PageDown");
      key("keyup", "PageDown");
      yield* Effect.promise(() =>
        expectBrowser.poll(() => scroller.scrollTop, { timeout: 2_000 }).toBeGreaterThan(100),
      );
      const paged = scroller.scrollTop;
      key("keydown", "PageUp");
      key("keyup", "PageUp");
      yield* Effect.promise(() =>
        expectBrowser.poll(() => scroller.scrollTop, { timeout: 2_000 }).toBeLessThan(paged),
      );
      expect(navigations).toBeGreaterThan(0);
    }),
);

const HomeMessage = UiSchema.TaggedEnum({ PressedHome: {}, Navigated: {} });

let homes = 0;

const HomeHost = Html.component({
  name: "ComposerHomeHost",
  model: Schema.Struct({ startRequest: Schema.Number }),
  message: HomeMessage,
  props: Schema.Struct({ lines: Schema.Number, hasEarlier: Schema.Boolean }),
}).make({
  init: () => ({ startRequest: 0 }),
  update: {
    PressedHome: ($) => {
      homes++;
      return $.evolve({ startRequest: (count) => count + 1 });
    },
    Navigated: ($) => $.model,
  },
  view: (h, model) =>
    h.div.attr("data-thread-view", "").children(
      h.div
        .attr("data-test-scroller", "")
        .style({ height: "200px", overflowY: "auto" })
        .children(
          h.div
            .onMount(
              TrackTimelineNavigation({
                ...navigationArgs,
                hasEarlier: h.props.hasEarlier,
                startRequest: model.startRequest,
              }).pipe(
                Mount.map((navigation) =>
                  navigation === "home" ? HomeMessage.PressedHome() : HomeMessage.Navigated(),
                ),
              ),
            )
            .children(
              Array.from({ length: h.props.lines }, (_, index) =>
                h.p.key(String(index)).children(`Line ${index}`),
              ),
            ),
        ),
      h.div
        .attr("data-chat-composer-surface", "true")
        .children(
          h.div.attr("contenteditable", "true").attr("data-test-prompt", "").children("Hi"),
        ),
    ),
});

const mountHomeHost = (props: { lines: number; hasEarlier: boolean }) =>
  Effect.gen(function* () {
    homes = 0;
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (element) => Effect.sync(() => element.remove()),
    );
    yield* Layer.build(BrowserHost.mount(HomeHost, props, container));
    return yield* Effect.promise(async () => {
      await expectBrowser
        .poll(() => container.querySelector("[data-test-scroller] p"))
        .not.toBe(null);
      const scroller = container.querySelector<HTMLElement>("[data-test-scroller]");
      const prompt = container.querySelector<HTMLElement>("[data-test-prompt]");
      if (scroller === null || prompt === null) throw new Error("no scroller");
      prompt.focus();
      const home = () => {
        const event = new KeyboardEvent("keydown", {
          key: "Home",
          bubbles: true,
          cancelable: true,
        });
        prompt.dispatchEvent(event);
        return event.defaultPrevented;
      };
      return { scroller, home };
    });
  });

it.live("Home in the composer eases the timeline to its start, as apps/web (#55127)", () =>
  Effect.gen(function* () {
    const { scroller, home } = yield* mountHomeHost({ lines: 200, hasEarlier: false });
    scroller.scrollTop = scroller.scrollHeight;
    yield* nextFrame;
    const end = scroller.scrollTop;
    expect(home()).toBe(true);
    const passed: Array<number> = [];
    yield* Effect.promise(() =>
      expectBrowser
        .poll(
          () => {
            passed.push(scroller.scrollTop);
            return scroller.scrollTop;
          },
          { timeout: 3_000, interval: 16 },
        )
        .toBe(0),
    );
    expect(homes).toBe(1);
    // A jump would go straight from the end to the top.
    expect(passed.some((top) => top > 0 && top < end)).toBe(true);
  }),
);

it.live(
  "Home in the composer asks for older history when the timeline can't scroll yet, and else leaves it to the prompt, as apps/web (#55127)",
  () =>
    Effect.gen(function* () {
      const settled = yield* mountHomeHost({ lines: 2, hasEarlier: false });
      expect(settled.home()).toBe(false);
      const loadable = yield* mountHomeHost({ lines: 2, hasEarlier: true });
      expect(loadable.home()).toBe(true);
      yield* Effect.promise(() => expectBrowser.poll(() => homes, { timeout: 2_000 }).toBe(1));
    }),
);

const GutterMessage = UiSchema.TaggedEnum({ Measured: { band: Schema.String } });
const bands: Array<string> = [];

const GutterHost = Html.component({
  name: "MinimapGutterHost",
  model: Schema.Struct({}),
  message: GutterMessage,
}).make({
  init: () => ({}),
  update: {
    Measured: ($, { band }) => {
      bands.push(band);
      return $.model;
    },
  },
  view: (h) =>
    h.section
      .attr("data-test-canvas", "")
      .style({ position: "relative", display: "flex", flexDirection: "column", height: "300px" })
      .children(
        h.header.style({ height: "52px", flex: "none" }),
        h.div
          .attr("data-thread-timeline", "")
          .style({ flex: "1", minHeight: "0", overflowY: "auto" })
          .children(
            h.div
              .attr("data-timeline-lane", "")
              .style({ maxWidth: "400px", margin: "0 auto", height: "600px" }),
          ),
        h.div.style({ height: "80px", flex: "none" }),
        h.nav
          .style({ position: "absolute", top: "0", left: "0" })
          .onMount(
            TrackMinimapGutter({}).pipe(Mount.map((band) => GutterMessage.Measured({ band }))),
          ),
      ),
});

it.live(
  "the minimap fills the gutter beside the chat lane down to the composer, reporting what fits, as apps/web (#55355)",
  () =>
    Effect.gen(function* () {
      bands.length = 0;
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const element = document.body.appendChild(document.createElement("div"));
          element.style.width = "500px";
          return element;
        }),
        (element) => Effect.sync(() => element.remove()),
      );
      yield* Layer.build(BrowserHost.mount(GutterHost, {}, container));
      const nav = yield* Effect.promise(async () => {
        await expectBrowser.poll(() => bands.at(-1)).toBe("persistent");
        const element = container.querySelector<HTMLElement>("nav");
        if (element === null) throw new Error("no minimap");
        return element;
      });
      // (500 - 400) / 2 beside the lane; the composer's 80px stays clear below.
      expect(nav.style.width).toBe("50px");
      expect(nav.style.bottom).toBe("80px");

      container.style.width = "494px";
      yield* Effect.promise(() => expectBrowser.poll(() => bands.at(-1)).toBe("navigation"));
      container.style.width = "460px";
      yield* Effect.promise(() => expectBrowser.poll(() => bands.at(-1)).toBe("narrow"));
      expect(nav.style.width).toBe("30px");
      container.style.width = "400px";
      yield* Effect.promise(() => expectBrowser.poll(() => bands.at(-1)).toBe("none"));
      expect(bands).toEqual(["persistent", "navigation", "narrow", "none"]);
    }),
);
