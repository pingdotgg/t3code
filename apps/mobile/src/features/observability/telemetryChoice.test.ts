import { expect, it } from "vite-plus/test";

import { mobileTelemetryChoice } from "./telemetryChoice";

it("keeps an opt-out saved before the three telemetry levels", () => {
  expect(mobileTelemetryChoice({})).toEqual({ tier: "minimal" });
  expect(mobileTelemetryChoice({ crashReportsEnabled: true })).toEqual({ tier: "minimal" });
  expect(mobileTelemetryChoice({ crashReportsEnabled: false })).toEqual({ tier: "off" });
  expect(mobileTelemetryChoice({ connectionTracesEnabled: false })).toEqual({ tier: "off" });
  // A chosen level replaces the old switches.
  expect(
    mobileTelemetryChoice({
      crashReportsEnabled: false,
      telemetryTier: "full",
      telemetryTierUpdatedAt: "2026-12-08T00:00:00.000Z",
    }),
  ).toEqual({ tier: "full", updatedAt: "2026-12-08T00:00:00.000Z" });
});
