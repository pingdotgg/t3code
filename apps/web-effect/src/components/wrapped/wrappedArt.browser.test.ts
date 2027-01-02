import { metrics } from "@t3tools/client-runtime/state/wrapped-stage";
import { WRAPPED_CSS } from "@t3tools/client-runtime/state/wrapped-styles";
import { blockAt, layThread } from "@t3tools/client-runtime/state/wrapped-thread";
import { buildWrappedReport } from "@t3tools/shared/wrappedReport";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as UiSchema from "effect/ui/UiSchema";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import { expect as expectElement, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { WRAPPED_AWAY_HISTORY } from "../../../testkit/fixtures/Wrapped.ts";
import { messagesFor } from "../../i18n/messages.ts";
import {
  headlineSize,
  LapPoint,
  longestThreadSlide,
  ThreadPoint,
  workdaySlide,
} from "./wrappedArt.ts";

const report = buildWrappedReport([WRAPPED_AWAY_HISTORY], "UTC");
/** A wide, short screen, where the workday's clock is as tall as it can be and leaves room. */
const STAGES = { longestThread: { w: 1280, h: 800 }, workday: { w: 1600, h: 680 } } as const;
const vpOf = (slide: keyof typeof STAGES) => metrics(STAGES[slide].w, STAGES[slide].h, false);
const m = messagesFor("en");

const SlideMessage = UiSchema.TaggedEnum({
  PointedThread: { point: ThreadPoint },
  PointedLap: { point: LapPoint },
});

/** One slide alone on a stage of the story's size, with the story's stylesheet and palette. */
const Slide = Html.component({
  name: "WrappedSlideAlone",
  props: Schema.Struct({ slide: Schema.Literals(["longestThread", "workday"]) }),
  model: Schema.Struct({ thread: ThreadPoint, lap: LapPoint }),
  message: SlideMessage,
}).make({
  init: () => ({ thread: null, lap: null }),
  update: {
    PointedThread: ($, { point }) => $.evolve({ thread: point }),
    PointedLap: ($, { point }) => $.evolve({ lap: point }),
  },
  view: (h, model) =>
    h.div
      .style({
        position: "relative",
        width: `${STAGES[h.props.slide].w}px`,
        height: `${STAGES[h.props.slide].h}px`,
        "--hg-bg": "#10142A",
        "--hg-ink": "#F4EFE6",
        "--hg-dim": "#9AA0B4",
        "--hg-accent": "#FF8552",
      })
      .children(
        h.props.slide === "longestThread"
          ? longestThreadSlide(h, {
              report,
              vp: vpOf("longestThread"),
              m,
              locale: "en",
              title: "One thread.",
              point: model.thread,
              threadTitle: () => "Port the importer",
              onPoint: (point) => SlideMessage.PointedThread({ point }),
            })
          : workdaySlide(h, {
              report,
              vp: vpOf("workday"),
              m,
              locale: "en",
              point: model.lap,
              threadTitle: () => undefined,
              onPoint: (point) => SlideMessage.PointedLap({ point }),
            }),
      ),
});

/** Mounts a slide for the test's scope, with the story's stylesheet, and time on a fake clock. */
const mountSlide = (slide: "longestThread" | "workday") =>
  Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        vi.useFakeTimers({
          toFake: ["performance", "requestAnimationFrame", "cancelAnimationFrame"],
        });
        const style = document.head.appendChild(document.createElement("style"));
        style.textContent = WRAPPED_CSS;
        return style;
      }),
      (style) =>
        Effect.sync(() => {
          style.remove();
          vi.useRealTimers();
        }),
    );
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    yield* Layer.build(BrowserHost.mount(Slide, { slide }, container));
    return container;
  });

const step = <A>(run: () => Promise<A>) => Effect.promise(run);

/** Waits for the view to show what a pointer read, running the frames it renders in. */
const shows = (locator: ReturnType<typeof page.getByText>, shown: boolean) =>
  step(() =>
    expectElement
      .poll(() => {
        vi.advanceTimersToNextFrame();
        return locator.query() !== null;
      })
      .toBe(shown),
  );

/** Moves a mouse to `x`, `y` of `node`, as the browser reports a move. */
const moveMouse = (node: Element, x: number, y: number) => {
  const box = node.getBoundingClientRect();
  node.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      pointerType: "mouse",
      clientX: box.left + x,
      clientY: box.top + y,
    }),
  );
  vi.advanceTimersToNextFrame();
};

it.live(
  "a mouse on a block of the grown longest thread shows the thread's title, read by its own hit-test",
  () =>
    Effect.gen(function* () {
      const container = yield* mountSlide("longestThread");
      const art = yield* step(async () => {
        await expectElement
          .poll(() => container.querySelector<HTMLElement>("[data-wrapped-art=longestThread]"))
          .not.toBeNull();
        return container.querySelector<HTMLElement>("[data-wrapped-art=longestThread]")!;
      });
      // The thread is laid out once the browser has measured its room.
      const thread = layThread(report.longestThread!, art.clientWidth, art.clientHeight);
      yield* step(() =>
        expectElement
          .poll(() => art.querySelector("canvas")!.width)
          .toBe(Math.round(thread.w * Math.min(window.devicePixelRatio || 1, 2))),
      );
      // Where client-runtime's own hit-test finds a block on a canvas this size.
      const spot = (() => {
        for (let y = 0; y < art.clientHeight; y += 4) {
          for (let x = 0; x < art.clientWidth; x += 4) {
            if (blockAt(thread, x, y) !== null) return { x, y };
          }
        }
        return null;
      })();
      assert.isNotNull(spot);
      const title = page.getByText("Port the importer", { exact: true });
      // While the thread still grows, nothing can be read.
      moveMouse(art, spot!.x, spot!.y);
      yield* shows(title, false);
      vi.advanceTimersByTime(3000);
      moveMouse(art, spot!.x, spot!.y);
      yield* shows(title, true);
      art.dispatchEvent(new PointerEvent("pointerleave", { pointerType: "mouse" }));
      yield* shows(title, false);
    }).pipe(Effect.scoped),
);

it.live("the workday's sentence grows to fit beside the clock, and its numbers count up once", () =>
  Effect.gen(function* () {
    const container = yield* mountSlide("workday");
    const heading = page.getByRole("heading", {
      name: /^Your agents worked \d+ hours in one day\.$/,
    });
    yield* step(() => expectElement.element(heading).toBeVisible());
    const size = Number.parseFloat(heading.element().style.fontSize);
    assert.isAbove(size, headlineSize(vpOf("workday")));
    const laps = (report.workday!.agentHours / 24).toLocaleString("en", {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    });
    const clock = container.querySelector("[data-wrapped-art=workday]")!;
    const shown = () =>
      [...clock.querySelectorAll("[aria-hidden=true]")].map((node) => node.textContent);
    assert.include(shown(), "0.0");
    vi.advanceTimersByTime(4000);
    assert.include(shown(), laps);
    assert.notInclude(shown(), "0.0");
  }).pipe(Effect.scoped),
);
