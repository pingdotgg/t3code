import { EnvironmentId, type SandboxProfileInfo } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { BearerConnectionProfile, type ConnectionCatalogEntry } from "../connection/catalog.ts";
import { BearerConnectionTarget, RelayConnectionTarget } from "../connection/model.ts";
import {
  findCatalogEnvironmentForSandboxConnection,
  isSandboxCreatedByT3,
  matchSandboxConnectedEnvironment,
  partitionT3Sandboxes,
  resolveEffectiveDefaultProfile,
  sandboxNameProblem,
  shouldRefreshSandboxStatusOnDisconnect,
} from "./sandboxLogic.ts";

const relayEnv = EnvironmentId.make("env-relay");
const pairedEnv = EnvironmentId.make("env-paired");

function relayEntry(label: string, enabled = true): ConnectionCatalogEntry {
  return {
    target: new RelayConnectionTarget({ environmentId: relayEnv, label }),
    profile: Option.none(),
    enabled,
  };
}

function pairedEntry(label: string, httpBaseUrl: string): ConnectionCatalogEntry {
  return {
    target: new BearerConnectionTarget({
      environmentId: pairedEnv,
      label,
      connectionId: "conn-paired",
    }),
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId: "conn-paired",
        environmentId: pairedEnv,
        label,
        httpBaseUrl,
        wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
      }),
    ),
    enabled: true,
  };
}

const always = () => true;

describe("sandboxNameProblem", () => {
  it("accepts a blank name, since one is made up", () => {
    expect(sandboxNameProblem("  ")).toBeNull();
  });

  it("accepts lowercase letters, digits and inner hyphens", () => {
    expect(sandboxNameProblem("api-fix-2")).toBeNull();
  });

  it("rejects capitals, spaces and a hyphen at either end", () => {
    expect(sandboxNameProblem("Api")).toBe("invalid");
    expect(sandboxNameProblem("api fix")).toBe("invalid");
    expect(sandboxNameProblem("-api")).toBe("invalid");
    expect(sandboxNameProblem("api-")).toBe("invalid");
  });

  it("rejects a name longer than 63 characters before looking at its characters", () => {
    expect(sandboxNameProblem("A".repeat(64))).toBe("too-long");
  });
});

describe("findCatalogEnvironmentForSandboxConnection", () => {
  it("finds a control-plane sandbox by the environment it reports", () => {
    expect(
      findCatalogEnvironmentForSandboxConnection({
        connection: { kind: "relay", environmentId: relayEnv, sandboxWorkdir: "/work" },
        sandboxName: "api-fix",
        entries: new Map([[relayEnv, relayEntry("something else")]]),
        usable: always,
      }),
    ).toBe(relayEnv);
  });

  it("does not reuse a relay sandbox that is switched off or not usable", () => {
    const connection = { kind: "relay", environmentId: relayEnv, sandboxWorkdir: "/work" } as const;
    expect(
      findCatalogEnvironmentForSandboxConnection({
        connection,
        sandboxName: "api-fix",
        entries: new Map([[relayEnv, relayEntry("api-fix", false)]]),
        usable: always,
      }),
    ).toBeNull();
    expect(
      findCatalogEnvironmentForSandboxConnection({
        connection,
        sandboxName: "api-fix",
        entries: new Map([[relayEnv, relayEntry("api-fix")]]),
        usable: () => false,
      }),
    ).toBeNull();
  });

  it("finds a paired sandbox by its address, whatever it is labelled", () => {
    expect(
      findCatalogEnvironmentForSandboxConnection({
        connection: {
          kind: "pairing",
          pairingUrl: "https://sandbox.example/pair#token=abc",
          httpBaseUrl: "https://sandbox.example/",
          sandboxWorkdir: "/work",
          sshHost: null,
        },
        sandboxName: "api-fix",
        entries: new Map([[pairedEnv, pairedEntry("renamed", "https://sandbox.example")]]),
        usable: always,
      }),
    ).toBe(pairedEnv);
  });

  it("falls back to the label a pairing gives a sandbox", () => {
    expect(
      findCatalogEnvironmentForSandboxConnection({
        connection: {
          kind: "pairing",
          pairingUrl: "https://new.example/pair#token=abc",
          httpBaseUrl: "https://new.example",
          sandboxWorkdir: "/work",
          sshHost: null,
        },
        sandboxName: "api-fix",
        entries: new Map([[pairedEnv, pairedEntry("sbx api-fix", "https://old.example")]]),
        usable: always,
      }),
    ).toBe(pairedEnv);
  });
});

describe("matchSandboxConnectedEnvironment", () => {
  it("matches a relay sandbox registered under the sandbox's name", () => {
    expect(
      matchSandboxConnectedEnvironment(
        { name: "api-fix", sshHost: null },
        new Map([[relayEnv, relayEntry("api-fix")]]),
      ),
    ).toBe(relayEnv);
  });

  it("matches nothing for a sandbox this device never connected", () => {
    expect(
      matchSandboxConnectedEnvironment(
        { name: "other", sshHost: "sbx-other" },
        new Map([[relayEnv, relayEntry("api-fix")]]),
      ),
    ).toBeNull();
  });
});

function profileInfo(name: string, isDefault = false): SandboxProfileInfo {
  return {
    name,
    provider: "modal",
    sandboxCount: 0,
    plugins: [],
    isDefault,
    source: null,
    shared: false,
    hasT3Plugin: false,
    hasSshPlugin: false,
    hasTailscalePlugin: false,
  };
}

describe("resolveEffectiveDefaultProfile", () => {
  const profiles = [profileInfo("alpha"), profileInfo("beta", true), profileInfo("gamma")];

  it("prefers a matching client override over statusDefaultProfile and isDefault", () => {
    expect(resolveEffectiveDefaultProfile(profiles, "beta", "gamma")).toBe("gamma");
    expect(resolveEffectiveDefaultProfile(profiles, "beta", "  alpha  ")).toBe("alpha");
  });

  it("falls back to statusDefaultProfile when override is missing, blank, or stale", () => {
    expect(resolveEffectiveDefaultProfile(profiles, "alpha", null)).toBe("alpha");
    expect(resolveEffectiveDefaultProfile(profiles, "alpha", "   ")).toBe("alpha");
    expect(resolveEffectiveDefaultProfile(profiles, "alpha", "removed")).toBe("alpha");
  });

  it("falls back to profile.isDefault when statusDefaultProfile is null or absent", () => {
    expect(resolveEffectiveDefaultProfile(profiles, null, null)).toBe("beta");
    expect(resolveEffectiveDefaultProfile(profiles, "removed", "also-removed")).toBe("beta");
  });

  it("returns null when profiles list is empty or none match and none are marked isDefault", () => {
    expect(resolveEffectiveDefaultProfile([], "alpha", "gamma")).toBeNull();
    expect(resolveEffectiveDefaultProfile([profileInfo("alpha")], null, null)).toBeNull();
  });
});

describe("isSandboxCreatedByT3 and partitionT3Sandboxes", () => {
  it("recognizes T3-created sandboxes by created-by tag and falls back to connected chats", () => {
    expect(isSandboxCreatedByT3({ tags: { "created-by": "t3" } })).toBe(true);
    expect(isSandboxCreatedByT3({ tags: { "created-by": " S3Code " } })).toBe(true);
    expect(isSandboxCreatedByT3({ tags: { "created-by": "cli" } })).toBe(false);
    expect(isSandboxCreatedByT3({})).toBe(false);

    const sandboxes = [
      { name: "t3-box", tags: { "created-by": "t3" } },
      { name: "chat-box" },
      { name: "teammate-box", tags: { owner: "alex" } },
    ];
    const partitioned = partitionT3Sandboxes(sandboxes, (sandbox) => sandbox.name === "chat-box");
    expect(partitioned.t3Sandboxes.map((sandbox) => sandbox.name)).toEqual(["t3-box", "chat-box"]);
    expect(partitioned.otherSandboxes.map((sandbox) => sandbox.name)).toEqual(["teammate-box"]);
  });
});

describe("shouldRefreshSandboxStatusOnDisconnect", () => {
  it("refreshes stale awake/unknown status when a sandbox disconnects without an SSH asleep error", () => {
    expect(
      shouldRefreshSandboxStatusOnDisconnect({
        sandboxStatus: "awake",
        connectionPhase: "reconnecting",
        connectionError:
          "Relay could not reach the environment endpoint (endpoint_request_failed).",
      }),
    ).toBe(true);
    expect(
      shouldRefreshSandboxStatusOnDisconnect({
        sandboxStatus: null,
        connectionPhase: "error",
        connectionError: null,
      }),
    ).toBe(true);
  });

  it("skips refresh when connected, connecting, offline, or already asleep/waking", () => {
    expect(
      shouldRefreshSandboxStatusOnDisconnect({
        sandboxStatus: "awake",
        connectionPhase: "connected",
        connectionError: null,
      }),
    ).toBe(false);
    expect(
      shouldRefreshSandboxStatusOnDisconnect({
        sandboxStatus: "awake",
        connectionPhase: "connecting",
        connectionError: null,
      }),
    ).toBe(false);
    expect(
      shouldRefreshSandboxStatusOnDisconnect({
        sandboxStatus: "awake",
        connectionPhase: "offline",
        connectionError: null,
      }),
    ).toBe(false);
    expect(
      shouldRefreshSandboxStatusOnDisconnect({
        sandboxStatus: "asleep",
        connectionPhase: "reconnecting",
        connectionError: "endpoint_request_failed",
      }),
    ).toBe(false);
    expect(
      shouldRefreshSandboxStatusOnDisconnect({
        sandboxStatus: "waking",
        connectionPhase: "reconnecting",
        connectionError: null,
      }),
    ).toBe(false);
  });

  it("still refreshes on explicit SSH asleep or deleted error hints", () => {
    expect(
      shouldRefreshSandboxStatusOnDisconnect({
        sandboxStatus: "waking",
        connectionPhase: "available",
        connectionError: "Sandbox sbxctl-3648 is asleep",
      }),
    ).toBe(true);
    expect(
      shouldRefreshSandboxStatusOnDisconnect({
        sandboxStatus: "asleep",
        connectionPhase: "error",
        connectionError: "No sandbox named sbxctl-3648",
      }),
    ).toBe(true);
  });
});
