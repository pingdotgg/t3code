import {
  PULL_HOLD_MS,
  PULL_SPEED_WINDOW_MS,
  PULL_THRESHOLD,
  STRETCH_PULL_TRAVEL,
  isPullActionEnabled,
  isPullReady,
  pointPullAction,
  samplePull,
  selectedPullAction,
  trackPull,
  type PullSamples,
} from "@t3tools/client-runtime/pull-action-wheel";
import { Platform } from "nitro-ui-core";

import { impactHaptic, selectionHaptic } from "../../ui/uikit.ts";

// Android reports the finger's unscrolled travel, which its stretch turns into less movement.
const DISTANCE_SCALE = Platform.OS === "android" ? PULL_THRESHOLD / STRETCH_PULL_TRAVEL : 1;
const EMERGE_AT = 0.25;
const OPEN_AT = 0.6;
const RELEASE_MS = 180;

export const PULL_STAGE_HIDDEN = 0;
export const PULL_STAGE_EMERGING = 1;
export const PULL_STAGE_OPEN = 2;

export interface PullBarView {
  readonly stage: number;
  readonly selected: number;
  /** The last action picked, so the lens stays put while nothing is. */
  readonly shown: number;
  readonly ready: boolean;
  readonly enabledMask: number;
}

/** The bar that draws a pull: it follows `distance` natively and re-renders only on `view`. */
export interface PullBarSink {
  readonly count: number;
  readonly defaultIndex: number;
  /** Which actions can run, read as each pull begins. */
  readonly enabledMask: () => number;
  readonly distance: (distance: number) => void;
  readonly view: (view: PullBarView) => void;
  readonly release: (durationMs: number) => void;
  readonly run: (index: number) => void;
}

function pullStage(distance: number) {
  if (distance < PULL_THRESHOLD * EMERGE_AT) return PULL_STAGE_HIDDEN;
  return distance < PULL_THRESHOLD * OPEN_AT ? PULL_STAGE_EMERGING : PULL_STAGE_OPEN;
}

/**
 * apps/mobile's usePullActionWheel without Reanimated. Nitro runs JavaScript on the UI thread and
 * ScrollPullView calls in synchronously from the gesture, so each move updates this state before
 * the next one, and a release is judged on exactly what the last move showed. React only hears of
 * changes to the stage, the pick or readiness.
 */
export function createPullController() {
  let sink: PullBarSink | null = null;
  let pulling = false;
  let distance = 0;
  let crossedAt: number | null = null;
  let samples: PullSamples = [];
  let ready = false;
  let pointed = -1;
  let enabledMask = 0;
  let frame: number | null = null;
  let resetTimer: ReturnType<typeof setTimeout> | undefined;
  let view: PullBarView = {
    stage: PULL_STAGE_HIDDEN,
    selected: -1,
    shown: 0,
    ready: false,
    enabledMask: 0,
  };

  const publish = (next: Omit<PullBarView, "shown" | "enabledMask">) => {
    if (
      next.stage === view.stage &&
      next.selected === view.selected &&
      next.ready === view.ready &&
      enabledMask === view.enabledMask
    ) {
      return;
    }
    view = {
      ...next,
      shown: next.selected >= 0 ? next.selected : view.shown,
      enabledMask,
    };
    sink?.view(view);
  };

  const steer = (target: PullBarSink, dx: number, dy: number, tick: boolean) => {
    pointed = pointPullAction(dx, dy, pointed, target.count, target.defaultIndex);
    const next = selectedPullAction(pointed, enabledMask);
    if (next !== view.selected && tick && next >= 0) selectionHaptic();
    return next;
  };

  const settle = (selected: number, now: number) => {
    const next = isPullReady(crossedAt, samples, now);
    if (next && !ready && selected >= 0) impactHaptic();
    ready = next;
    return next;
  };

  const stopWatching = () => {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
  };

  // A finger that stops past the threshold sends no more moves, so the hold and the speed's decay
  // to zero are checked each frame until they can no longer change readiness.
  const watch = () => {
    if (frame !== null) return;
    const tick = () => {
      frame = null;
      if (!pulling || crossedAt === null) return;
      const now = performance.now();
      publish({
        stage: pullStage(distance),
        selected: view.selected,
        ready: settle(view.selected, now),
      });
      const last = samples.at(-1)?.at ?? 0;
      if (now < crossedAt + PULL_HOLD_MS || now < last + PULL_SPEED_WINDOW_MS) {
        frame = requestAnimationFrame(tick);
      }
    };
    frame = requestAnimationFrame(tick);
  };

  const pull = (rawDistance: number, dx: number, dy: number) => {
    const target = sink;
    if (target === null) return;
    if (!pulling) {
      pulling = true;
      clearTimeout(resetTimer);
      crossedAt = null;
      samples = [];
      ready = false;
      pointed = -1;
      enabledMask = target.enabledMask();
    }
    distance = rawDistance * DISTANCE_SCALE;
    const now = performance.now();
    samples = distance > 0 ? samplePull(samples, now, dy) : [];
    crossedAt = trackPull(crossedAt, distance, PULL_THRESHOLD, now);
    const selected = steer(target, dx, dy, crossedAt !== null);
    target.distance(distance);
    publish({ stage: pullStage(distance), selected, ready: settle(selected, now) });
    if (crossedAt !== null) watch();
    else stopWatching();
  };

  const release = (released: boolean) => {
    const target = sink;
    if (!pulling || target === null) return;
    const index = view.selected;
    const run =
      released &&
      settle(index, performance.now()) &&
      index >= 0 &&
      isPullActionEnabled(enabledMask, index);
    pulling = false;
    stopWatching();
    crossedAt = null;
    samples = [];
    ready = false;
    distance = 0;
    publish({ stage: view.stage, selected: index, ready: false });
    target.release(RELEASE_MS);
    resetTimer = setTimeout(() => {
      if (pulling) return;
      pointed = -1;
      publish({ stage: PULL_STAGE_HIDDEN, selected: -1, ready: false });
    }, RELEASE_MS);
    if (run) target.run(index);
  };

  return {
    pull,
    release,
    /** Connects the bar; returns the disconnect. */
    attach: (next: PullBarSink) => {
      sink = next;
      return () => {
        if (sink !== next) return;
        release(false);
        sink = null;
      };
    },
  };
}

export type PullController = ReturnType<typeof createPullController>;
