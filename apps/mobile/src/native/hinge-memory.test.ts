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
    launch(modelId: string | null) {
      const settled = Promise.withResolvers<void>();
      let isSettled = false;
      let draws = 0;
      const memory = createHingeMemory({
        modelId,
        savedModel: () => saved,
        saveModel: (next) => {
          saves.push(next);
          saved = next;
        },
        launchIsSettled: () => isSettled,
        whenLaunchSettled: () => settled.promise,
      });
      return {
        /** What the navigator asks on its first render; false makes it wait for the metrics. */
        readyAtOnce: memory.knownWithoutHinge,
        report: (next: NativeLayoutMetrics) => memory.receiveLayoutMetrics(next, () => draws++),
        draws: () => draws,
        settle: async () => {
          isSettled = true;
          settled.resolve();
          await settled.promise;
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

  const second = phone.launch("iPhone16,1");
  expect(second.readyAtOnce()).toBe(true);
  second.report(metrics(false));
  expect(second.draws()).toBe(0);
  await second.settle();
  expect(second.draws()).toBe(1);
  second.report(metrics(false));
  expect(second.draws()).toBe(2);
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
  expect(wrong.readyAtOnce()).toBe(false);
  expect(phone.saves).toEqual([null]);

  const next = phone.launch("iPhone19,4");
  expect(next.readyAtOnce()).toBe(false);
  next.report(metrics(true));
  expect(phone.saves).toEqual([null]);
});

it("keeps nothing without a model or an answer, and reads preferences that come late", () => {
  const unnamed = installation();
  unnamed.launch(null).report(metrics(false));
  unnamed.launch("iPhone16,1").report(metrics());
  expect(unnamed.saves).toEqual([]);

  const late = installation();
  late.load(undefined);
  const launch = late.launch("iPhone16,1");
  expect(launch.readyAtOnce()).toBe(false);
  late.load("iPhone16,1");
  expect(launch.readyAtOnce()).toBe(true);
});
