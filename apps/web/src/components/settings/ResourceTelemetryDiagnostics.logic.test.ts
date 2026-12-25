import { mSource } from "gt-react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  formatCpuPercent,
  formatCpuTime,
  formatDurationMicros,
  formatDurationSeconds,
  formatHistoryWindowLabel,
  formatSamplingStatus,
} from "./ResourceTelemetryDiagnostics.logic";
import { visibleResourceTelemetryProcesses } from "./ResourceTelemetryDiagnostics.logic";
import type { ResourceTelemetryProcess } from "@t2code/contracts/resourceTelemetry";
import * as DateTime from "effect/DateTime";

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

  it("reads an idle interval as on demand rather than every 0 ms", () => {
    expect([0, 500, 2_000].map((intervalMs) => formatSamplingStatus(intervalMs))).toEqual([
      "Sampling on demand",
      "Sampling every 500 ms",
      "Sampling every 2 seconds",
    ]);
  });
});

describe("formatHistoryWindowLabel", () => {
  it("writes window durations in the locale's digits", () => {
    runtime.formattingLocale = "ar-EG";
    expect(formatHistoryWindowLabel(15 * 60_000, mSource)).toBe("١٥m");
    expect(formatHistoryWindowLabel(60 * 60_000, mSource)).toBe("١h");
  });
});

const process = (pid: number, ppid: number, depth: number): ResourceTelemetryProcess => ({
  identity: { pid, startTimeMs: pid * 1_000 },
  ppid,
  childPids: [],
  depth,
  name: `process-${pid}`,
  command: `process-${pid}`,
  status: "Running",
  category: pid === 1 ? "server" : "server-child",
  cpuPercent: 0,
  cpuTimeMs: 0,
  residentBytes: 0,
  peakResidentBytes: 0,
  virtualBytes: 0,
  ioReadBytes: 0,
  ioWriteBytes: 0,
  ioReadBytesPerSecond: 0,
  ioWriteBytesPerSecond: 0,
  ioSemantics: "storage",
  runTimeMs: 0,
  firstSeenAt: DateTime.makeUnsafe(0),
  lastSeenAt: DateTime.makeUnsafe(0),
});

describe("visibleResourceTelemetryProcesses", () => {
  it("hides descendants by parentage even when rows are not depth-first", () => {
    const processes = [
      process(1, 0, 0),
      process(10, 0, 0),
      process(2, 1, 1),
      process(11, 10, 1),
      process(3, 2, 2),
    ];

    expect(visibleResourceTelemetryProcesses(processes, new Set(["1:1000"]))).toEqual([
      processes[0],
      processes[1],
      processes[3],
    ]);
  });

  it("keeps a root row visible when its launcher is collapsed", () => {
    const processes = [process(1, 10, 0), process(2, 1, 1), process(10, 0, 0), process(11, 10, 1)];

    expect(visibleResourceTelemetryProcesses(processes, new Set(["10:10000"]))).toEqual([
      processes[0],
      processes[1],
      processes[2],
    ]);
  });
});
