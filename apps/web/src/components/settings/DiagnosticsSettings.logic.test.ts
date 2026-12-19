import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { formatDiagnosticsDuration, formatProcessName } from "./DiagnosticsSettings.logic";

const runtime = vi.hoisted(() => ({ formattingLocale: "en" as string | undefined }));
vi.mock("../../i18n/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../i18n/runtime")>()),
  getFormattingLocale: () => runtime.formattingLocale,
}));

afterEach(() => {
  runtime.formattingLocale = "en";
});

describe("formatDiagnosticsDuration", () => {
  it("uses the app language's decimal separator", () => {
    runtime.formattingLocale = "de";
    expect(formatDiagnosticsDuration(1_500)).toBe("1,50 s");
    expect(formatDiagnosticsDuration(12_340)).toBe("12,3 s");
  });

  it("keeps rounding and drops an all-zero fraction", () => {
    expect(formatDiagnosticsDuration(999.4)).toBe("999 ms");
    expect(formatDiagnosticsDuration(1_999.6)).toBe("2 s");
    expect(formatDiagnosticsDuration(10_000)).toBe("10 s");
  });
});

describe("formatProcessName", () => {
  it("keeps a process name that contains spaces whole", () => {
    expect(formatProcessName("T3 Code (Beta)")).toBe("T3 Code (Beta)");
    expect(formatProcessName("python3 /tmp/script.py")).toBe("python3");
  });
});
