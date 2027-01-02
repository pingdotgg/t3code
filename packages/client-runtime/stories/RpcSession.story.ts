import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  serverConfigSnapshotDigest,
  serverConfigSnapshotUnchangedEvent,
  type ServerConfig as ServerConfigType,
} from "@t3tools/contracts/server";
import {
  DEFAULT_SERVER_SETTINGS,
  SERVER_SETTINGS_DEFAULTS_DIGEST,
  diffServerSettingsWire,
} from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  KEYBINDINGS_DEFAULTS_DIGEST,
  compileResolvedKeybindingsConfig,
} from "@t3tools/shared/keybindings";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { makeSharedServerConfigs } from "../src/platform/serverConfigReuse.ts";
import * as Story from "../testkit/story/Story.ts";

const { Rpc } = Story;

const T0 = "2026-04-10T00:00:00.000Z";
const T1 = "2026-04-10T00:05:00.000Z";

const COMPACT_CONFIG_OPTS = {
  keybindingsOverridesOnly: true,
  modelCapabilityProfiles: true,
  sparseSettings: true,
  providerStatusDeltas: true,
  usageLimitSources: true,
  environmentThemes: true,
} as const;

const DELTA_OPTS = {
  keybindingsOverridesOnly: true,
  modelCapabilityProfiles: true,
  sparseSettings: true,
  providerStatusDeltas: true,
} as const;

const KEYBINDINGS_EMPTY_EVENT = {
  version: 1,
  type: "keybindingsUpdated",
  payload: { keybindings: [], issues: [] },
} as const;

const TEST_PROVIDER: ServerConfigType["providers"][number] = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: T0,
  models: [{ slug: "gpt-a", name: "GPT A", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
};

const SHARED_CAPABILITY_DESCRIPTORS = [
  {
    id: "effort",
    label: "Effort",
    type: "select" as const,
    currentValue: "high",
    options: [
      { id: "low", label: "Low" },
      { id: "high", label: "High", isDefault: true },
    ],
  },
];

const FULL_COMPACT_PROVIDERS: ServerConfigType["providers"] = [
  {
    ...TEST_PROVIDER,
    usageLimits: {
      checkedAt: T0,
      windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 10 }],
    },
    models: [
      {
        slug: "gpt-a",
        name: "GPT A",
        isCustom: false,
        capabilities: { optionDescriptors: SHARED_CAPABILITY_DESCRIPTORS },
      },
      {
        slug: "gpt-b",
        name: "GPT B",
        isCustom: false,
        capabilities: { optionDescriptors: SHARED_CAPABILITY_DESCRIPTORS },
      },
    ],
  },
];

const terminalOutput = (data: string) => ({
  type: "output",
  threadId: "thread-1",
  terminalId: "default",
  data,
});

describe("Spec: RPC Session, Wire Protocol, and Server Config Stream", () => {
  it.effect(
    "reassembles a slow 4000 B/s split-frame handshake without sending initial config Acks",
    () => {
      const wireHost = Rpc.box("rpc-split-host", {
        capabilities: { repositoryIdentity: true, wsAckWindow: 4 },
      });

      return Story.make({ name: "rpc-split-handshake", hosts: [wireHost] })(
        Rpc.serveSplitConfig(wireHost, {
          cwd: `/workspace/${"🚀".repeat(8_000)}`,
          partBytes: 4_000,
          interval: "1 second",
        }),
        Story.Client.registerBearer(wireHost, { bearerToken: "wire-token" }),
        Rpc.advanceUntilConnected(wireHost, { maxSeconds: 20 }),
        Rpc.expectSocket(
          wireHost,
          "negotiates frameParts/ackWindow, splits >4 parts, and sends 0 initial Acks",
          (socket, { splitPartCount }) => {
            expect(socket.url).toContain("frameParts=1");
            expect(socket.url).toContain("ackWindow=");
            expect(socket.url).not.toContain("frameCodecs");
            expect(splitPartCount).toBeGreaterThan(4);
            const configReq = socket.sentRequests(WS_METHODS.subscribeServerConfig)[0]!;
            expect(socket.sentAcks(configReq.id)).toHaveLength(0);
          },
        ),
        Rpc.expectSession(wireHost, "preserves multi-byte emoji cwd", ({ initialConfig }) => {
          expect(initialConfig.cwd).toContain("🚀");
        }),
      );
    },
  );

  it.effect("decodes zstd frames a server accepted, and drops zstd once a frame fails", () => {
    const wireHost = Rpc.box("rpc-zstd-host", {
      capabilities: { repositoryIdentity: true, wsAckWindow: 4 },
    });
    // Stands in for the platform's decoder: a frame's bytes are its text, and a leading zero byte
    // is a corrupt stream.
    const zstdDecoder = async () => ({
      decode: (frame: Uint8Array) => {
        if (frame[0] === 0) throw new Error("corrupt");
        return new TextDecoder().decode(frame);
      },
      close: () => undefined,
    });
    const offered = (url: string) => new URL(url).searchParams.get("frameCodecs");

    const cwd = `/workspace/${"🚀".repeat(8_000)}`;

    return Story.make({ name: "rpc-zstd-frames", hosts: [wireHost] })(
      Rpc.serveSplitConfig(wireHost, {
        cwd,
        partBytes: 4_000,
        interval: 0,
        zstdFrame: (part) => new TextEncoder().encode(part),
      }),
      Rpc.openDirect(wireHost, { zstdDecoder }),
      Rpc.expectSocket(wireHost, "offers zstd", (socket, info) => {
        expect(offered(socket.url)).toBe("zstd");
        expect(info.splitPartCount).toBeGreaterThan(4);
      }),
      Rpc.expectSession(wireHost, "joins the decoded parts", ({ initialConfig }) => {
        expect(initialConfig.cwd).toBe(cwd);
      }),
      Rpc.sendFrame(wireHost, new Uint8Array([0])),
      Rpc.expectDirectClosed(wireHost, { tag: "ConnectionTransientError", reason: "transport" }),
      Rpc.openDirect(wireHost, { reuseFactory: true }),
      Rpc.expectSocket(wireHost, "stops offering zstd", (socket) => {
        expect(offered(socket.url)).toBeNull();
      }),
      Rpc.expectSession(wireHost, "reads text", ({ initialConfig }) => {
        expect(initialConfig.cwd).toBe(cwd);
      }),
    );
  });

  it.effect("tracks inbound frame telemetry and traced probe awaitingReply state", () => {
    const wireHost = Rpc.box("rpc-telemetry-host");
    let framesBefore = 0;

    return Story.make({ name: "rpc-telemetry-and-probe", hosts: [wireHost] })(
      Story.Client.registerBearer(wireHost, { bearerToken: "wire-token" }),
      Story.Client.awaitConnected(wireHost, { minGeneration: 1 }),

      Rpc.expectSession(wireHost, "capture inboundFrames", ({ inboundFrames }) => {
        framesBefore = inboundFrames;
      }),
      Rpc.sendPong(wireHost),
      Story.settle(1),
      Rpc.expectSession(wireHost, "inboundFrames increments on Pong", ({ inboundFrames }) => {
        expect(inboundFrames).toBe(framesBefore + 1);
      }),

      Story.Host.setProbeBehavior(wireHost, { mode: "ok", delay: "50 millis" }),
      Rpc.expectSession(wireHost, "idle before probe", ({ awaitingReply }) => {
        expect(awaitingReply).toBe(false);
      }),
      Rpc.probe(wireHost, { spanName: "test.caller", background: true }),
      Story.settle(2),
      Rpc.expectSession(wireHost, "awaiting reply while probe in flight", ({ awaitingReply }) => {
        expect(awaitingReply).toBe(true);
      }),
      Rpc.expectRequests(wireHost, WS_METHODS.serverProbe, "carries trace context", (reqs) => {
        const probeReq = reqs.at(-1)!;
        expect(typeof probeReq.traceId).toBe("string");
        expect(typeof probeReq.spanId).toBe("string");
        expect(typeof probeReq.sampled).toBe("boolean");
      }),
      Story.advance("60 millis"),
      Rpc.awaitProbe(wireHost),
      Rpc.expectSession(wireHost, "idle after probe resolves", ({ awaitingReply }) => {
        expect(awaitingReply).toBe(false);
      }),
    );
  });

  it.effect(
    "batches stream Acks by wsAckWindow while acknowledging legacy and terminal streams 1-for-1",
    () => {
      const wireHost = Rpc.box("rpc-ack-window-host", {
        capabilities: { repositoryIdentity: true, wsAckWindow: 4 },
      });
      const legacyHost = Rpc.box("rpc-ack-legacy-host");

      return Story.make({ name: "rpc-ack-batching", hosts: [wireHost, legacyHost] })(
        Story.Client.registerBearer(wireHost, { bearerToken: "wire-token" }),
        Story.Client.awaitConnected(wireHost, { minGeneration: 1 }),
        Rpc.recordStream(wireHost, WS_METHODS.subscribeServerConfig),
        Rpc.subscribeStream(wireHost, "windowed", {
          method: WS_METHODS.subscribeServerConfig,
          input: { omitKeybindings: true },
        }),
        Rpc.sendStreamChunks(
          wireHost,
          "windowed",
          Array.from({ length: 16 }, () => KEYBINDINGS_EMPTY_EVENT),
        ),
        Rpc.expectStreamAcks(wireHost, "windowed", 4),
        Rpc.interruptStream(wireHost, "windowed"),

        ...([WS_METHODS.terminalAttach, WS_METHODS.terminalObserve] as const).flatMap((method) => [
          Rpc.subscribeStream(wireHost, method, {
            method,
            input: { threadId: "thread-1", terminalId: "default" },
          }),
          Rpc.sendStreamChunks(wireHost, method, [terminalOutput("hello")]),
          Rpc.expectStreamAcks(wireHost, method, 1),
          Rpc.sendStreamChunks(wireHost, method, [terminalOutput("x".repeat(40 * 1024))]),
          Rpc.expectStreamAcks(wireHost, method, 2),
          Rpc.interruptStream(wireHost, method),
        ]),

        Rpc.openDirect(legacyHost),
        Rpc.recordStream(legacyHost, WS_METHODS.subscribeServerConfig),
        Rpc.subscribeStream(legacyHost, "legacy", {
          method: WS_METHODS.subscribeServerConfig,
          input: { omitKeybindings: true },
        }),
        Rpc.sendStreamChunks(
          legacyHost,
          "legacy",
          Array.from({ length: 4 }, () => KEYBINDINGS_EMPTY_EVENT),
        ),
        Rpc.expectStreamAcks(legacyHost, "legacy", 4),
        Rpc.interruptStream(legacyHost, "legacy"),
        Rpc.closeDirect(legacyHost),
      );
    },
  );

  it.effect("keeps session.probe responsive after interrupting a stalled 64-chunk burst", () => {
    const wireHost = Rpc.box("rpc-burst-host", {
      capabilities: { repositoryIdentity: true, wsAckWindow: 4 },
    });

    return Story.make({ name: "rpc-burst-interrupt", hosts: [wireHost] })(
      Story.Client.registerBearer(wireHost, { bearerToken: "wire-token" }),
      Story.Client.awaitConnected(wireHost, { minGeneration: 1 }),
      Rpc.recordStream(wireHost, WS_METHODS.subscribeServerConfig),
      Rpc.subscribeStream(wireHost, "burst", {
        method: WS_METHODS.subscribeServerConfig,
        input: { omitKeybindings: true },
        stallOnFirst: true,
      }),
      Rpc.sendStreamChunks(
        wireHost,
        "burst",
        Array.from({ length: 64 }, () => KEYBINDINGS_EMPTY_EVENT),
        { awaitConsumed: "first" },
      ),
      Rpc.interruptStream(wireHost, "burst"),
      Rpc.probe(wireHost),
    );
  });

  it.effect(
    "suppresses keepalive pings during active traffic, pings when idle, and closes after 15s silence",
    () => {
      const host = Rpc.box("rpc-keepalive-host");

      return Story.make({ name: "rpc-keepalive", hosts: [host] })(
        Rpc.openDirect(host),
        Story.Host.configure(host, "suppress automatic Pong", (h) => {
          h.endpointBehavior(h.httpBaseUrl).suppressPong = true;
        }),
        Rpc.sendPong(host, { count: 5, interval: "4 seconds" }),
        Rpc.expectPings(host, 0),

        Story.advance("5 seconds"),
        Rpc.expectPings(host, 1),
        Rpc.sendPong(host),
        Rpc.expectDirectOpen(host),

        Rpc.subscribeStream(host, "drain", {
          method: WS_METHODS.subscribeServerConfig,
          input: { omitKeybindings: true },
        }),
        Story.advance("15 seconds"),
        Rpc.expectDirectClosed(host, { tag: "ConnectionTransientError", reason: "transport" }),
        Rpc.expectSocket(host, "single socket used", (_socket, { socketCount }) => {
          expect(socketCount).toBe(1);
        }),
        Rpc.probe(host, { expectFailure: true }),
        Rpc.expectStreamFailed(host, "drain"),
        Rpc.closeDirect(host),
      );
    },
  );

  it.effect(
    "probes instead of dropping after a throttled clock wakeup, then enforces ping timeout",
    () => {
      const host = Rpc.box("rpc-throttle-host");

      return Story.make({ name: "rpc-throttled-clock", hosts: [host] })(
        Story.Host.configure(host, "suppress automatic Pong", (h) => {
          h.endpointBehavior(h.httpBaseUrl).suppressPong = true;
        }),
        Rpc.openDirect(host, {
          sessionOptions: { pingInterval: "10 seconds" },
          throttledClock: true,
        }),
        Story.advance("7 seconds"),
        Rpc.sendPong(host),
        Rpc.injectClockThrottle(host, 16_000),
        Story.advance("3 seconds"),
        Rpc.expectPings(host, 0),

        Story.advance("23 seconds"),
        Rpc.expectPings(host, 1),
        Rpc.expectDirectOpen(host),

        Rpc.sendPong(host),
        Story.advance("9 seconds"),
        Rpc.expectPings(host, 1),
        Story.advance("1 second"),
        Rpc.expectPings(host, 2),
        Story.advance("4999 millis"),
        Rpc.expectDirectOpen(host),
        Story.advance("1 millis"),
        Rpc.expectDirectClosed(host, { tag: "ConnectionTransientError", reason: "transport" }),
        Rpc.closeDirect(host),
      );
    },
  );

  it.effect(
    "coalesces idle pings across staggered environments without losing suppression or timeout timing",
    () => {
      const hostA = Rpc.box("rpc-coalesce-a");
      const hostB = Rpc.box("rpc-coalesce-b");
      const hostC = Rpc.box("rpc-coalesce-c");

      return Story.make({
        name: "rpc-coalesced-pings",
        hosts: [hostA, hostB, hostC],
        // The phone apps' limits; the throttled clock story above checks the default timeout.
        connection: { pingInterval: "10 seconds", pingTimeout: "20 seconds" },
      })(
        Story.Client.registerBearer(hostA, { bearerToken: "token-a" }),
        Story.Client.awaitConnected(hostA, { minGeneration: 1 }),

        Story.advance("4 seconds"),
        Story.Client.registerBearer(hostB, { bearerToken: "token-b" }),
        Story.Client.awaitConnected(hostB, { minGeneration: 1 }),

        Story.advance("5500 millis"),
        Story.Client.registerBearer(hostC, { bearerToken: "token-c" }),
        Story.Client.awaitConnected(hostC, { minGeneration: 1 }),

        Rpc.expectPings(hostA, 0),
        Rpc.expectPings(hostB, 0),
        Rpc.expectPings(hostC, 0),

        Story.advance("500 millis"),
        Rpc.expectPings(hostA, 1),
        Rpc.expectPings(hostB, 1),
        Rpc.expectPings(hostC, 0),

        Story.advance("9500 millis"),
        Rpc.expectPings(hostA, 2),
        Rpc.expectPings(hostB, 2),
        Rpc.expectPings(hostC, 1),

        Story.advance("10 seconds"),
        Rpc.expectPings(hostA, 3),
        Rpc.expectPings(hostB, 3),
        Rpc.expectPings(hostC, 2),

        Story.Host.configure(hostB, "suppress automatic Pong", (h) => {
          h.endpointBehavior(h.httpBaseUrl).suppressPong = true;
        }),
        Story.advance("19999 millis"),
        Story.Client.awaitPhase(hostB, "connected"),
        Story.advance("1 millis"),
        Story.Client.awaitPhase(hostB, "backoff"),
      );
    },
  );

  it.effect("closes the underlying WebSocket cleanly when the direct session scope closes", () => {
    const host = Rpc.box("rpc-scope-close-host");

    return Story.make({ name: "rpc-scope-close", hosts: [host] })(
      Rpc.openDirect(host),
      Rpc.expectSocket(host, "socket is open", (_s, { open }) => expect(open).toBe(true)),
      Rpc.closeDirect(host),
      Rpc.expectSocket(host, "socket is closed", (_s, { open }) => expect(open).toBe(false)),
    );
  });

  it.effect(
    "expands compact snapshots, merges live config deltas on one stream, and replays merged or cleared state",
    () => {
      const compactHost = Rpc.box("rpc-compact-host");
      const initialSettings = { ...DEFAULT_SERVER_SETTINGS, idleCompaction: "onReturn" as const };
      const nextSettings = { ...initialSettings, defaultAutoPull: true };
      const overrideRule = compileResolvedKeybindingsConfig([
        { key: "mod+alt+k", command: "terminal.toggle" },
      ]);

      return Story.make({
        name: "rpc-compact-config-multiplex",
        hosts: [compactHost],
        connection: COMPACT_CONFIG_OPTS,
      })(
        Rpc.serveConfig(compactHost, ({ config, index }) =>
          index === 0
            ? Rpc.compactSnapshot(config, {
                providers: FULL_COMPACT_PROVIDERS,
                settings: initialSettings,
              })
            : Rpc.snapshot({ ...config, providers: FULL_COMPACT_PROVIDERS }),
        ),
        Story.Client.registerBearer(compactHost, { bearerToken: "compact-token" }),
        Story.Client.awaitConnected(compactHost, { minGeneration: 1 }),
        Rpc.expectRequests(
          compactHost,
          WS_METHODS.subscribeServerConfig,
          "sends compact capability flags and digests",
          (reqs) => {
            expect(reqs[0]!.payload).toMatchObject({
              ...COMPACT_CONFIG_OPTS,
              keybindingsDefaultsDigest: KEYBINDINGS_DEFAULTS_DIGEST,
              settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
              workspaceSnapshotsOnDemand: true,
              discoveryDeltas: true,
              checkStampDeltas: true,
            });
          },
        ),
        Rpc.expectSession(
          compactHost,
          "expands default keybindings, capability profiles, and sparse settings",
          ({ initialConfig }) => {
            expect(initialConfig.keybindings).toEqual(DEFAULT_RESOLVED_KEYBINDINGS);
            expect(initialConfig.providers).toEqual(FULL_COMPACT_PROVIDERS);
            expect(initialConfig.settings).toEqual(initialSettings);
          },
        ),

        Rpc.startConfigSub(compactHost, { count: 6, subscribeOptions: COMPACT_CONFIG_OPTS }),
        Rpc.expectRequests(
          compactHost,
          WS_METHODS.subscribeServerConfig,
          "multiplexes on 1 wire request",
          (reqs) => expect(reqs).toHaveLength(1),
        ),
        Rpc.sendConfig(compactHost, {
          chunks: [
            {
              version: 1,
              type: "settingsPatched",
              payload: diffServerSettingsWire(initialSettings, nextSettings),
            },
            {
              version: 1,
              type: "keybindingsUpdated",
              payload: { keybindings: overrideRule, issues: [], overridesOnly: true },
            },
            {
              version: 1,
              type: "usageLimitSourcesUpdated",
              payload: {
                sources: [
                  {
                    id: UsageLimitSourceId.make("proxy"),
                    kind: "cliproxy",
                    label: "Proxy",
                    checkedAt: T0,
                    accounts: [
                      {
                        id: "acc-1",
                        driver: TEST_PROVIDER.driver,
                        usageLimits: {
                          checkedAt: T0,
                          windows: [
                            { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 25 },
                          ],
                        },
                      },
                    ],
                  },
                ],
              },
            },
            {
              version: 1,
              type: "checkStampsUpdated",
              payload: {
                providers: [
                  {
                    instanceId: TEST_PROVIDER.instanceId,
                    checkedAt: T1,
                    usageLimitsCheckedAt: T1,
                  },
                ],
                usageLimitSources: [
                  {
                    id: UsageLimitSourceId.make("proxy"),
                    checkedAt: T1,
                    accounts: [{ index: 0, id: "acc-1", checkedAt: T1 }],
                  },
                ],
              },
            },
            {
              version: 1,
              type: "discoveryUpdated",
              payload: {
                directEndpoints: [{ httpBaseUrl: "http://192.168.1.99:3773", kind: "lan" }],
              },
            },
          ],
        }),
        Rpc.expectConfigSub(compactHost, "delivers expanded live merges", (live) => {
          expect(live.map((e) => e.type)).toEqual([
            "snapshot",
            "settingsUpdated",
            "keybindingsUpdated",
            "usageLimitSourcesUpdated",
            "checkStampsUpdated",
            "discoveryUpdated",
          ]);
          if (live[1]?.type === "settingsUpdated") {
            expect(live[1].payload.settings).toEqual(nextSettings);
          }
          if (live[2]?.type === "keybindingsUpdated") {
            expect(live[2].payload.keybindings).toHaveLength(DEFAULT_RESOLVED_KEYBINDINGS.length);
            expect(
              live[2].payload.keybindings.filter((r) => r.command === "terminal.toggle"),
            ).toEqual(overrideRule);
          }
        }),
        Rpc.expectConfigReplay(
          compactHost,
          { count: 2, subscribeOptions: COMPACT_CONFIG_OPTS },
          "replays merged snapshot and usageLimitSources",
          (replayed) => {
            expect(replayed[0]).toMatchObject({
              type: "snapshot",
              config: {
                settings: nextSettings,
                providers: [{ instanceId: "codex", checkedAt: T1, usageLimits: { checkedAt: T1 } }],
                directEndpoints: [{ httpBaseUrl: "http://192.168.1.99:3773", kind: "lan" }],
              },
            });
            expect(replayed[1]).toMatchObject({
              type: "usageLimitSourcesUpdated",
              payload: {
                sources: [
                  {
                    id: "proxy",
                    checkedAt: T1,
                    accounts: [{ id: "acc-1", usageLimits: { checkedAt: T1 } }],
                  },
                ],
              },
            });
          },
        ),

        Rpc.sendConfig(compactHost, {
          chunks: [{ version: 1, type: "usageLimitSourcesUpdated", payload: { sources: [] } }],
        }),
        Story.settle(1),
        Rpc.expectConfigReplay(
          compactHost,
          { count: 2, subscribeOptions: COMPACT_CONFIG_OPTS },
          "replays cleared usageLimitSources",
          (replayed) => {
            expect(replayed[1]).toEqual({
              version: 1,
              type: "usageLimitSourcesUpdated",
              payload: { sources: [] },
            });
          },
        ),
      );
    },
  );

  it.effect(
    "opens dedicated config streams with exact payload flags when delta options are opted out",
    () => {
      const host = Rpc.box("rpc-optout-host");

      return Story.make({
        name: "rpc-config-opt-outs",
        hosts: [host],
        connection: COMPACT_CONFIG_OPTS,
      })(
        Story.Client.registerBearer(host, { bearerToken: "optout-token" }),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        Rpc.expectConfigReplay(
          host,
          { count: 1, subscribeOptions: { discoveryDeltas: false } },
          "receives snapshot with discoveryDeltas opted out",
          (events) => expect(events).toHaveLength(1),
        ),
        Rpc.expectConfigReplay(
          host,
          { count: 1, subscribeOptions: { checkStampDeltas: false } },
          "receives snapshot with checkStampDeltas opted out",
          (events) => expect(events).toHaveLength(1),
        ),
        Rpc.expectRequests(
          host,
          WS_METHODS.subscribeServerConfig,
          "sends exact opt-out flags on dedicated subscriptions",
          (reqs) => {
            expect(reqs.slice(1).map((r) => r.payload)).toEqual([
              expect.objectContaining({ discoveryDeltas: false, checkStampDeltas: true }),
              expect.objectContaining({ discoveryDeltas: true, checkStampDeltas: false }),
            ]);
          },
        ),
      );
    },
  );

  it.effect(
    "filters unknown forward-compat config members while preserving verbatim server settings",
    () => {
      const edgeHost = Rpc.box("rpc-forward-compat-host");
      const shortcut = compileResolvedKeybindingsConfig([
        { key: "mod+j", command: "terminal.toggle" },
      ])[0]!.shortcut;
      const serverCustomSettings = { ...DEFAULT_SERVER_SETTINGS, defaultAutoPull: true };

      return Story.make({ name: "rpc-forward-compat-config", hosts: [edgeHost] })(
        Rpc.serveConfig(edgeHost, ({ config }) => ({
          version: 1,
          type: "snapshot",
          config: {
            ...Rpc.encodeConfig({ ...config, settings: serverCustomSettings }),
            keybindings: [
              { command: "someFuture.toggle", shortcut },
              { command: "terminal.toggle", shortcut },
            ],
            issues: [{ kind: "keybindings.future-issue", message: "Newer server" }],
            availableEditors: ["some-future-editor", "zed"],
          },
        })),
        Rpc.openDirect(edgeHost, { sessionOptions: DELTA_OPTS }),
        Rpc.expectSession(
          edgeHost,
          "filters unknown members and preserves verbatim server settings",
          ({ initialConfig }) => {
            expect(initialConfig.keybindings).toEqual([{ command: "terminal.toggle", shortcut }]);
            expect(initialConfig.issues).toEqual([]);
            expect(initialConfig.availableEditors).toEqual(["zed"]);
            expect(initialConfig.settings).toEqual(serverCustomSettings);
          },
        ),
        Rpc.closeDirect(edgeHost),
      );
    },
  );

  it.effect(
    "falls back once on the same socket when provider or checkStamp deltas lack a baseline",
    () => {
      const edgeHost = Rpc.box("rpc-missing-baseline-host");
      const { models: _m, ...missingBaselineDelta } = TEST_PROVIDER;
      const missingBaselineEvents = [
        {
          version: 1,
          type: "providerStatusDeltas",
          payload: { providers: [missingBaselineDelta] },
        },
        {
          version: 1,
          type: "checkStampsUpdated",
          payload: { providers: [{ instanceId: TEST_PROVIDER.instanceId, checkedAt: T1 }] },
        },
      ];

      return Story.make({ name: "rpc-missing-baseline-fallback", hosts: [edgeHost] })(
        ...missingBaselineEvents.flatMap((deltaEvent) => [
          Rpc.serveConfig(edgeHost, ({ config, index }) =>
            index === 0
              ? Rpc.compactSnapshot(config, { providers: [] })
              : Rpc.snapshot({ ...config, providers: [TEST_PROVIDER] }),
          ),
          Rpc.openDirect(edgeHost, { sessionOptions: DELTA_OPTS }),
          Rpc.startConfigSub(edgeHost, {
            subscribeOptions: DELTA_OPTS,
            until: (ev) => ev.type === "snapshot" && ev.config.providers.length === 1,
          }),
          Rpc.sendConfig(edgeHost, { rawChunks: [deltaEvent] }),
          Rpc.awaitConfigInterrupted(edgeHost, 0),
          Rpc.sendConfig(edgeHost, { exit: "success" }),
          Rpc.expectConfigSub(edgeHost, "recovers provider snapshot on fallback", (events) => {
            const recovered = events.at(-1);
            expect(recovered?.type).toBe("snapshot");
            if (recovered?.type === "snapshot") {
              expect(recovered.config.providers.map((p) => p.instanceId)).toEqual([
                TEST_PROVIDER.instanceId,
              ]);
            }
          }),
          Rpc.expectRequests(
            edgeHost,
            WS_METHODS.subscribeServerConfig,
            "single fallback disables delta flags",
            (reqs) => {
              expect(reqs).toHaveLength(2);
              expect(reqs[1]!.payload).toMatchObject({ modelCapabilityProfiles: true });
              expect(reqs[1]!.payload).not.toHaveProperty("providerStatusDeltas");
              expect(reqs[1]!.payload).not.toHaveProperty("checkStampDeltas");
            },
          ),
          Rpc.closeDirect(edgeHost),
        ]),
      );
    },
  );

  it.effect(
    "rejects mismatched or malformed initial config and closes on post-ready errors or interrupts",
    () => {
      const wrongEnvHost = Rpc.box("rpc-wrong-env-host");
      const malformedHost = Rpc.box("rpc-malformed-host");
      const postReadyHost = Rpc.box("rpc-post-ready-host");

      return Story.make({
        name: "rpc-config-error-handling",
        hosts: [wrongEnvHost, malformedHost, postReadyHost],
      })(
        Rpc.serveConfig(wrongEnvHost, ({ config }) =>
          Rpc.snapshot({
            ...config,
            environment: {
              ...config.environment,
              environmentId: EnvironmentId.make("wrong-env-id"),
            },
          }),
        ),
        Rpc.openDirect(wrongEnvHost, { awaitReady: false }),
        Rpc.expectDirectReadyFailure(wrongEnvHost, { tag: "ConnectionBlockedError" }),
        Rpc.closeDirect(wrongEnvHost),

        Rpc.serveConfig(malformedHost, () => ({ version: 1, type: "snapshot", config: "bad" })),
        Rpc.openDirect(malformedHost, { awaitReady: false }),
        Rpc.expectDirectReadyFailure(malformedHost, { tag: "ConnectionBlockedError" }),
        Rpc.expectDirectClosed(malformedHost, {
          tag: "ConnectionBlockedError",
          reason: "unsupported",
          hop: "server",
        }),
        Rpc.closeDirect(malformedHost),

        Rpc.openDirect(postReadyHost),
        Rpc.sendConfig(postReadyHost, {
          rawChunks: (config) => [
            { version: 1, type: "snapshot", config: { ...Rpc.encodeConfig(config), cwd: 42 } },
          ],
        }),
        Rpc.expectDirectClosed(postReadyHost, {
          tag: "ConnectionTransientError",
          reason: "remote-unavailable",
          hop: "server",
        }),
        Rpc.closeDirect(postReadyHost),

        Rpc.openDirect(postReadyHost),
        Rpc.sendConfig(postReadyHost, { exit: "interrupt" }),
        Rpc.expectDirectClosed(postReadyHost, {
          tag: "ConnectionTransientError",
          reason: "remote-unavailable",
        }),
        Rpc.closeDirect(postReadyHost),
      );
    },
  );

  it.effect(
    "applies per-target environmentThemes predicates and shares the multiplexed config stream",
    () => {
      const host = Rpc.box("rpc-themed-host");
      const themedOpts = {
        environmentThemes: (target: { readonly _tag: string }) =>
          target._tag === "PrimaryConnectionTarget",
      };

      return Story.make({ name: "rpc-themed-predicate", hosts: [host] })(
        Rpc.openDirect(host, { target: "primary", sessionOptions: themedOpts }),
        Rpc.expectRequests(
          host,
          WS_METHODS.subscribeServerConfig,
          "primary requests environmentThemes",
          (reqs) => {
            expect(reqs[0]!.payload).toMatchObject({ environmentThemes: true });
          },
        ),
        Rpc.closeDirect(host),

        Rpc.openDirect(host, { target: "bearer", sessionOptions: themedOpts }),
        Rpc.expectRequests(
          host,
          WS_METHODS.subscribeServerConfig,
          "bearer omits environmentThemes",
          (reqs) => {
            expect(reqs[0]!.payload).not.toHaveProperty("environmentThemes");
          },
        ),
        Rpc.expectConfigReplay(
          host,
          { count: 1 },
          "bearer subscriber receives snapshot on shared stream",
          (events) => expect(events).toHaveLength(1),
        ),
        Rpc.expectRequests(host, WS_METHODS.subscribeServerConfig, "shares 1 wire stream", (reqs) =>
          expect(reqs).toHaveLength(1),
        ),
        Rpc.closeDirect(host),
      );
    },
  );

  it.effect(
    "preserves durable server config state across Defect and EnvironmentAuthorizationError reconnects",
    () => {
      const durableHost = Rpc.box("rpc-durable-host");
      const firstThemes = [
        {
          id: "first-theme",
          name: "First theme",
          appearance: "dark" as const,
          canvas: "#111111",
          accent: "#ffffff",
        },
      ];

      return Story.make({
        name: "rpc-durable-config-reconnect",
        hosts: [durableHost],
        connection: COMPACT_CONFIG_OPTS,
      })(
        Story.Client.registerBearer(durableHost, { bearerToken: "durable-token" }),
        Story.Client.awaitConnected(durableHost, { minGeneration: 1 }),
        Rpc.openDurableConfig(durableHost, COMPACT_CONFIG_OPTS),
        Story.Host.pushConfig(durableHost, {
          version: 1,
          type: "environmentThemesUpdated",
          payload: { themes: firstThemes },
        }),
        Rpc.expectDurableConfig(
          durableHost,
          "receives initial environment themes",
          (c) => c.environmentThemes?.[0]?.id === "first-theme",
          (c) => expect(c.environmentThemes).toEqual(firstThemes),
        ),

        Story.Host.configure(durableHost, "update label before defect", (h) => {
          h.serverConfig = {
            ...h.serverConfig,
            environment: { ...h.descriptor, label: "Recovered After Defect" },
          };
        }),
        Rpc.sendConfig(durableHost, { defect: "config stream died" }),
        Story.Client.awaitPhase(durableHost, "backoff"),
        Story.advance("5 seconds"),
        Story.Client.awaitConnected(durableHost, { minGeneration: 2 }),
        Rpc.expectDurableConfig(
          durableHost,
          "preserves themes after defect reconnect",
          (c) => c.environment.label === "Recovered After Defect",
          (c) => expect(c.environmentThemes).toEqual(firstThemes),
        ),

        Story.Host.configure(durableHost, "update label before auth error", (h) => {
          h.serverConfig = {
            ...h.serverConfig,
            environment: { ...h.descriptor, label: "Recovered After Auth Error" },
          };
        }),
        Rpc.sendConfig(durableHost, { authError: "config subscription rejected" }),
        Story.Client.awaitPhase(
          durableHost,
          "blocked",
          (s) =>
            s.lastFailure?._tag === "ConnectionBlockedError" &&
            s.lastFailure.reason === "permission",
        ),
        Story.Client.retryNow(durableHost),
        Story.advance("100 millis"),
        Rpc.expectDurableConfig(
          durableHost,
          "preserves themes after auth error reconnect",
          (c) => c.environment.label === "Recovered After Auth Error",
          (c) => expect(c.environmentThemes).toEqual(firstThemes),
        ),
      );
    },
  );

  it.effect(
    "reuses cached ServerConfig via knownConfigDigest on reconnect, keeps live settingsPatched working, and tolerates old servers",
    () => {
      const host = Rpc.box("rpc-known-digest-host");
      const initialSettings = { ...DEFAULT_SERVER_SETTINGS, defaultAutoPull: true };
      let emulateOldServer = false;
      let nextServerTime = T0;
      let currentProviders: ServerConfigType["providers"] = [TEST_PROVIDER];
      const answers: Array<"snapshot" | "snapshotUnchanged"> = [];

      return Story.make({
        name: "rpc-known-config-digest",
        hosts: [host],
        connection: DELTA_OPTS,
      })(
        Story.Host.configure(host, "seed initial config", (h) => {
          h.serverConfig = {
            ...h.serverConfig,
            keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
            providers: currentProviders,
            settings: initialSettings,
            serverTime: nextServerTime,
          };
        }),
        Rpc.serveConfig(host, ({ config, input }) => {
          const current: ServerConfigType = {
            ...config,
            providers: currentProviders,
            serverTime: nextServerTime,
          };
          if (
            !emulateOldServer &&
            typeof input.knownConfigDigest === "string" &&
            input.knownConfigDigest === serverConfigSnapshotDigest(current)
          ) {
            answers.push("snapshotUnchanged");
            return serverConfigSnapshotUnchangedEvent(current);
          }
          answers.push("snapshot");
          return Rpc.compactSnapshot(current, {
            providers: current.providers,
            settings: current.settings,
          });
        }),

        Story.Client.registerBearer(host, { bearerToken: "digest-token" }),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        Rpc.openDurableConfig(host, DELTA_OPTS),
        Rpc.expectDurableConfig(
          host,
          "loads initial settings",
          (c) => c.settings.defaultAutoPull === true,
          (c) => expect(c.settings.defaultAutoPull).toBe(true),
        ),
        Story.advance("4 seconds"),

        Story.Host.configure(host, "bump provider checkedAt and serverTime", () => {
          nextServerTime = T1;
          currentProviders = [{ ...TEST_PROVIDER, checkedAt: T1 }];
        }),
        Story.Host.dropSockets(host, { code: 1006 }),
        Story.Client.awaitPhase(host, "backoff"),
        Story.advance("5 seconds"),
        Story.Client.awaitConnected(host, { minGeneration: 2 }),
        Rpc.expectRequests(
          host,
          WS_METHODS.subscribeServerConfig,
          "reconnect sends knownConfigDigest",
          (reqs) => {
            expect(reqs[0]!.payload).toMatchObject({
              knownConfigDigest: expect.stringMatching(/^[0-9a-f]{16}$/),
            });
          },
        ),
        Rpc.expectSession(
          host,
          "expands snapshotUnchanged with fresh stamps",
          ({ initialConfig }) => {
            expect(answers).toEqual(["snapshot", "snapshotUnchanged"]);
            expect(initialConfig.serverTime).toBe(T1);
            expect(initialConfig.providers[0]?.checkedAt).toBe(T1);
            expect(initialConfig.settings.defaultAutoPull).toBe(true);
          },
        ),
        Rpc.sendConfig(host, {
          chunks: [
            {
              version: 1,
              type: "settingsPatched",
              payload: diffServerSettingsWire(initialSettings, {
                ...initialSettings,
                sidebarAutoSettleOnMerge: false,
              }),
            },
          ],
        }),
        Rpc.expectDurableConfig(
          host,
          "applies live settingsPatched after snapshotUnchanged",
          (c) => c.settings.sidebarAutoSettleOnMerge === false,
          (c) => expect(c.settings.sidebarAutoSettleOnMerge).toBe(false),
        ),

        Story.Host.configure(host, "emulate older server ignoring knownConfigDigest", () => {
          emulateOldServer = true;
        }),
        Story.Host.dropSockets(host, { code: 1006 }),
        Story.Client.awaitPhase(host, "backoff"),
        Story.advance("5 seconds"),
        Story.Client.awaitConnected(host, { minGeneration: 3 }),
        Rpc.expectSession(host, "accepts full snapshot from older server", ({ initialConfig }) => {
          expect(answers).toEqual(["snapshot", "snapshotUnchanged", "snapshot"]);
          expect(initialConfig.settings.defaultAutoPull).toBe(true);
        }),
      );
    },
  );

  describe("a stored config that is known by its digest", () => {
    const setup = (name: string) => {
      const host = Rpc.box(name);
      const configured = (settings: Partial<ServerConfigType["settings"]>) =>
        Story.Host.configure(host, "has its settings", (h) => {
          h.serverConfig = {
            ...h.serverConfig,
            keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
            settings: { ...DEFAULT_SERVER_SETTINGS, ...settings },
          };
        });
      const serve = (onRequest?: () => void) =>
        Rpc.serveConfig(host, ({ config, input }) => {
          onRequest?.();
          return input.knownConfigDigest === serverConfigSnapshotDigest(config)
            ? serverConfigSnapshotUnchangedEvent(config)
            : Rpc.compactSnapshot(config, {
                providers: config.providers,
                settings: config.settings,
              });
        });
      return { host, configured, serve };
    };

    it.effect("is asked about before it is read, and read only if it still holds", () => {
      const { host, configured, serve } = setup("rpc-known-config");
      let stored: ServerConfigType | undefined;
      let readable = true;
      const loadedAfter: Array<number> = [];
      let requests = 0;
      const expectSession = (label: string, autoPull: boolean) =>
        Rpc.expectSession(host, label, ({ initialConfig }) => {
          expect(initialConfig.settings.defaultAutoPull).toBe(autoPull);
        });
      const reconnect = (generation: number) => [
        Story.Host.dropSockets(host, { code: 1006 }),
        Story.Client.awaitPhase(host, "backoff"),
        Story.advance("5 seconds"),
        Story.Client.awaitConnected(host, { minGeneration: generation }),
      ];
      return Story.make({
        name: "rpc-known-config",
        hosts: [host],
        connection: DELTA_OPTS,
        seedStorage: (storage) => {
          storage.serverConfigs = {
            knownServerConfig: () =>
              Effect.sync(
                () =>
                  stored && {
                    digest: serverConfigSnapshotDigest(stored),
                    load: Effect.sync(() => {
                      loadedAfter.push(requests);
                      return Option.some(readable ? stored! : { ...stored!, cwd: "/partly-read" });
                    }),
                  },
              ),
          };
        },
      })(
        configured({ defaultAutoPull: true }),
        Story.Host.configure(host, "was stored at the last launch", (h) => {
          stored = h.serverConfig;
        }),
        serve(() => {
          requests += 1;
        }),
        Story.Client.registerBearer(host, { bearerToken: "token" }),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        expectSession("uses the stored config", true),
        Story.Host.configure(host, "was asked first", () => expect(loadedAfter).toEqual([1])),

        configured({ defaultAutoPull: false }),
        ...reconnect(2),
        expectSession("uses what the host sent", false),
        Story.Host.configure(host, "read nothing", () => expect(loadedAfter).toEqual([1])),

        configured({ defaultAutoPull: true }),
        Story.Host.configure(host, "holds a config this app reads only part of", () => {
          readable = false;
        }),
        ...reconnect(3),
        expectSession("asks again for all of it", true),
        Story.Host.configure(host, "without the digest", () => {
          expect(loadedAfter).toEqual([1, 3]);
          expect(requests).toBe(4);
        }),
      );
    });

    it.effect("is the one a host sent seconds ago, until the environment is cleared", () => {
      const { host, configured, serve } = setup("rpc-kept-config");
      let clears = 0;
      const digests = (label: string, expected: ReadonlyArray<unknown>) =>
        Rpc.expectRequests(host, WS_METHODS.subscribeServerConfig, label, (requests) => {
          expect(
            requests.map(
              ({ payload }) => typeof (payload as Record<string, unknown>).knownConfigDigest,
            ),
          ).toEqual(expected);
        });
      const reconnect = (generation: number) => [
        Story.Host.dropSockets(host, { code: 1006 }),
        Story.Client.awaitPhase(host, "backoff"),
        Story.advance("5 seconds"),
        Story.Client.awaitConnected(host, { minGeneration: generation }),
      ];
      return Story.make({
        name: "rpc-kept-config",
        hosts: [host],
        connection: DELTA_OPTS,
        seedStorage: (storage) => {
          const configs = makeSharedServerConfigs(
            () => 0,
            () => clears,
          );
          storage.serverConfigs = {
            knownServerConfig: (id) => Effect.sync(() => configs.known(id)),
            keepServerConfigs: configs.keep,
          };
        },
      })(
        configured({ defaultAutoPull: true }),
        serve(),
        Story.Client.registerBearer(host, { bearerToken: "token" }),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        digests("the first connect knows none", ["undefined"]),
        ...reconnect(2),
        digests("a reconnect before any save names it", ["string"]),
        Story.Host.configure(host, "is cleared", () => {
          clears += 1;
        }),
        ...reconnect(3),
        digests("a cleared one is forgotten", ["undefined"]),
      );
    });

    it.effect("goes by the digest of a host of another version", () => {
      const { host, configured } = setup("rpc-host-digest");
      const answers: Array<string> = [];
      let hostDigest: string | undefined;
      const reconnect = [
        Story.Host.dropSockets(host, { code: 1006 }),
        Story.Client.awaitPhase(host, "backoff"),
        Rpc.advanceUntilConnected(host, { maxSeconds: 60 }),
      ];
      return Story.make({
        name: "rpc-host-digest",
        hosts: [host],
        connection: DELTA_OPTS,
        seedStorage: (storage) => {
          const configs = makeSharedServerConfigs(
            () => 0,
            () => 0,
          );
          storage.serverConfigs = {
            knownServerConfig: (id) => Effect.sync(() => configs.known(id)),
            keepServerConfigs: configs.keep,
          };
        },
      })(
        configured({ defaultAutoPull: true }),
        Rpc.serveConfig(host, ({ config, input }) => {
          const encoded = Rpc.encodeConfig(config);
          // An older host lacks one setting and has one that was removed since.
          const { defaultAutoPull: _newer, ...older } = encoded.settings;
          const settings = { ...older, removedSetting: true };
          const expected = hostDigest ?? serverConfigSnapshotDigest(config, settings);
          if (input.knownConfigDigest === expected) {
            answers.push("unchanged");
            return serverConfigSnapshotUnchangedEvent(config);
          }
          answers.push("full");
          return hostDigest === undefined
            ? { version: 1, type: "snapshot", config: { ...encoded, settings } }
            : { ...Rpc.snapshot(config), configDigest: hostDigest };
        }),
        Story.Client.registerBearer(host, { bearerToken: "token" }),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        ...reconnect,
        ...reconnect,
        Story.Host.configure(host, "matched the older host's digest twice", () => {
          expect(answers).toEqual(["full", "unchanged", "unchanged"]);
          hostDigest = "digest-of-a-newer-host";
        }),
        ...reconnect,
        ...reconnect,
        Story.Host.configure(host, "echoed the newer host's digest", () => {
          expect(answers.slice(3)).toEqual(["full", "unchanged"]);
        }),
        Rpc.sendConfig(host, {
          chunks: [
            {
              version: 1,
              type: "settingsUpdated",
              payload: { settings: { ...DEFAULT_SERVER_SETTINGS, threadTitleInstructions: "x" } },
            },
          ],
        }),
        Story.advance("1 second"),
        ...reconnect,
        Story.Host.configure(host, "dropped that digest after a live update", () => {
          expect(answers.slice(5)).toEqual(["full"]);
        }),
      );
    });
  });
});
