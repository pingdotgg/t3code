import { Mount, UiSchema } from "effect/ui";
import { BrowserHost, Html } from "effect/ui/html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect as expectBrowser } from "vite-plus/test";

import { ForwardMinimapWheel, TrackTimelineNavigation } from "./mounts.ts";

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

it.live("a scroll key in a popped-out thread's window lets go of the live end, as apps/web", () =>
  Effect.gen(function* () {
    navigations = 0;
    const popout = yield* Effect.acquireRelease(
      Effect.sync(() => window.open("about:blank", "", "popup,width=400,height=300")),
      (opened) => Effect.sync(() => opened?.close()),
    );
    if (popout === null) throw new Error("could not open test pop-out");
    const container = popout.document.body.appendChild(popout.document.createElement("div"));
    yield* Layer.build(BrowserHost.mount(Host, {}, container));
    const line = yield* Effect.promise(async () => {
      await expectBrowser
        .poll(() => container.querySelector("[data-test-scroller] p"))
        .not.toBe(null);
      return container.querySelector("[data-test-scroller] p")!;
    });
    expect(line).not.toBeInstanceOf(Element);
    const view = popout as typeof window;
    line.dispatchEvent(new view.KeyboardEvent("keydown", { bubbles: true, key: "PageUp" }));
    yield* Effect.promise(() =>
      expectBrowser.poll(() => navigations, { timeout: 2_000 }).toBeGreaterThan(0),
    );
  }),
);

const MinimapHost = Html.component({
  name: "MinimapWheelHost",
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
    h.div.style({ position: "relative" }).children(
      h.div
        .attr("data-thread-timeline", "")
        .style({ height: "100px", overflowY: "auto" })
        .children(
          h.div
            .onMount(
              TrackTimelineNavigation({
                ...navigationArgs,
                scrollContainer: "[data-thread-timeline]",
              }).pipe(Mount.map(() => HostMessage.NavigatedUp())),
            )
            .children(
              Array.from({ length: 40 }, (_, index) =>
                h.p.key(String(index)).children(`Line ${index}`),
              ),
            ),
        ),
      h.div.attr("data-test-minimap", "").onMount(ForwardMinimapWheel()).children("minimap"),
    ),
});

it.live("a diagonal wheel over the minimap scrolls the timeline up and lets go, as apps/web", () =>
  Effect.gen(function* () {
    navigations = 0;
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (element) => Effect.sync(() => element.remove()),
    );
    yield* Layer.build(BrowserHost.mount(MinimapHost, {}, container));
    const scroller = yield* Effect.promise(async () => {
      await expectBrowser
        .poll(() => container.querySelector("[data-thread-timeline] p"))
        .not.toBe(null);
      const element = container.querySelector<HTMLElement>("[data-thread-timeline]");
      if (element === null) throw new Error("no scroller");
      return element;
    });
    scroller.scrollTop = scroller.scrollHeight;
    yield* nextFrame;
    const start = scroller.scrollTop;
    const wheel = new WheelEvent("wheel", { deltaX: 180, deltaY: -100, cancelable: true });
    container.querySelector("[data-test-minimap]")?.dispatchEvent(wheel);
    expect(wheel.defaultPrevented).toBe(true);
    expect(scroller.scrollTop).toBeLessThan(start);
    yield* Effect.promise(() =>
      expectBrowser.poll(() => navigations, { timeout: 2_000 }).toBeGreaterThan(0),
    );
  }),
);

it.live(
  "middle-button autoscroll lets go of the live end once the timeline moves up, as apps/web",
  () =>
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
        return container.querySelector<HTMLElement>("[data-test-scroller]")!;
      });
      scroller.scrollTop = scroller.scrollHeight;
      yield* nextFrame;

      // Click-to-scroll mode releases the button before the page scrolls; a press alone keeps up.
      scroller.dispatchEvent(
        new PointerEvent("pointerdown", { button: 1, pointerType: "mouse", bubbles: true }),
      );
      scroller.dispatchEvent(
        new PointerEvent("pointerup", { button: 1, pointerType: "mouse", bubbles: true }),
      );
      yield* nextFrame;
      expect(navigations).toBe(0);
      scroller.scrollTop -= 40;
      yield* Effect.promise(() =>
        expectBrowser.poll(() => navigations, { timeout: 2_000 }).toBeGreaterThan(0),
      );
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
  props: Schema.Struct({ lines: Schema.Number, hasEarlier: Schema.Boolean, draft: Schema.String }),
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
          h.div
            .attr("contenteditable", "true")
            .attr("data-test-prompt", "")
            .children(h.props.draft),
        ),
    ),
});

const mountHomeHost = ({
  draft = "",
  ...rest
}: {
  lines: number;
  hasEarlier: boolean;
  draft?: string;
}) =>
  Effect.gen(function* () {
    const props = { ...rest, draft };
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

it.live("Home in a composer holding a draft stays with the prompt's caret, as apps/web", () =>
  Effect.gen(function* () {
    const { scroller, home } = yield* mountHomeHost({ lines: 200, hasEarlier: true, draft: "Hi" });
    scroller.scrollTop = scroller.scrollHeight;
    yield* nextFrame;
    const end = scroller.scrollTop;
    expect(home()).toBe(false);
    yield* nextFrame;
    expect(scroller.scrollTop).toBe(end);
    expect(homes).toBe(0);
  }),
);
