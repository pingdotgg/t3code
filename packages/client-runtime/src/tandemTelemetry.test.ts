import { DEFAULT_SERVER_SETTINGS, TANDEM_TELEMETRY_SNOOZE_MS } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { tandemTelemetryRow } from "./tandemTelemetry.ts";

const NOW = Date.parse("2026-12-30T15:00:00.000Z");

const row = (tandemTelemetry: boolean | undefined, end: number | null) =>
  tandemTelemetryRow(
    {
      observability: { tandemTelemetry } as never,
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        tandemTelemetrySnoozedUntil:
          end === null ? null : DateTime.formatIso(DateTime.makeUnsafe(end)),
      },
    },
    NOW,
  );

it("shows only where TruSphere collects", () => {
  expect(row(undefined, null)).toBeNull();
  expect(row(false, NOW + 1000)).toBeNull();
  expect(row(true, null)).toEqual({ snoozedUntil: null });
});

it("shows a fresh snooze when the host's clock is ahead, and none once it ended", () => {
  const end = NOW + TANDEM_TELEMETRY_SNOOZE_MS + 60_000;
  expect(row(true, end)).toEqual({ snoozedUntil: end });
  expect(row(true, NOW - 1)).toEqual({ snoozedUntil: null });
});
