import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { describe, expect, it } from "vite-plus/test";
import {
  isServerNetworkAccessible,
  parseRemotePairingFields,
  resolveLocalVersionStatusLabel,
} from "./ConnectionsSettings.logic";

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

describe("parseRemotePairingFields", () => {
  it("allows an empty pairing code for https Tailscale Serve hosts", () => {
    expect(
      parseRemotePairingFields({
        host: "https://tf-hub-factory.tail644d52.ts.net",
        pairingCode: "",
      }),
    ).toEqual({
      host: "https://tf-hub-factory.tail644d52.ts.net",
      pairingCode: "",
    });
    expect(
      parseRemotePairingFields({
        host: "tf-hub-factory.tail644d52.ts.net",
        pairingCode: "   ",
      }),
    ).toEqual({
      host: "tf-hub-factory.tail644d52.ts.net",
      pairingCode: "",
    });
  });

  it("still requires a pairing code for non-Tailscale or plain http hosts", () => {
    expect(() =>
      parseRemotePairingFields({
        host: "https://hub.example.com",
        pairingCode: "",
      }),
    ).toThrow("Enter a pairing code.");
    expect(() =>
      parseRemotePairingFields({
        host: "http://tf-hub-factory.tail644d52.ts.net",
        pairingCode: "",
      }),
    ).toThrow("Enter a pairing code.");
  });
});
