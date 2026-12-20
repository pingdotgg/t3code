import {
  EnvironmentId,
  SshBridgeId,
  SshBridgePeerTokenId,
  type ServerConfig,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type { RelayEnvironmentStatusResponse } from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import { BearerConnectionProfile, BridgedConnectionProfile } from "./connection/catalog.ts";
import {
  BearerConnectionTarget,
  BridgedConnectionTarget,
  RelayConnectionTarget,
} from "./connection/model.ts";
import type { EnvironmentPresentation } from "./connection/presentation.ts";
import { handoffLinkCandidates } from "./handoffRequest.ts";
import { linkBatchCandidates, linkWithMintedCode } from "./linkBatch.ts";
import type { RelayDiscoveredEnvironment } from "./relay/discovery.ts";
import {
  ANOTHER_ADDRESS,
  linkableMachines,
  linkPairing,
  linkThroughPairing,
  linkRequestAnswerInput,
  linkRequestFailureMessage,
  linkRequestTarget,
  linkRequestTargetName,
  linkRequestDisplay,
  staleLinkChoices,
} from "./linkRequest.ts";

const item = {
  id: TurnItemId.make("turn-item:link-request:1"),
  threadId: ThreadId.make("thread-1"),
};
const asked = { url: "https://box.example.ts.net", label: "Box" };
const accessLabel = (access: string) => `<${access}>`;

it("forwards a pinned peer code only to a capable encrypted recipient for the named origin", () => {
  const environmentId = EnvironmentId.make("builder");
  const hostPin = `t3noise://pair#env=builder&pin=${"A".repeat(43)}`;
  const reply = {
    type: "noise-link" as const,
    urls: [asked.url],
    environmentId,
    label: asked.label,
    hostPin,
    credential: "one-use-code",
    expiresAt: DateTime.makeUnsafe(0),
  };
  expect(linkThroughPairing(reply, environmentId, true)).toEqual({
    url: asked.url,
    expectedNoisePin: hostPin,
    expectedLabel: asked.label,
    expectedEnvironmentId: environmentId,
    pairingCode: reply.credential,
  });
  expect(linkThroughPairing(reply, environmentId, false)).toBeNull();
  expect(linkThroughPairing(reply, EnvironmentId.make("other"), true)).toBeNull();
  expect(
    linkThroughPairing(
      { ...reply, urls: [asked.url, "https://other.example"] },
      environmentId,
      true,
    ),
  ).toBeNull();
  expect(
    linkThroughPairing(
      { ...reply, hostPin: hostPin.replace("builder", "other") },
      environmentId,
      true,
    ),
  ).toBeNull();
});

describe("linkRequestDisplay", () => {
  it("names the environment linked and the access the user chose", () => {
    expect(
      linkRequestDisplay(
        { ...asked, linkStatus: "linked", linkedLabel: "Box", linkedAccess: "auto" },
        "local",
        accessLabel,
      ),
    ).toEqual({ kind: "answered", outcome: "linked", label: "Linked Box · <auto>" });
  });

  it("shows why a link failed, and never offers the actions outside the asking thread", () => {
    expect(
      linkRequestDisplay(
        { ...asked, linkStatus: "failed", failure: "Pairing code expired." },
        "local",
        accessLabel,
      ),
    ).toMatchObject({ outcome: "failed", label: "Could not link: Pairing code expired." });
    expect(
      linkRequestDisplay({ ...asked, linkStatus: "pending" }, "inherited", accessLabel),
    ).toMatchObject({ kind: "pending-elsewhere" });
  });
});

describe("linkRequestAnswerInput", () => {
  const vps = {
    environmentId: EnvironmentId.make("environment-vps"),
    label: "VPS",
    urls: ["https://vps.ts.net", "http://10.0.0.2:3773"],
  };

  it("answers with the machine picked and every address known for it", () => {
    expect(
      linkRequestAnswerInput(item, {
        type: "link",
        target: vps,
        access: "auto",
        pairingCode: "  abc  ",
      }),
    ).toEqual({
      threadId: item.threadId,
      turnItemId: item.id,
      answer: { type: "link", ...vps, access: "auto", pairingCode: "abc" },
    });
    expect(
      linkRequestAnswerInput(item, {
        type: "link",
        target: { url: " https://box.ts.net " },
        access: "auto",
        pairingCode: "abc",
      }),
    ).toMatchObject({ answer: { urls: ["https://box.ts.net"] } });
  });
});

const presentation = (
  id: string,
  label: string,
  options: {
    readonly saved?: ReadonlyArray<string>;
    readonly reported?: ReadonlyArray<string>;
    readonly connected?: boolean;
  } = {},
): EnvironmentPresentation & { readonly environmentId: EnvironmentId } => {
  const environmentId = EnvironmentId.make(id);
  const [first, ...rest] = (options.saved ?? []).map((httpBaseUrl, index) => {
    const connectionId = `${id}-${index}`;
    return {
      target: new BearerConnectionTarget({ environmentId, label, connectionId }),
      profile: Option.some(
        new BearerConnectionProfile({
          connectionId,
          environmentId,
          label,
          httpBaseUrl,
          wsBaseUrl: httpBaseUrl,
        }),
      ),
    };
  });
  return {
    environmentId,
    entry: {
      ...(first ?? {
        target: new RelayConnectionTarget({ environmentId, label }),
        profile: Option.none(),
      }),
      ...(rest.length === 0 ? {} : { alternateRoutes: rest }),
      enabled: true,
    },
    connection: {
      phase: options.connected === false ? "offline" : "connected",
      error: null,
      traceId: null,
    },
    serverConfig:
      options.reported === undefined
        ? null
        : ({
            environment: { platform: { machine: "laptop" } },
            directEndpoints: options.reported.map((httpBaseUrl) => ({
              kind: "tailnet",
              httpBaseUrl,
            })),
          } as unknown as ServerConfig),
    refusedRouteIds: [],
  };
};

const discovered = (
  id: string,
  label: string,
  machine?: "mac-mini",
): RelayDiscoveredEnvironment => ({
  environment: {
    environmentId: EnvironmentId.make(id),
    label,
    endpoint: {
      httpBaseUrl: `https://${id}.t3.example`,
      wsBaseUrl: `wss://${id}.t3.example`,
      providerKind: "cloudflare_tunnel",
    },
    linkedAt: "2026-10-01T00:00:00.000Z",
  },
  availability: "online",
  status:
    machine === undefined
      ? Option.none()
      : Option.some({
          environmentId: EnvironmentId.make(id),
          endpoint: {
            httpBaseUrl: `https://${id}.t3.example`,
            wsBaseUrl: `wss://${id}.t3.example`,
            providerKind: "cloudflare_tunnel",
          },
          status: "online",
          checkedAt: "2026-10-01T00:00:00.000Z",
          descriptor: {
            environmentId: EnvironmentId.make(id),
            label,
            platform: { os: "darwin", arch: "arm64", machine },
            serverVersion: "1.0.0",
            capabilities: {},
          },
        } as unknown as RelayEnvironmentStatusResponse),
  error: Option.none(),
});

describe("linkableMachines", () => {
  it("lists the other machines with reported addresses before saved ones, once each", () => {
    const here = presentation("environment-here", "Here", { saved: ["http://localhost:3773"] });
    // A loopback address would name the linking server itself, so it is no address of the VPS.
    const vps = presentation("environment-vps", "VPS", {
      saved: ["https://vps.example.com", "https://vps.ts.net", "http://127.0.0.1:3773"],
      reported: ["https://vps.ts.net", "http://localhost:3773"],
    });
    const mini = presentation("environment-mini", "Mini", { connected: false });
    expect(
      linkableMachines({
        environments: [here, vps, mini],
        threadEnvironmentId: here.environmentId,
        links: [{ environmentId: mini.environmentId, status: "unreachable" }],
        connect: new Map(),
      }),
    ).toEqual([
      {
        environmentId: vps.environmentId,
        label: "VPS",
        machine: "laptop",
        connected: true,
        connectOnly: false,
        linked: false,
        saved: { enabled: vps.entry.enabled, connection: vps.connection },
        urls: ["https://vps.ts.net", "https://vps.example.com"],
      },
      {
        environmentId: mini.environmentId,
        label: "Mini",
        machine: "server",
        connected: false,
        connectOnly: false,
        linked: true,
        saved: { enabled: mini.entry.enabled, connection: mini.connection },
        urls: [],
      },
    ]);
  });

  it("reaches a machine saved only over T3 Connect at its Connect address", () => {
    const here = presentation("environment-here", "Here", { saved: ["http://localhost:3773"] });
    const box = presentation("environment-box", "Box");
    const [listed] = linkableMachines({
      environments: [here, box],
      threadEnvironmentId: here.environmentId,
      links: [],
      connect: new Map([[box.environmentId, discovered(box.environmentId, "Box")]]),
    });
    expect(listed?.urls).toEqual(["https://environment-box.t3.example"]);
    // Until discovery has found it, there is no address to offer.
    expect(
      linkableMachines({
        environments: [here, box],
        threadEnvironmentId: here.environmentId,
        links: [],
        connect: new Map(),
      })[0]?.urls,
    ).toEqual([]);
  });

  it("offers machines only on T3 Connect after the saved ones, at their Connect address", () => {
    const here = presentation("environment-here", "Here", { saved: ["http://localhost:3773"] });
    const vps = presentation("environment-vps", "VPS", { saved: ["https://vps.ts.net"] });
    const listed = linkableMachines({
      environments: [here, vps],
      threadEnvironmentId: here.environmentId,
      links: [{ environmentId: EnvironmentId.make("environment-old"), status: "reachable" }],
      connect: new Map([
        // This environment and saved machines are listed once, as saved.
        [here.environmentId, discovered(here.environmentId, "Here")],
        [vps.environmentId, discovered(vps.environmentId, "VPS")],
        ["environment-mini", discovered("environment-mini", "Mac mini", "mac-mini")],
        ["environment-old", discovered("environment-old", "Old box")],
      ]),
    });
    expect(listed.map((machine) => [machine.label, machine.connectOnly])).toEqual([
      ["VPS", false],
      ["Mac mini", true],
      ["Old box", true],
    ]);
    expect(listed[1]).toEqual({
      environmentId: EnvironmentId.make("environment-mini"),
      label: "Mac mini",
      machine: "mac-mini",
      connected: false,
      connectOnly: true,
      linked: false,
      saved: null,
      urls: ["https://environment-mini.t3.example"],
    });
    expect(listed[2]).toMatchObject({ machine: "server", linked: true });

    // A Connect record that publishes only a loopback address gives the machine none.
    const local = discovered("environment-local", "Local");
    const published = {
      ...local,
      environment: {
        ...local.environment,
        endpoint: { ...local.environment.endpoint, httpBaseUrl: "http://127.0.0.1:3773/" },
      },
    };
    expect(
      linkableMachines({
        environments: [],
        threadEnvironmentId: EnvironmentId.make("environment-here"),
        links: [],
        connect: new Map([["environment-local", published]]),
      })[0]?.urls,
    ).toEqual([]);
  });

  it("handles bridged-only vs direct+bridged routes and revokes leaked bridge tokens on batch failure", async () => {
    const envA = EnvironmentId.make("env-host-a");
    const envB = EnvironmentId.make("env-host-b");
    const envC = EnvironmentId.make("env-host-c");
    const bridgeId = SshBridgeId.make("bridge_1234");
    const hostAEntry = {
      environmentId: envA,
      entry: {
        target: new BearerConnectionTarget({
          environmentId: envA,
          label: "Host A",
          connectionId: "conn-a",
        }),
        profile: Option.some(
          new BearerConnectionProfile({
            environmentId: envA,
            label: "Host A",
            connectionId: "conn-a",
            httpBaseUrl: "https://host-a.example.com",
            wsBaseUrl: "wss://host-a.example.com/ws",
          }),
        ),
        enabled: true,
        pinned: false,
      },
      connection: { phase: "connected" as const, error: null, traceId: null },
      serverConfig: null,
      refusedRouteIds: [] as const,
    } satisfies EnvironmentPresentation & { readonly environmentId: EnvironmentId };
    const bridgedProfile = new BridgedConnectionProfile({
      environmentId: envB,
      label: "Host B",
      connectionId: "conn-b-bridge",
      viaEnvironmentId: envA,
      viaLabel: "Host A",
      bridgeId,
    });
    const bridgedOnlyB = {
      environmentId: envB,
      entry: {
        target: new BridgedConnectionTarget({
          environmentId: envB,
          label: "Host B",
          connectionId: "conn-b-bridge",
        }),
        profile: Option.some(bridgedProfile),
        enabled: true,
        pinned: false,
      },
      connection: { phase: "connected" as const, error: null, traceId: null },
      serverConfig: null,
      refusedRouteIds: [] as const,
    } satisfies EnvironmentPresentation & { readonly environmentId: EnvironmentId };
    const bridgedResult = linkableMachines({
      environments: [hostAEntry, bridgedOnlyB],
      threadEnvironmentId: envC,
      links: [],
      connect: new Map(),
    });
    const bViaBridge = bridgedResult.find((m) => m.environmentId === envB)!;
    expect(bViaBridge.urls).toEqual(["https://host-a.example.com/api/ssh-bridge/bridge_1234"]);
    expect(bViaBridge.bridge).toEqual({
      viaEnvironmentId: envA,
      viaLabel: "Host A",
      bridgeId,
      directFromHost: false,
      viaConnected: true,
    });

    // A bridged-only host that advertises a plain-HTTP private LAN directEndpoint must still
    // route peer links over its SSH bridge (PeerLinks rejects plain-HTTP non-Tailscale URLs).
    const bridgedWithLanEndpoint = {
      ...bridgedOnlyB,
      serverConfig: {
        environment: { platform: { os: "linux", arch: "x64" } },
        directEndpoints: [
          { httpBaseUrl: "http://10.0.0.2:3773/", wsBaseUrl: "ws://10.0.0.2:3773/ws" },
        ],
      } as unknown as EnvironmentPresentation["serverConfig"],
    };
    const bWithLanViaBridge = linkableMachines({
      environments: [hostAEntry, bridgedWithLanEndpoint],
      threadEnvironmentId: envC,
      links: [],
      connect: new Map(),
    }).find((m) => m.environmentId === envB)!;
    expect(bWithLanViaBridge.urls).toEqual([
      "https://host-a.example.com/api/ssh-bridge/bridge_1234",
    ]);
    expect(bWithLanViaBridge.bridge?.bridgeId).toBe(bridgeId);

    // Shared-only SSH machines (not connected locally in catalog) remain eligible for batch & handoff linking via connected Host A.
    const envShared = EnvironmentId.make("env-host-shared");
    const sharedBridgeId = SshBridgeId.make("bridge_shared_1");
    const sharedResult = linkableMachines({
      environments: [hostAEntry],
      threadEnvironmentId: envC,
      links: [],
      connect: new Map(),
      sharedSsh: [
        {
          viaEnvironmentId: envA,
          viaLabel: "Host A",
          item: {
            bridgeId: sharedBridgeId,
            environmentId: envShared,
            label: "Shared Host",
            machine: "linux",
            status: "connected",
            lastReachedAt: null,
          },
        },
      ],
    });
    const sharedMachine = sharedResult.find((m) => m.environmentId === envShared)!;
    expect(sharedMachine.connected).toBe(false);
    expect(sharedMachine.bridge?.viaConnected).toBe(true);
    expect(linkBatchCandidates([sharedMachine], new Set([envA]), "loaded")[0]?.blocked).toBeNull();
    expect(handoffLinkCandidates([sharedMachine]).map((m) => m.environmentId)).toEqual([envShared]);

    // When B also has a direct URL, unauthenticated bridge URLs must NOT be appended.
    const directAndBridgedB = {
      ...bridgedOnlyB,
      entry: {
        target: new BearerConnectionTarget({
          environmentId: envB,
          label: "Host B",
          connectionId: "conn-b-direct",
        }),
        profile: Option.some(
          new BearerConnectionProfile({
            environmentId: envB,
            label: "Host B",
            connectionId: "conn-b-direct",
            httpBaseUrl: "https://host-b.example.com",
            wsBaseUrl: "wss://host-b.example.com/ws",
          }),
        ),
        alternateRoutes: [
          {
            target: new BridgedConnectionTarget({
              environmentId: envB,
              label: "Host B",
              connectionId: "conn-b-bridge",
            }),
            profile: Option.some(bridgedProfile),
          },
        ],
        enabled: true,
        pinned: false,
      },
    };
    const mixedResult = linkableMachines({
      environments: [hostAEntry, directAndBridgedB],
      threadEnvironmentId: envC,
      links: [],
      connect: new Map(),
    });
    const bDirect = mixedResult.find((m) => m.environmentId === envB)!;
    expect(bDirect.bridge).toBeUndefined();
    expect(bDirect.urls).toEqual(["https://host-b.example.com"]);

    // Saved desktop SSH targets (without a BridgedConnectionProfile) fall back to a matching
    // sharedSsh bridge candidate, and bridgeUrlsFor filters out plain-HTTP LAN Host A addresses.
    const lanOnlyHostA = {
      ...hostAEntry,
      entry: {
        ...hostAEntry.entry,
        profile: Option.some(
          new BearerConnectionProfile({
            environmentId: envA,
            label: "Host A",
            connectionId: "conn-a",
            httpBaseUrl: "http://192.168.1.25:3773",
            wsBaseUrl: "ws://192.168.1.25:3773/ws",
          }),
        ),
      },
    };
    const savedSshB = presentation(envB, "Host B", { saved: ["http://127.0.0.1:43123"] });
    const sharedB = {
      viaEnvironmentId: envA,
      viaLabel: "Host A",
      item: {
        bridgeId,
        environmentId: envB,
        label: "Host B",
        machine: "linux" as const,
        status: "connected" as const,
        lastReachedAt: null,
      },
    };
    const desktopImportedViaHttpsA = linkableMachines({
      environments: [hostAEntry, savedSshB],
      threadEnvironmentId: envC,
      links: [],
      connect: new Map(),
      sharedSsh: [sharedB],
    }).find((m) => m.environmentId === envB)!;
    expect(desktopImportedViaHttpsA.urls).toEqual([
      "https://host-a.example.com/api/ssh-bridge/bridge_1234",
    ]);
    expect(desktopImportedViaHttpsA.bridge?.bridgeId).toBe(bridgeId);

    const desktopImportedViaLanOnlyA = linkableMachines({
      environments: [lanOnlyHostA, savedSshB],
      threadEnvironmentId: envC,
      links: [],
      connect: new Map(),
      sharedSsh: [sharedB],
    }).find((m) => m.environmentId === envB)!;
    expect(desktopImportedViaLanOnlyA.urls).toEqual([]);
    expect(desktopImportedViaLanOnlyA.bridge?.bridgeId).toBe(bridgeId);

    // Multi-relay ranking: when both a LAN-only relay and a reachable/local relay share the
    // same SSH host, prefer the local host (`ssh-bridge://`) or connected HTTPS relay.
    const envA2 = EnvironmentId.make("env-host-a2");
    const hostA2Entry = {
      ...hostAEntry,
      environmentId: envA2,
      entry: {
        ...hostAEntry.entry,
        target: new BearerConnectionTarget({
          environmentId: envA2,
          label: "Host A2",
          connectionId: "conn-a2",
        }),
        profile: Option.some(
          new BearerConnectionProfile({
            environmentId: envA2,
            label: "Host A2",
            connectionId: "conn-a2",
            httpBaseUrl: "https://host-a2.example.com",
            wsBaseUrl: "wss://host-a2.example.com/ws",
          }),
        ),
      },
    };
    const sharedBFromA2 = {
      viaEnvironmentId: envA2,
      viaLabel: "Host A2",
      item: { ...sharedB.item, bridgeId: SshBridgeId.make("bridge_a2") },
    };
    const multiRelayFromC = linkableMachines({
      environments: [lanOnlyHostA, hostA2Entry, savedSshB],
      threadEnvironmentId: envC,
      links: [],
      connect: new Map(),
      sharedSsh: [sharedB, sharedBFromA2],
    }).find((m) => m.environmentId === envB)!;
    expect(multiRelayFromC.urls).toEqual(["https://host-a2.example.com/api/ssh-bridge/bridge_a2"]);
    expect(multiRelayFromC.bridge?.viaEnvironmentId).toBe(envA2);

    const multiRelayFromA2 = linkableMachines({
      environments: [hostAEntry, hostA2Entry],
      threadEnvironmentId: envA2,
      links: [],
      connect: new Map(),
      sharedSsh: [sharedB, sharedBFromA2],
    }).find((m) => m.environmentId === envB)!;
    expect(multiRelayFromA2.urls).toEqual(["ssh-bridge://bridge_a2"]);
    expect(multiRelayFromA2.bridge?.directFromHost).toBe(true);

    // Saved bridged catalog entries also participate in multi-relay ranking: when Host A1 is
    // LAN-only/offline and Host A2 shares the same Host B over HTTPS (or locally), prefer A2.
    const savedBridgedOverLanA1 = linkableMachines({
      environments: [lanOnlyHostA, hostA2Entry, bridgedOnlyB],
      threadEnvironmentId: envC,
      links: [],
      connect: new Map(),
      sharedSsh: [sharedBFromA2],
    }).find((m) => m.environmentId === envB)!;
    expect(savedBridgedOverLanA1.urls).toEqual([
      "https://host-a2.example.com/api/ssh-bridge/bridge_a2",
    ]);
    expect(savedBridgedOverLanA1.bridge?.viaEnvironmentId).toBe(envA2);

    const savedBridgedLocalA2 = linkableMachines({
      environments: [hostAEntry, hostA2Entry, bridgedOnlyB],
      threadEnvironmentId: envA2,
      links: [],
      connect: new Map(),
      sharedSsh: [sharedBFromA2],
    }).find((m) => m.environmentId === envB)!;
    expect(savedBridgedLocalA2.urls).toEqual(["ssh-bridge://bridge_a2"]);
    expect(savedBridgedLocalA2.bridge?.directFromHost).toBe(true);

    // Batch candidates check `viaEnvironmentId` (Host A) in writable set, and revoke leaked tokens on failure.
    const candidates = linkBatchCandidates([bViaBridge], new Set([envA]), "loaded");
    expect(candidates[0]?.blocked).toBeNull();

    const revoked: Array<string> = [];
    const tokenId = SshBridgePeerTokenId.make("token_123456");
    const outcome = await linkWithMintedCode({
      machine: bViaBridge,
      access: "auto",
      mint: async () => Result.fail("should not call direct mint"),
      mintBridge: async () =>
        Result.succeed({
          code: "pair-code",
          bridgeToken: "t3br_secret",
          bridgeTokenId: tokenId,
        }),
      revokeBridgeToken: async (via, id) => {
        revoked.push(`${via}:${id}`);
      },
      link: async () => Result.fail(new Error("boom")),
    });
    expect(outcome.kind).toBe("failed");
    expect(revoked).toEqual([`${envA}:${tokenId}`]);
  });
});

describe("linkPairing", () => {
  const saved = (
    connection: Partial<EnvironmentPresentation["connection"]> = {},
    enabled = true,
  ) => ({
    saved: {
      enabled,
      connection: { phase: "connected" as const, error: null, traceId: null, ...connection },
    },
  });
  const ready = {
    machine: saved(),
    needsAddress: false,
    prepared: true,
    access: "granted" as const,
    mintFailed: false,
    pasted: false,
    pasteChosen: false,
  };

  it("creates codes only on a saved machine at its own addresses, once it is ready", () => {
    expect(linkPairing(ready)).toEqual({ kind: "mint" });
    // Anything can answer at a typed address, or as a machine this app has no session with.
    expect(linkPairing({ ...ready, needsAddress: true })).toEqual({
      kind: "manual",
      denied: false,
    });
    expect(linkPairing({ ...ready, machine: { saved: null } })).toEqual({
      kind: "manual",
      denied: false,
    });
    expect(linkPairing({ ...ready, machine: undefined }).kind).toBe("manual");
    expect(linkPairing({ ...ready, mintFailed: true }).kind).toBe("manual");
    expect(linkPairing({ ...ready, access: "denied" })).toEqual({ kind: "manual", denied: true });
    // Still asking the machine is not a reason to ask the user for a code.
    expect(linkPairing({ ...ready, access: "pending" })).toEqual({ kind: "checking" });
    expect(linkPairing({ ...ready, prepared: false })).toEqual({ kind: "checking" });
  });

  it("says why a saved machine cannot create a code yet", () => {
    const reason = (machine: ReturnType<typeof saved>) =>
      linkPairing({ ...ready, machine, access: "pending", prepared: false });
    expect(reason(saved({ phase: "reconnecting", error: "refused" }))).toEqual({
      kind: "unavailable",
      reason: "offline",
    });
    expect(reason(saved({}, false))).toEqual({ kind: "unavailable", reason: "disabled" });
    expect(reason(saved({ phase: "reconnecting", awaitingApproval: true }))).toMatchObject({
      reason: "approval",
    });
    expect(reason(saved({ phase: "error" }))).toMatchObject({ reason: "failed" });
    expect(reason(saved({ phase: "connecting" }))).toMatchObject({ reason: "connecting" });
    // A failed attempt is not a reason to ask for a code while the machine is away.
    expect(
      linkPairing({ ...ready, machine: saved({ phase: "reconnecting" }), mintFailed: true }),
    ).toMatchObject({ kind: "unavailable" });
    // A saved machine with no address yet still says it is away, so Reconnect can find one.
    expect(
      linkPairing({ ...ready, machine: saved({ phase: "reconnecting" }), needsAddress: true }),
    ).toMatchObject({ kind: "unavailable", reason: "offline" });
  });

  it("uses a typed code across connection changes, and asking to paste only while it must", () => {
    const offline = { ...ready, machine: saved({ phase: "reconnecting" }) };
    expect(linkPairing({ ...offline, pasted: true })).toEqual({ kind: "manual", denied: false });
    expect(linkPairing({ ...ready, pasted: true })).toEqual({ kind: "manual", denied: false });
    expect(linkPairing({ ...ready, access: "denied", pasted: true })).toEqual({
      kind: "manual",
      denied: true,
    });
    expect(linkPairing({ ...offline, pasteChosen: true }).kind).toBe("manual");
    expect(linkPairing({ ...ready, pasteChosen: true })).toEqual({ kind: "mint" });
    // Once codes can be created again the choice is dropped, so a later outage offers Reconnect.
    expect(staleLinkChoices({ ...ready, pasteChosen: true }).pasteChosen).toBe(true);
    expect(staleLinkChoices({ ...offline, pasteChosen: true }).pasteChosen).toBe(false);
    // A failed code is dropped while the machine is away, even with a code typed meanwhile.
    expect(staleLinkChoices({ ...offline, mintFailed: true, pasted: true }).mintFailed).toBe(true);
    expect(staleLinkChoices({ ...ready, mintFailed: true }).mintFailed).toBe(false);
  });
});

describe("linkRequestTarget", () => {
  const box = {
    environmentId: EnvironmentId.make("environment-box"),
    label: "Box",
    machine: "server",
    connected: true,
    connectOnly: false,
    linked: false,
    saved: null,
    urls: ["http://10.0.0.2:3773", "https://box.t3connect.example/"],
  } as const;

  it("takes a machine from an address the agent gave only where this app already reaches it", () => {
    // Anything can answer at an address as the box, so an id beside one is not trusted.
    const unfamiliar = {
      url: "https://other.example",
      environmentId: box.environmentId,
      label: "Box",
    };
    expect(linkRequestTarget(unfamiliar, [box], null)).toEqual({ kind: "address" });
    expect(linkRequestTarget(unfamiliar, [box], box.environmentId)).toEqual({ kind: "address" });
    expect(linkRequestTargetName(unfamiliar)).toBe("https://other.example");
    // A username in the address must not pass for the host the code goes to.
    expect(linkRequestTargetName({ url: "https://box.t3connect.example@other.example/x" })).toBe(
      "https://other.example",
    );
    // A known address in another spelling is the box, linked at its own addresses only.
    expect(
      linkRequestTarget({ url: "https://BOX.t3connect.example:443/mcp" }, [box], null),
    ).toEqual({
      kind: "machine",
      environmentId: box.environmentId,
      label: "Box",
      urls: box.urls,
      linked: false,
    });
    expect(linkRequestTarget({ url: "http://box.t3connect.example" }, [box], null)).toEqual({
      kind: "address",
    });
    expect(linkRequestTarget({ url: "not a url" }, [box], null)).toEqual({ kind: "address" });
    expect(linkRequestTarget({ url: "blob:https://box.t3connect.example/1" }, [box], null)).toEqual(
      { kind: "address" },
    );
    // A private address two machines share names neither.
    const mini = { ...box, environmentId: EnvironmentId.make("environment-mini") };
    expect(linkRequestTarget({ url: "http://10.0.0.2:3773" }, [box, mini], null)).toEqual({
      kind: "address",
    });
  });

  it("links the machine the agent named or the user picked, at the addresses this app has", () => {
    expect(linkRequestTarget({ environmentId: box.environmentId }, [box], null)).toMatchObject({
      kind: "machine",
      label: "Box",
      urls: box.urls,
    });
    expect(linkRequestTarget({}, [box], box.environmentId)).toMatchObject({ kind: "machine" });
    expect(linkRequestTarget({}, [box], ANOTHER_ADDRESS)).toEqual({ kind: "address" });
    expect(linkRequestTarget({}, [box], null)).toEqual({ kind: "none" });
  });
});

describe("linkRequestFailureMessage", () => {
  it("passes through only known user-facing errors", () => {
    expect(
      linkRequestFailureMessage({ _tag: "PeerLinkRequestError", message: "Already answered." }),
    ).toBe("Already answered.");
    expect(linkRequestFailureMessage({ _tag: "SchemaError", message: "code=abc" })).toBe(
      "Could not answer the request. Try again.",
    );
  });
});
