import { describe, expect, it } from "vite-plus/test";

import { formatDiagnosticsDuration, formatShortProcessName } from "./DiagnosticsSettings.logic";

describe("formatDiagnosticsDuration", () => {
  it("prints durations that round up to a second in seconds", () => {
    expect([999.4, 999.6, 1_000].map(formatDiagnosticsDuration)).toEqual(["999 ms", "1 s", "1 s"]);
  });
});

describe("formatShortProcessName", () => {
  it("keeps a character whole when a long process name is cut", () => {
    const name = formatShortProcessName(`/tmp/${"n".repeat(38)}😀tail-of-a-long-name`);
    expect(name).toBe(`${"n".repeat(38)}...`);

    const prefix = "n".repeat(37);
    expect(formatShortProcessName(`/tmp/${prefix}🇨🇦-longer`)).toBe(`${prefix}...`);
  });
});
