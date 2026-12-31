import {
  BearerConnectionProfile,
  BearerConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";
import {
  isServerNetworkAccessible,
  resolveConnectedPairingEndpoints,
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

describe("resolveConnectedPairingEndpoints", () => {
  const environmentId = EnvironmentId.make("env");
  const entryFor = (connectionId: string, httpBaseUrl: string) => {
    const target = new BearerConnectionTarget({ environmentId, label: "Host", connectionId });
    return {
      target,
      profile: Option.some(
        new BearerConnectionProfile({
          connectionId,
          environmentId,
          label: "Host",
          httpBaseUrl,
          wsBaseUrl: httpBaseUrl.replace("http", "ws"),
        }),
      ),
      enabled: true,
    };
  };

  it("drops a desktop-local WSL2 NAT origin while keeping Tailscale and T3 Connect endpoints", () => {
    const entry = entryFor("local:wsl", "http://172.28.112.5:3774/");
    const endpoints = resolveConnectedPairingEndpoints({
      entry,
      directEndpoints: [
        { kind: "lan", httpBaseUrl: "http://172.28.112.5:3774/" },
        { kind: "tailnet", httpBaseUrl: "http://100.64.0.10:3774/" },
      ],
      prepared: { target: entry.target, httpBaseUrl: "http://172.28.112.5:3774/" },
      connectHttpBaseUrl: "https://wsl.t3.example/",
      isDesktopLocal: true,
    });

    expect(endpoints.map((endpoint) => endpoint.httpBaseUrl)).toEqual([
      "http://100.64.0.10:3774/",
      "https://wsl.t3.example/",
    ]);
  });

  it("keeps the active, reported, and T3 Connect addresses for a remote environment", () => {
    const entry = entryFor("bearer:cloudbox", "https://cloudbox.example.ts.net:8453/");
    const endpoints = resolveConnectedPairingEndpoints({
      entry,
      directEndpoints: [{ kind: "tailnet", httpBaseUrl: "http://100.64.0.10:3773/" }],
      prepared: { target: entry.target, httpBaseUrl: "https://cloudbox.example.ts.net:8453/" },
      connectHttpBaseUrl: "https://cloudbox.t3.example/",
      isDesktopLocal: false,
    });

    expect(endpoints.map((endpoint) => endpoint.httpBaseUrl)).toEqual([
      "https://cloudbox.example.ts.net:8453/",
      "http://100.64.0.10:3773/",
      "https://cloudbox.t3.example/",
    ]);
  });
});
