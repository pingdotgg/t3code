import { CALM_HOST_PRESSURE, EnvironmentId, type HostPressure } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { hideHostPressure, shownHostPressureKinds } from "./hostPressureDismissals.ts";

const studio = EnvironmentId.make("studio");
const HOUR = 60 * 60 * 1000;
const machine = (overrides: Partial<HostPressure>) => ({
  environmentId: studio,
  pressure: { ...CALM_HOST_PRESSURE, ...overrides },
});

describe("host pressure dismissals", () => {
  it("hides until the problem clears, then shows its return", () => {
    const overloaded = machine({ cpu: "severe", severeSince: { cpu: 1_000 } });
    const hidden = hideHostPressure([], [overloaded], "untilClear", 5_000);
    expect(shownHostPressureKinds(hidden, overloaded, 5_000 + 48 * HOUR)).toEqual([]);

    const returned = machine({ cpu: "severe", severeSince: { cpu: 90_000 } });
    expect(shownHostPressureKinds(hidden, returned, 100_000)).toEqual(["cpu"]);
  });

  it("shows a timed hide again once its time passes", () => {
    const overloaded = machine({ cpu: "severe", severeSince: { cpu: 1_000 } });
    const hidden = hideHostPressure([], [overloaded], "hour", 5_000);
    expect(shownHostPressureKinds(hidden, overloaded, 5_000 + HOUR - 1)).toEqual([]);
    expect(shownHostPressureKinds(hidden, overloaded, 5_000 + HOUR)).toEqual(["cpu"]);
  });

  it("keeps a timed hide through a new episode, since the user picked the time", () => {
    const overloaded = machine({ cpu: "severe", severeSince: { cpu: 1_000 } });
    const hidden = hideHostPressure([], [overloaded], "tomorrow", 5_000);
    const restarted = machine({ cpu: "severe", severeSince: { cpu: 60_000 } });
    expect(shownHostPressureKinds(hidden, restarted, 70_000)).toEqual([]);
  });

  it("keeps showing a different problem on the same machine", () => {
    const overloaded = machine({ cpu: "severe", severeSince: { cpu: 1_000 } });
    const hidden = hideHostPressure([], [overloaded], "untilClear", 5_000);
    const alsoFull = machine({
      cpu: "severe",
      disk: "severe",
      severeSince: { cpu: 1_000, disk: 6_000 },
    });
    expect(shownHostPressureKinds(hidden, alsoFull, 7_000)).toEqual(["disk"]);
  });

  it("falls back to an hour on a server without episode times", () => {
    const overloaded = machine({ cpu: "severe" });
    const hidden = hideHostPressure([], [overloaded], "untilClear", 5_000);
    expect(hidden).toEqual([
      { environmentId: studio, kind: "cpu", since: null, until: 5_000 + HOUR },
    ]);
  });

  it("drops expired hides when writing a new one", () => {
    const overloaded = machine({ cpu: "severe", severeSince: { cpu: 1_000 } });
    const full = machine({ disk: "severe", severeSince: { disk: 1_000 } });
    const expired = hideHostPressure([], [overloaded], "hour", 0);
    expect(hideHostPressure(expired, [full], "untilClear", 2 * HOUR)).toEqual([
      { environmentId: studio, kind: "disk", since: 1_000, until: null },
    ]);
  });
});
