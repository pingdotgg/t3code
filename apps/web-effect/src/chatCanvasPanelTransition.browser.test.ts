import { Router } from "effect/ui";
import { BrowserHost } from "effect/ui/html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { page } from "vite-plus/test/browser";

import { AppNoDeps, appHostLayer } from "./components/App.ts";
import { AppRoute } from "./routes.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import * as SettingsCoreApiFixtures from "./services/SettingsCoreApi.test-fixtures.ts";

const layer = SettingsCoreApiFixtures.makeMemory({
  client: { panelAnimationDurationMs: 400 },
}).pipe(
  Layer.provideMerge(LayersFixtures.makeBrowser({ url: "/local/thread-1" })),
  Layer.merge(appHostLayer),
);

const SETUP = { timeout: 30_000 };

const mountApp = Effect.gen(function* () {
  // Ten times the longest panel animation, so a jump stands out from the panel's own motion.
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const style = document.head.appendChild(document.createElement("style"));
      style.textContent = "[data-layout-panel] { transition-duration: 4s !important; }";
      return style;
    }),
    (style) => Effect.sync(() => style.remove()),
  );
  const container = yield* Effect.acquireRelease(
    Effect.sync(() => document.body.appendChild(document.createElement("div"))),
    (container) => Effect.sync(() => container.remove()),
  );
  yield* Layer.build(BrowserHost.mount(AppNoDeps, Router.props(AppRoute), container));
});

const step = <A>(run: () => Promise<A>) => Effect.promise(run);

const nextFrame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));

const element = (selector: string) => {
  const found = document.querySelector(selector);
  return found instanceof HTMLElement ? found : null;
};

const panelTransitions = () =>
  document
    .getAnimations()
    .filter(
      (animation): animation is CSSTransition =>
        animation instanceof CSSTransition &&
        animation.transitionProperty === "width" &&
        animation.playState === "running",
    );

interface Frame {
  readonly canvas: number;
  readonly left: number;
  readonly width: number;
  readonly cardShown: boolean;
}

/** The chat lane as painted: the composer's left edge and width in the canvas. */
const sampleLane = (): Frame => {
  const canvas = element("[data-chat-canvas]");
  const composer = canvas?.querySelector("[data-chat-composer-surface]");
  if (!canvas || !(composer instanceof HTMLElement)) throw new Error("No chat lane");
  const canvasBox = canvas.getBoundingClientRect();
  const lane = composer.getBoundingClientRect();
  const card = document.querySelector("[data-thread-details-card]");
  return {
    canvas: canvasBox.width,
    left: lane.left - canvasBox.left,
    width: lane.width,
    cardShown: card instanceof HTMLElement && card.getBoundingClientRect().width > 0,
  };
};

/**
 * Presses `toggle` and samples the lane each frame until the panel's width transition ends. While
 * the canvas resizes, a ResizeObserver made after the app's samples it once the app has written
 * that frame's lane, as it paints; frames where the canvas holds still are sampled in
 * requestAnimationFrame.
 */
const toggleAndSample = async (
  toggle: () => void,
  /** Presses `toggle` again at the first frame this accepts, reversing the transition midway. */
  reverseAt?: (frame: Frame) => boolean,
) => {
  const canvas = element("[data-chat-canvas]");
  if (!canvas) throw new Error("No chat canvas");
  const frames = [sampleLane()];
  const observer = new ResizeObserver(() => frames.push(sampleLane()));
  observer.observe(canvas);
  toggle();
  let started = false;
  let settledFrames = 0;
  let reversed = false;
  while (settledFrames < 4 && frames.length < 1000) {
    await nextFrame();
    const running = panelTransitions();
    started ||= running.length > 0;
    settledFrames = started && running.length === 0 ? settledFrames + 1 : 0;
    if (canvas.getBoundingClientRect().width === frames.at(-1)?.canvas) frames.push(sampleLane());
    const last = frames.at(-1);
    if (reverseAt && !reversed && last && reverseAt(last)) {
      reversed = true;
      settledFrames = 0;
      toggle();
    }
  }
  observer.disconnect();
  return frames;
};

/** The largest frame-to-frame change in the lane beyond the canvas's own change that frame. */
const largestJump = (frames: ReadonlyArray<Frame>) =>
  Math.max(
    ...frames.slice(1).map((frame, index) => {
      const previous = frames[index];
      if (!previous) return 0;
      const moved = Math.abs(frame.canvas - previous.canvas);
      return Math.max(
        Math.abs(frame.left - previous.left) - moved,
        Math.abs(frame.width - previous.width) - moved,
      );
    }),
  );

const pressToggleRightPanel = () => {
  const toggle = document.querySelector('button[aria-label^="Toggle right panel"]');
  if (!(toggle instanceof HTMLElement)) throw new Error("No right panel toggle");
  toggle.click();
};

/** apps/web's resolveChatCanvasLayout with its default 46rem chat, 3rem padding and 17.5rem card. */
const settledAsAppsWeb = (canvas: number, cardShown: boolean) => {
  const laneRight = cardShown ? canvas - 280 - 12 - 32 : canvas - 48;
  const width = Math.min(736, canvas - 96, laneRight - 48);
  return {
    left: Math.max(48, Math.min((canvas - width) / 2, laneRight - width)),
    width,
    cardShown,
  };
};

const settledLane = async () => {
  await nextFrame();
  await nextFrame();
  return sampleLane();
};

it.live.each([
  { name: "fits beside the open panel", viewport: 2000, fitsOpen: true },
  { name: "fits only while the panel is shut", viewport: 1500, fitsOpen: false },
])(
  "the chat lane moves without a jump as the right panel opens and closes, when the details card $name, as apps/web (#57215)",
  ({ viewport, fitsOpen }) =>
    Effect.gen(function* () {
      yield* step(() => page.viewport(viewport, 900));
      yield* mountApp;
      const before = yield* step(async () => {
        await expect.poll(() => sampleLane().cardShown, SETUP).toBe(true);
        return settledLane();
      });
      expect(before).toMatchObject(settledAsAppsWeb(before.canvas, true));

      const opening = yield* step(() => toggleAndSample(pressToggleRightPanel));
      const opened = yield* step(settledLane);
      const closing = yield* step(() => toggleAndSample(pressToggleRightPanel));
      const closed = yield* step(settledLane);

      expect(opening.length).toBeGreaterThan(20);
      expect(closing.length).toBeGreaterThan(20);
      expect(largestJump(opening)).toBeLessThan(2);
      expect(largestJump(closing)).toBeLessThan(2);
      expect(opened).toMatchObject(settledAsAppsWeb(opened.canvas, fitsOpen));
      expect(opened).toEqual(opening.at(-1));
      expect(closed).toEqual(closing.at(-1));
      expect(closed).toEqual(before);
    }).pipe(Effect.provide(layer)),
);

it.live(
  "the chat lane carries on from where it is when the right panel is shut while opening, as apps/web (#57215)",
  () =>
    Effect.gen(function* () {
      yield* step(() => page.viewport(1500, 900));
      yield* mountApp;
      const before = yield* step(async () => {
        await expect.poll(() => sampleLane().cardShown, SETUP).toBe(true);
        return settledLane();
      });
      const frames = yield* step(() =>
        toggleAndSample(pressToggleRightPanel, (frame) => frame.canvas <= 1000),
      );
      const closed = yield* step(settledLane);

      expect(Math.min(...frames.map((frame) => frame.canvas))).toBeLessThan(1000);
      expect(largestJump(frames)).toBeLessThan(2);
      expect(closed).toEqual(before);
    }).pipe(Effect.provide(layer)),
);
