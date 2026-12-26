import { metrics } from "@t3tools/client-runtime/state/wrapped-stage";
import { WRAPPED_CSS } from "@t3tools/client-runtime/state/wrapped-styles";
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
