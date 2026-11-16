// oxlint-disable effecttsgo/global-date -- Tests exercise the local calendar's DST boundary.
import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { CALM_HOST_PRESSURE, severeHostPressureKinds, type HostPressure } from "@t2code/contracts/resourceTelemetry";
import { describe, expect, it, vi } from "vite-plus/test";

import { hideHostPressure, shownHostPressureKinds } from "./hostPressureDismissals.ts";

const studio = EnvironmentId.make("studio");
const HOUR = 60 * 60 * 1000;
const machine = (overrides: Partial<HostPressure>) => {
  const pressure = { ...CALM_HOST_PRESSURE, ...overrides };
  return { environmentId: studio, pressure, kinds: severeHostPressureKinds(pressure) };
};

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

  it("keeps Tomorrow on the next calendar day across Nuuk's spring DST gap", () => {
    vi.stubEnv("TZ", "America/Nuuk");
    try {
      const overloaded = machine({ cpu: "severe", severeSince: { cpu: 1_000 } });
      const lateFriday = new Date(2026, 2, 27, 23, 30).getTime();
      const saturdayMorning = new Date(2026, 2, 28, 9).getTime();
      const hidden = hideHostPressure([], [overloaded], "tomorrow", lateFriday);
      expect(shownHostPressureKinds(hidden, overloaded, saturdayMorning - 1)).toEqual([]);
      expect(shownHostPressureKinds(hidden, overloaded, saturdayMorning)).toEqual(["cpu"]);
    } finally {
      vi.unstubAllEnvs();
    }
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

  it("hides only the kinds the notice displayed, even if another hide has since expired", () => {
    const overloaded = machine({ memory: "severe", severeSince: { memory: 1_000 } });
    const memoryHidden = hideHostPressure([], [overloaded], "hour", 0);
    const both = machine({
      memory: "severe",
      cpu: "severe",
      severeSince: { memory: 1_000, cpu: 2_000 },
    });
    const displayed = { ...both, kinds: shownHostPressureKinds(memoryHidden, both, HOUR - 1) };
    expect(hideHostPressure(memoryHidden, [displayed], "untilClear", HOUR)).toEqual([
      { environmentId: studio, kind: "cpu", since: 2_000, until: null },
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
