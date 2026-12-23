import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { formatBytes } from "./formatBytes";

const runtime = vi.hoisted(() => ({ formattingLocale: "en" as string | undefined }));
vi.mock("../i18n/runtime", () => ({ getFormattingLocale: () => runtime.formattingLocale }));

afterEach(() => {
  runtime.formattingLocale = "en";
});

describe("formatBytes", () => {
  it.each([
    [0, "0 B"],
    [1_536, "1.50 KB"],
    [1_048_576, "1.00 MB"],
  ])("formats %d bytes as %s", (value, label) => {
    expect(formatBytes(value)).toBe(label);
  });

  it("uses locale digits below one kilobyte", () => {
    runtime.formattingLocale = "ar-EG";
    expect(formatBytes(512)).toBe("٥١٢ B");
  });
});
