import { describe, expect, it } from "vite-plus/test";

import { needsInlineProviderInstall, providerInstallSummary } from "./providerInstall";

describe("needsInlineProviderInstall", () => {
  it("matches only enabled, uninstalled providers whose server supports in-app install", () => {
    expect(
      needsInlineProviderInstall({
        enabled: true,
        installed: false,
        setup: { canInstall: true },
      }),
    ).toBe(true);
    expect(
      needsInlineProviderInstall({
        enabled: true,
        installed: true,
        setup: { canInstall: true },
      }),
    ).toBe(false);
    expect(
      needsInlineProviderInstall({
        enabled: false,
        installed: false,
        setup: { canInstall: true },
      }),
    ).toBe(false);
    expect(
      needsInlineProviderInstall({
        enabled: true,
        installed: false,
        setup: { canInstall: false },
      }),
    ).toBe(false);
  });
});

describe("providerInstallSummary", () => {
  it("formats idle, active download/extract/verify, and failed states cleanly for mobile", () => {
    expect(providerInstallSummary(null)).toEqual({
      active: false,
      status: "Not installed",
      action: "install",
    });
    expect(
      providerInstallSummary({
        phase: "downloading",
        downloadedBytes: 12_400_000,
        totalBytes: 45_000_000,
        operationId: "op-1",
      }),
    ).toEqual({
      active: true,
      status: "Downloading 12.4 MB of 45.0 MB…",
      action: "cancel",
    });
    expect(
      providerInstallSummary({
        phase: "extracting",
        downloadedBytes: 0,
        totalBytes: null,
        operationId: "op-1",
      }),
    ).toEqual({
      active: true,
      status: "Extracting…",
      action: "cancel",
    });
    expect(
      providerInstallSummary({
        phase: "failed",
        downloadedBytes: 0,
        totalBytes: null,
        operationId: null,
        message: "Network timeout",
      }),
    ).toEqual({
      active: false,
      status: "Network timeout",
      action: "retry",
    });
  });
});
