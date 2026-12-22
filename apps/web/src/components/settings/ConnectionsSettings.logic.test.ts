import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { buildPairingAppLink } from "@t3tools/shared/remote";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  isServerNetworkAccessible,
  parsePairingUrlFields,
  resolveLocalVersionStatusLabel,
} from "./ConnectionsSettings.logic";

describe("parsePairingUrlFields", () => {
  it("splits a pasted CLI pairing app link into host and pairing code", () => {
    vi.stubGlobal("window", { location: { origin: "https://app.t3.codes" } });
    try {
      expect(
        parsePairingUrlFields(buildPairingAppLink("http://127.0.0.1:3773/pair#token=demo")),
      ).toEqual({ host: "http://127.0.0.1:3773", pairingCode: "demo" });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("isServerNetworkAccessible", () => {
  const served = [{ kind: "tailnet", httpBaseUrl: "https://host.example.ts.net:8443/" }] as const;
  it.each([
    { authPolicy: "remote-reachable", directEndpoints: undefined, expected: true },
    { authPolicy: "loopback-browser", directEndpoints: undefined, expected: false },
    { authPolicy: "loopback-browser", directEndpoints: served, expected: true },
  ] as const)("$authPolicy with $directEndpoints.length endpoints", (row) => {
    expect(isServerNetworkAccessible(row)).toBe(row.expected);
  });
});

describe("resolveLocalVersionStatusLabel", () => {
  const baseState: DesktopUpdateState = {
    enabled: true,
    channel: "latest",
    status: "up-to-date",
    currentVersion: "0.1.16",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: null,
    downloadedVersion: null,
    downloadPercent: null,
    checkedAt: "2026-12-17T00:00:00.000Z",
    message: null,
    errorContext: null,
    canRetry: false,
    releaseNotes: [],
    omittedReleaseCount: 0,
  };

  it.each([
    { errorContext: "check", availableVersion: null, expected: "Could not check for updates" },
    { errorContext: "download", availableVersion: null, expected: "Update failed" },
    { errorContext: "download", availableVersion: "0.1.17", expected: "Update 0.1.17 available" },
  ] as const)("labels a failed $errorContext with $availableVersion", (row) => {
    expect(
      resolveLocalVersionStatusLabel({
        ...baseState,
        status: "error",
        errorContext: row.errorContext,
        availableVersion: row.availableVersion,
        canRetry: row.availableVersion !== null,
      }),
    ).toBe(row.expected);
  });
});
