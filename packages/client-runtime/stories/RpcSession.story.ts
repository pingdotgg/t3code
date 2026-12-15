import {
  DEFAULT_SERVER_SETTINGS,
  SERVER_SETTINGS_DEFAULTS_DIGEST,
  UsageLimitSourceId,
  diffServerSettingsWire,
  type ServerConfig as ServerConfigType,
} from "@t3tools/contracts";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  KEYBINDINGS_DEFAULTS_DIGEST,
  compileResolvedKeybindingsConfig,
} from "@t3tools/shared/keybindings";
import { describe, expect, it } from "@effect/vitest";

import * as Story from "../testkit/story/Story.ts";

const { Rpc } = Story;

const { COMPACT_CONFIG_OPTS, T0, T1, TEST_PROVIDER } = Rpc;

describe("Spec: RPC Session, Wire Protocol, and Server Config Stream", () => {
  it.effect(
    "speaks the real WS RPC wire protocol: handshake, slow 4000 B/s split frames, Ack batching, tracing, telemetry, and keepalive",
    () => {
      const wireHost = Rpc.box("rpc-wire-host", {
        label: "Wire Host",
        httpBaseUrl: "https://wire.example.test",
        capabilities: { repositoryIdentity: true, wsAckWindow: 4 },
      });
      const legacyHost = Rpc.box("rpc-legacy-host", {
        label: "Legacy Host",
        httpBaseUrl: "https://legacy-rpc.example.test",
      });

      return Story.make({ name: "rpc-wire-protocol", hosts: [wireHost, legacyHost] })(
        // 1. Slow 4000 B/s splitSocketFrame handshake succeeds and suppresses initial config Ack.
        Rpc.serveSplitConfig(wireHost, {
          cwd: `/workspace/${"🚀".repeat(8_000)}`,
          partBytes: 4_000,
          interval: "1 second",
        }),
        Story.Client.registerBearer(wireHost, { bearerToken: "wire-token" }),
        Rpc.awaitSplitHandshake(wireHost, {
          maxSeconds: 20,
          expectQueryParams: ["frameParts=1", "ackWindow="],
          minParts: 4,
          expectCwdContains: "🚀",
        }),
        Rpc.expectInitialConfigNoAcks(wireHost),

        // 2. Inbound frame telemetry, traced probe awaitingReply, wsAckWindow batching vs 1-for-1 terminal streams, and burst recovery.
        Rpc.verifyInboundFrameCounter(wireHost),
        Rpc.verifyTracedProbe(wireHost, {
          delay: "50 millis",
          advance: "60 millis",
          spanName: "test.caller",
        }),
        Rpc.verifyAckWindowBatching(wireHost, { chunks: 16, expectedAcks: 4 }),
        Rpc.verifyTerminalOneToOneAcks(wireHost, {
          threadId: "thread-1",
          terminalId: "default",
          payloads: ["hello", "x".repeat(40 * 1024)],
        }),
        Rpc.verifyBurstInterruptDoesNotWedgeProbe(wireHost, { chunks: 64 }),

        // 3. Legacy server without wsAckWindow sends 1 Ack per chunk; active traffic suppresses Pings; 5s idle pings; 15s silence closes.
        Rpc.openDirect(legacyHost),
        Rpc.verifyAckWindowBatching(legacyHost, { chunks: 4, expectedAcks: 4 }),
        Rpc.setSuppressPong(legacyHost, true),
        Rpc.rememberPings(legacyHost),
        Rpc.sendPeriodicPongs(legacyHost, { count: 5, interval: "4 seconds" }),
        Rpc.expectPings(legacyHost, { delta: 0 }),

        Story.advance("5 seconds"),
        Rpc.expectPings(legacyHost, { delta: 1 }),
        Rpc.sendPong(legacyHost),
        Rpc.expectDirectOpen(legacyHost),

        Rpc.startDrainingConfigStream(legacyHost),
        Story.advance("15 seconds"),
        Rpc.expectDirectClosed(legacyHost, {
          tag: "ConnectionTransientError",
          reason: "transport",
          expectSocketCount: 1,
          expectProbeFails: true,
          expectDrainingStreamFails: true,
        }),
        Rpc.closeDirect(legacyHost),

        // 4. Throttled clock (+16s delay on 10s pingInterval) probes instead of dropping, then enforces timeout.
        Rpc.resetConfigHandler(legacyHost),
        Rpc.openDirect(legacyHost, {
          sessionOptions: { pingInterval: "10 seconds" },
          throttledClock: true,
        }),
        Story.advance("7 seconds"),
        Rpc.sendPong(legacyHost),
        Rpc.injectClockThrottle(legacyHost, 16_000),
        Story.advance("3 seconds"),
        Rpc.expectPings(legacyHost, { exact: 0 }),

        // Waking 26s after last frame with no ping sent yet probes without dropping.
        Story.advance("23 seconds"),
        Rpc.expectPings(legacyHost, { exact: 1 }),
        Rpc.expectDirectOpen(legacyHost),

        Rpc.sendPong(legacyHost),
        Story.advance("9 seconds"),
        Rpc.expectPings(legacyHost, { exact: 1 }),
        Story.advance("1 second"),
        Rpc.expectPings(legacyHost, { exact: 2 }),
        Story.advance("4999 millis"),
        Rpc.expectDirectOpen(legacyHost),
        Story.advance("1 millis"),
        Rpc.expectDirectClosed(legacyHost, {
          tag: "ConnectionTransientError",
          reason: "transport",
        }),
        Rpc.closeDirect(legacyHost),

        // 5. Scope release closes an open WebSocket cleanly.
        Rpc.openDirect(legacyHost),
        Rpc.expectDirectSocketState(legacyHost, "open"),
        Rpc.closeDirect(legacyHost),
        Rpc.expectDirectSocketState(legacyHost, "closed"),
      );
    },
  );

  it.effect(
    "multiplexes server config, expands compact snapshots and deltas, filters unknown members, and recovers from missing baselines or fatal failures",
    () => {
      const compactHost = Rpc.box("rpc-compact-host", {
        label: "Compact Host",
        httpBaseUrl: "https://compact.example.test",
      });
      const edgeHost = Rpc.box("rpc-edge-host", {
        label: "Edge Host",
        httpBaseUrl: "https://edge.example.test",
      });
      const durableHost = Rpc.box("rpc-durable-host", {
        label: "Durable Host",
        httpBaseUrl: "https://durable.example.test",
      });

      const sharedDescriptors = [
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
      const fullProviders: ServerConfigType["providers"] = [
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
              capabilities: { optionDescriptors: sharedDescriptors },
            },
            {
              slug: "gpt-b",
              name: "GPT B",
              isCustom: false,
              capabilities: { optionDescriptors: sharedDescriptors },
            },
          ],
        },
      ];
      const initialSettings = { ...DEFAULT_SERVER_SETTINGS, idleCompaction: "onReturn" as const };
      const nextSettings = { ...initialSettings, defaultAutoPull: true };
      const overrideRule = compileResolvedKeybindingsConfig([
        { key: "mod+alt+k", command: "terminal.toggle" },
      ]);
      const shortcut = compileResolvedKeybindingsConfig([
        { key: "mod+j", command: "terminal.toggle" },
      ])[0]!.shortcut;
      const serverCustomSettings = { ...DEFAULT_SERVER_SETTINGS, defaultAutoPull: true };

      const deltaOpts = {
        keybindingsOverridesOnly: true,
        modelCapabilityProfiles: true,
        sparseSettings: true,
        providerStatusDeltas: true,
      } as const;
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
          payload: {
            providers: [{ instanceId: TEST_PROVIDER.instanceId, checkedAt: T1 }],
          },
        },
      ];

      const themedOpts = {
        environmentThemes: (target: { readonly _tag: string }) =>
          target._tag === "PrimaryConnectionTarget",
      };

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
        name: "rpc-server-config-multiplex",
        hosts: [compactHost, edgeHost, durableHost],
        connection: COMPACT_CONFIG_OPTS,
      })(
        // 1. Compact snapshot expansion, live delta merges, replay, empty usageLimitSources removal, and opt-outs.
        Rpc.serveCompactThenFullConfig(compactHost, { fullProviders, initialSettings }),
        Story.Client.registerBearer(compactHost, { bearerToken: "compact-token" }),
        Story.Client.awaitConnected(compactHost, { minGeneration: 1 }),
        Rpc.expectConfigRequestPayload(compactHost, {
          match: {
            ...COMPACT_CONFIG_OPTS,
            keybindingsDefaultsDigest: KEYBINDINGS_DEFAULTS_DIGEST,
            settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
            workspaceSnapshotsOnDemand: true,
            discoveryDeltas: true,
            checkStampDeltas: true,
          },
        }),
        Rpc.expectInitialConfig(
          compactHost,
          "expands default keybindings, capability profiles, and sparse settings",
          (initial) => {
            expect(initial.keybindings).toEqual(DEFAULT_RESOLVED_KEYBINDINGS);
            expect(initial.providers).toEqual(fullProviders);
            expect(initial.settings).toEqual(initialSettings);
          },
        ),

        Rpc.collectConfigEvents(compactHost, {
          count: 6,
          subscribeOptions: COMPACT_CONFIG_OPTS,
          expectWireRequests: 1,
        }),
        Rpc.pushConfigChunks(compactHost, [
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
        ]),
        Rpc.expectCollectedConfigEvents(compactHost, "delivers expanded live merges", (live) => {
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

        // Clearing usageLimitSources to [] replays empty removal.
        Rpc.pushConfigChunks(compactHost, [
          { version: 1, type: "usageLimitSourcesUpdated", payload: { sources: [] } },
        ]),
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

        // Explicit false opt-outs open dedicated subscriptions with exact payload flags.
        Rpc.expectConfigOptOutRequests(compactHost, [
          {
            subscribe: { discoveryDeltas: false },
            expectPayload: { discoveryDeltas: false, checkStampDeltas: true },
          },
          {
            subscribe: { checkStampDeltas: false },
            expectPayload: { discoveryDeltas: true, checkStampDeltas: false },
          },
        ]),

        // 2. Forward-compat filtering & verbatim server settings on plain snapshot.
        Rpc.serveForwardCompatSnapshot(edgeHost, {
          settings: serverCustomSettings,
          keybindings: [
            { command: "someFuture.toggle", shortcut },
            { command: "terminal.toggle", shortcut },
          ],
          issues: [{ kind: "keybindings.future-issue", message: "Newer server" }],
          availableEditors: ["some-future-editor", "zed"],
        }),
        Rpc.openDirect(edgeHost, { sessionOptions: deltaOpts }),
        Rpc.expectInitialConfig(
          edgeHost,
          "filters unknown members and preserves verbatim server settings",
          (cfg) => {
            expect(cfg.keybindings).toEqual([{ command: "terminal.toggle", shortcut }]);
            expect(cfg.issues).toEqual([]);
            expect(cfg.availableEditors).toEqual(["zed"]);
            expect(cfg.settings).toEqual(serverCustomSettings);
          },
        ),
        Rpc.closeDirect(edgeHost),

        // 3. Missing-baseline providerStatusDeltas & checkStampsUpdated single same-socket fallback.
        ...missingBaselineEvents.flatMap((deltaEvent) => [
          Rpc.serveCompactThenFallback(edgeHost, { provider: TEST_PROVIDER }),
          Rpc.openDirect(edgeHost, { sessionOptions: deltaOpts }),
          Rpc.verifyMissingBaselineFallback(edgeHost, {
            deltaOpts,
            deltaEvent,
            expectProviderIds: [TEST_PROVIDER.instanceId],
          }),
          Rpc.closeDirect(edgeHost),
        ]),

        // 4. Mismatched envId, malformed config before/after readiness, and server Interrupt.
        Rpc.serveWrongEnvironmentSnapshot(edgeHost, "wrong-env-id"),
        Rpc.openDirect(edgeHost, { awaitReady: false }),
        Rpc.expectDirectReadyFailure(edgeHost, { tag: "ConnectionBlockedError" }),
        Rpc.closeDirect(edgeHost),

        Rpc.serveMalformedConfigSnapshot(edgeHost),
        Rpc.openDirect(edgeHost, { awaitReady: false }),
        Rpc.expectDirectReadyFailure(edgeHost, {
          tag: "ConnectionBlockedError",
          closedReason: "unsupported",
          closedHop: "server",
        }),
        Rpc.closeDirect(edgeHost),

        Rpc.resetConfigHandler(edgeHost),
        Rpc.openDirect(edgeHost),
        Rpc.sendMalformedConfigUpdate(edgeHost),
        Rpc.expectDirectClosed(edgeHost, {
          tag: "ConnectionTransientError",
          reason: "remote-unavailable",
          hop: "server",
        }),
        Rpc.closeDirect(edgeHost),

        Rpc.openDirect(edgeHost),
        Rpc.sendConfigServerInterrupt(edgeHost),
        Rpc.expectDirectClosed(edgeHost, {
          tag: "ConnectionTransientError",
          reason: "remote-unavailable",
        }),
        Rpc.closeDirect(edgeHost),

        // 5. Per-target environmentThemes predicate requests on primary, omits on bearer, shares stream.
        Rpc.openDirect(edgeHost, { target: "primary", sessionOptions: themedOpts }),
        Rpc.expectConfigRequestPayload(edgeHost, { match: { environmentThemes: true } }),
        Rpc.closeDirect(edgeHost),

        Rpc.openDirect(edgeHost, { target: "bearer", sessionOptions: themedOpts }),
        Rpc.expectConfigRequestPayload(edgeHost, { without: ["environmentThemes"] }),
        Rpc.expectConfigReplay(
          edgeHost,
          { count: 1 },
          "bearer subscriber receives snapshot on shared stream",
          (events) => {
            expect(events).toHaveLength(1);
          },
        ),
        Rpc.expectConfigWireRequestCount(edgeHost, 1),
        Rpc.closeDirect(edgeHost),

        // 6. Durable makeEnvironmentServerConfigState survives Defect and EnvironmentAuthorizationError reconnects.
        Story.Client.registerBearer(durableHost, { bearerToken: "durable-token" }),
        Story.Client.awaitConnected(durableHost, { minGeneration: 1 }),
        Rpc.openConfigState(durableHost, COMPACT_CONFIG_OPTS),
        Story.Host.pushConfig(durableHost, {
          version: 1,
          type: "environmentThemesUpdated",
          payload: { themes: firstThemes },
        }),
        Rpc.expectDurableConfig(
          durableHost,
          "receives initial environment themes",
          (c) => c.environmentThemes?.[0]?.id === "first-theme",
          (c) => {
            expect(c.environmentThemes).toEqual(firstThemes);
          },
        ),

        // Defect on config stream triggers backoff -> reconnect preserving themes.
        Rpc.setHostLabel(durableHost, "Recovered After Defect"),
        Rpc.sendRawDefect(durableHost, "config stream died"),
        Story.Client.awaitPhase(durableHost, "backoff"),
        Story.advance("5 seconds"),
        Story.Client.awaitConnected(durableHost, { minGeneration: 2 }),
        Rpc.expectDurableConfig(
          durableHost,
          "preserves themes after defect reconnect",
          (c) => c.environment.label === "Recovered After Defect",
          (c) => {
            expect(c.environmentThemes).toEqual(firstThemes);
          },
        ),

        // EnvironmentAuthorizationError blocks with permission; retryNow reconnects preserving themes.
        Rpc.setHostLabel(durableHost, "Recovered After Auth Error"),
        Rpc.sendConfigAuthError(durableHost, "config subscription rejected"),
        Rpc.expectBlockedPermission(durableHost),
        Story.Client.retryNow(durableHost),
        Story.advance("100 millis"),
        Rpc.expectDurableConfig(
          durableHost,
          "preserves themes after auth error reconnect",
          (c) => c.environment.label === "Recovered After Auth Error",
          (c) => {
            expect(c.environmentThemes).toEqual(firstThemes);
          },
        ),
      );
    },
  );
});
