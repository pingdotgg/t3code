import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { macPressure, makeLocalAdmission } from "./localFirst.ts";

it("macOS cpu is the share of the load that exceeds the cores", () => {
  expect(macPressure(0, 18, 1)).toEqual({ cpu: 0, io: 0, memory: 0 });
  expect(macPressure(4.5, 18, 1)?.cpu).toBe(0);
  expect(macPressure(18, 18, 1)?.cpu).toBe(0);
  expect(macPressure(36, 18, 1)?.cpu).toBe(50);
});

it("macOS memory pressure levels map to 0, 50 and 100, and anything else is unreadable", () => {
  expect(macPressure(0, 18, 1)?.memory).toBe(0);
  expect(macPressure(0, 18, 2)?.memory).toBe(50);
  expect(macPressure(0, 18, 4)?.memory).toBe(100);
  expect(macPressure(0, 18, 3)).toBeNull();
  expect(macPressure(0, 18, null)).toBeNull();
});

it.effect("a calm macOS reading keeps a job local", () =>
  Effect.gen(function* () {
    const admit = makeLocalAdmission(
      { cpuBelow: 30, ioBelow: 10, memoryBelow: 5, maxPerMinute: 6 },
      Effect.succeed(macPressure(2.5, 18, 1)),
    );
    expect(yield* admit).toMatchObject({ local: true });
  }),
);

it.effect("a busy or unreadable macOS reading sends a job to a copy", () =>
  Effect.gen(function* () {
    const settings = { cpuBelow: 30, ioBelow: 10, memoryBelow: 5, maxPerMinute: 6 };
    for (const reading of [macPressure(36, 18, 1), macPressure(2, 18, 2), macPressure(2, 18, null)])
      expect(yield* makeLocalAdmission(settings, Effect.succeed(reading))).toEqual({
        local: false,
      });
  }),
);
