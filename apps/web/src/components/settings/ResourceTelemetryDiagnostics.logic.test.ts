import { mSource } from "gt-react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  formatCpuPercent,
  formatCpuTime,
  formatDurationMicros,
  formatDurationSeconds,
  formatHistoryWindowLabel,
  formatSamplingStatus,
  isStaleProcessSignalMessage,
} from "./ResourceTelemetryDiagnostics.logic";

const runtime = vi.hoisted(() => ({ formattingLocale: "en" as string | undefined }));
vi.mock("../../i18n/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../i18n/runtime")>()),
  getFormattingLocale: () => runtime.formattingLocale,
}));

afterEach(() => {
  runtime.formattingLocale = "en";
});

describe("formatCpuPercent", () => {
  it("uses the app language's decimal separator", () => {
    runtime.formattingLocale = "de";
    expect(formatCpuPercent(12.34)).toBe("12,3");
  });

  it("keeps toFixed rounding and skips digit grouping", () => {
    expect(formatCpuPercent(0.15)).toBe((0.15).toFixed(1));
    expect(formatCpuPercent(1234.56)).toBe("1234.6");
  });
});

describe("formatCpuTime", () => {
  it("uses the app language's decimal separator", () => {
    runtime.formattingLocale = "de";
    expect(formatCpuTime(1.5)).toBe("1,50s");
    expect(formatCpuTime(150)).toBe("2,50m");
  });

  it("drops whole-number decimals and picks the unit after rounding", () => {
    expect(formatCpuTime(12)).toBe("12s");
    expect(formatCpuTime(59.97)).toBe("1m");
    expect(formatCpuTime(5_400)).toBe("1.50h");
  });
});

describe("duration formatters", () => {
  it("uses the app language's decimal separator", () => {
    runtime.formattingLocale = "de";
    expect(formatDurationMicros(1_500)).toBe("1,50 ms");
    expect(formatDurationSeconds(2.25)).toBe("2,25");
  });

  it("writes whole microseconds in the locale's digits", () => {
    runtime.formattingLocale = "ar-EG";
    expect(formatDurationMicros(999.4)).toBe("٩٩٩ µs");
  });

  it("drops whole-number decimals", () => {
    expect(formatDurationMicros(2_000)).toBe("2 ms");
    expect(formatDurationMicros(1_999_999)).toBe("2 s");
  });
});

describe("formatSamplingStatus", () => {
  it("writes the interval in the app language", () => {
    runtime.formattingLocale = "de";
    expect(formatSamplingStatus(1_500, mSource)).toBe("Sampling every 1,5 seconds");
  });
});

describe("formatHistoryWindowLabel", () => {
  it("writes window durations in the locale's digits", () => {
    runtime.formattingLocale = "ar-EG";
    expect(formatHistoryWindowLabel(15 * 60_000, mSource)).toBe("١٥m");
    expect(formatHistoryWindowLabel(60 * 60_000, mSource)).toBe("١h");
  });
});

describe("isStaleProcessSignalMessage", () => {
  it("recognizes current and legacy stale-process responses", () => {
    expect(isStaleProcessSignalMessage("Process 1 is not a live descendant.")).toBe(true);
    expect(
      isStaleProcessSignalMessage("Process 1 no longer matches the selected process identity."),
    ).toBe(true);
    expect(
      isStaleProcessSignalMessage("Process 1 is not a signalable T3 backend descendant."),
    ).toBe(false);
  });
});
