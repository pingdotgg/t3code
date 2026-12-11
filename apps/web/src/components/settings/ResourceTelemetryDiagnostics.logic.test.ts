import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { formatCpuPercent, formatCpuTime } from "./ResourceTelemetryDiagnostics.logic";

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
