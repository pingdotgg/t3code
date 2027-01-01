import { expect, it } from "vite-plus/test";

import type { NativeLayoutMetrics } from "../lib/reserved-regions";
import { createHingeMemory } from "./hinge-memory";

const metrics = (hasHinge?: boolean): NativeLayoutMetrics => ({
  width: 393,
  height: 852,
  ...(hasHinge === undefined ? {} : { hasHinge }),
  horizontalSizeClass: "compact",
  verticalBarEdge: "none",
  safeArea: { top: 59, bottom: 34, left: 0, right: 0 },
  reservedRegions: [],
});

/** The preferences of one installation, which every launch reads and a backup moves between phones. */
function installation(initial: string | null = null) {
  let saved: string | null | undefined = initial;
  const saves: Array<string | null> = [];
  return {
    saves,
    load: (value: string | null | undefined) => void (saved = value),
    launch(modelId: string | null, width = 393) {
      const settled = Promise.withResolvers<void>();
      const decided = Promise.withResolvers<boolean>();
      let isSettled = false;
      let draws = 0;
      // As in the app, a launch goes on seeing what it read.
      const read = saved;
      const memory = createHingeMemory({
        modelId,
        savedModel: () => (read === undefined ? saved : read),
        saveModel: (next) => {
          saves.push(next);
          saved = next;
        },
        isNarrow: () => width < 600,
        launchIsSettled: () => isSettled,
        whenLaunchSettled: () => settled.promise,
        hingeHadTime: () => decided.promise,
      });
      return {
        /** What the navigator asks on its first render; false makes it wait for the metrics. */
        readyAtOnce: memory.knownWithoutHinge,
        report: (next: NativeLayoutMetrics) => memory.receiveLayoutMetrics(next, () => draws++),
        draws: () => draws,
        turn: (next: number) => void (width = next),
        settle: async () => {
          isSettled = true;
          settled.resolve();
          await settled.promise;
        },
        /** The launch went quiet with the app on screen. */
        decide: async () => {
          decided.resolve(true);
          await decided.promise;
        },
        leave: async () => {
          decided.resolve(false);
          await decided.promise;
        },
      };
    },
  };
}

it("waits for the hinge on a phone model's first launch only", async () => {
  const phone = installation();
  const first = phone.launch("iPhone16,1");
  expect(first.readyAtOnce()).toBe(false);
  first.report(metrics(false));
  // The navigator waits for these, so they draw before the first frame.
  expect(first.draws()).toBe(1);
  await first.decide();

  const second = phone.launch("iPhone16,1");
  expect(second.readyAtOnce()).toBe(true);
  second.report(metrics(false));
  expect(second.draws()).toBe(0);
  await second.settle();
  expect(second.draws()).toBe(1);
  second.report(metrics(false));
  expect(second.draws()).toBe(2);
  await second.decide();
  expect(phone.saves).toEqual(["iPhone16,1"]);
});

it("asks again on another model, as after a restored backup", () => {
  const restored = installation("iPhone16,1").launch("iPhone19,4");
  expect(restored.readyAtOnce()).toBe(false);
});

it("draws a hinge that shows up after all at once, and waits again next time", () => {
  const phone = installation("iPhone19,4");
  const wrong = phone.launch("iPhone19,4");
  expect(wrong.readyAtOnce()).toBe(true);
  wrong.report(metrics(true));
  expect(wrong.draws()).toBe(1);
  wrong.report(metrics(true));
  expect(wrong.readyAtOnce()).toBe(false);
  expect(phone.saves).toEqual([null]);

  const next = phone.launch("iPhone19,4");
  expect(next.readyAtOnce()).toBe(false);
  next.report(metrics(true));
  expect(phone.saves).toEqual([null]);
});

it("saves nothing while a slow hinge can still show up, also when the app is left before", async () => {
  const fold = installation();
  const slow = fold.launch("iPhone19,4");
  slow.report(metrics(false));
  expect(fold.saves).toEqual([]);
  slow.report(metrics(true));
  await slow.decide();
  expect(fold.saves).toEqual([]);

  // Left after the first report: the next launch still waits.
  const left = fold.launch("iPhone19,4");
  left.report(metrics(false));
  await left.leave();
  expect(fold.saves).toEqual([]);
  expect(fold.launch("iPhone19,4").readyAtOnce()).toBe(false);
});

it("waits in a wide window, which may be an open fold, and not again when a phone turns", () => {
  const phone = installation("iPhone19,4");
  expect(phone.launch("iPhone19,4", 852).readyAtOnce()).toBe(false);
  const turned = phone.launch("iPhone19,4");
  expect(turned.readyAtOnce()).toBe(true);
  turned.turn(852);
  expect(turned.readyAtOnce()).toBe(true);
});

it("keeps nothing without a model or an answer, and reads preferences that come late", async () => {
  const phone = installation();
  const unnamed = phone.launch(null);
  unnamed.report(metrics(false));
  await unnamed.decide();
  const silent = phone.launch("iPhone16,1");
  silent.report(metrics());
  await silent.decide();
  expect(phone.saves).toEqual([]);

  const late = installation();
  late.load(undefined);
  const launch = late.launch("iPhone16,1");
  expect(launch.readyAtOnce()).toBe(false);
  late.load("iPhone16,1");
  expect(launch.readyAtOnce()).toBe(true);
});
