import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "@effect/vitest";

import * as Story from "../testkit/story/Story.ts";

const { Auth, Connection } = Story;

describe("Spec: Connection Lifecycle, Routing, Wakeups, and Registry", () => {
  it.effect(
    "ignores offline for primary, gates relay while offline, honors retryNow, and prioritizes disconnect over wakeups",
    () => {
      const primary = Story.Host.define("env-primary", {
        label: "Local Mac",
        httpBaseUrl: "http://127.0.0.1:3773",
      });
      const remote = Story.Host.define("env-remote", {
        label: "Remote Box",
        httpBaseUrl: "https://remote.example.test",
      });

      return Story.make({
        name: "startup-offline-gating-and-disconnect-priority",
        initialNetworkStatus: "offline",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [primary, remote],
      })(
        Story.Relay.linkHost(remote),
        Story.Client.setPlatformPrimary(primary),
        Story.Client.registerRelay(remote),

        Story.Client.awaitConnected(primary, { minGeneration: 1 }),
        Story.Client.awaitPhase(remote, "offline"),
        Connection.expectTransport(remote, { relayConnectCalls: 0, socketCount: 0 }),

        Story.Client.retryNow(remote),
        Story.Client.awaitConnected(remote, { minGeneration: 1 }),

        // Explicit disconnect beats concurrent wakeups and closes socket.
        Story.Network.wakeup("application-active"),
        Story.Network.wakeup("credentials-changed"),
        Story.Client.setEnabled(remote, false),
        Story.Client.awaitPhase(remote, "available"),
        Connection.expectStorage(remote, { disabled: true }),
        Connection.expectTransport(remote, { allSocketsClosed: true }),
      );
    },
  );

  it.effect(
    "self-heals crashed connectivity stream on online and presents involuntary close as reconnecting while keeping cached config",
    () => {
      const remote = Story.Host.define("env-remote-heal", {
        label: "Remote Box",
        httpBaseUrl: "https://remote-heal.example.test",
      });

      return Story.make({
        name: "self-healing-connectivity-and-involuntary-close",
        initialNetworkStatus: "offline",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [remote],
      })(
        Story.Relay.linkHost(remote),
        Story.Client.registerRelay(remote),
        Story.Client.awaitPhase(remote, "offline"),

        Story.Network.crashConnectivityStream(),
        Story.advance("2 seconds"),
        Story.Network.setStatus("online"),
        Story.Client.awaitConnected(remote, { minGeneration: 1 }),

        Connection.seedServerConfigCache(remote),
        Connection.setEndpoint(remote, { socketOpenDelay: "50 millis" }),
        Story.Host.dropSockets(remote, { code: 1012 }),
        Story.Client.awaitPhase(remote, "backoff"),
        Connection.expectState(remote, {
          phase: "backoff",
          presented: { phase: "reconnecting" },
        }),
        Story.Network.wakeup("application-active"),
        Story.Client.awaitPhase(remote, "connecting"),
        Connection.expectState(remote, {
          phase: "connecting",
          presented: {
            phase: ["connecting", "reconnecting"],
            error: null,
            traceId: null,
          },
        }),
        Connection.setEndpoint(remote, { socketOpenDelay: null }),
        Story.advance("1 second"),
        Story.Client.awaitConnected(remote, { minGeneration: 2 }),
        Connection.expectStorage(remote, { hasServerConfigCache: true }),
      );
    },
  );

  it.effect(
    "diagnoses direct-header WebSocket handshake failures via ws-ticket probe, stays idle while blocked, and recovers on network-changed",
    () => {
      const direct = Story.Host.define("env-direct", {
        label: "Direct Box",
        httpBaseUrl: "https://direct.example.test",
      });

      return Story.make({
        name: "direct-header-diagnosis-and-backoff",
        connection: { directWebSocketHeaders: true },
        hosts: [direct],
      })(
        Connection.setEndpoint(direct, { failSocketOpen: true }),
        Auth.setHostFault(direct, {
          wsTicket: {
            status: 401,
            credentialFailureReason: "session_revoked",
            traceId: "trace-revoked-1",
          },
        }),
        Story.Client.registerBearer(direct),
        Story.Client.awaitPhase(direct, "blocked"),
        Connection.expectState(direct, {
          phase: "blocked",
          failure: {
            tag: "ConnectionBlockedError",
            reason: "authentication",
            failureCause: "session_revoked",
            traceId: "trace-revoked-1",
          },
        }),
        Connection.expectTransport(direct, {
          httpRequests: { pathname: "/api/auth/websocket-ticket/rpc", count: 1 },
        }),

        // Blocked stays idle across 1 hour with zero retries.
        Story.advance("1 hour"),
        Connection.expectTransport(direct, { socketCount: 1 }),

        // 200 probe confirms valid auth so handshake failure stays transient in backoff.
        Auth.setHostFault(direct, { wsTicket: null }),
        Story.Client.retryNow(direct),
        Story.Client.awaitPhase(direct, "backoff"),
        Connection.expectState(direct, {
          phase: "backoff",
          failure: { tag: "ConnectionTransientError" },
        }),

        // Recover handshake and trigger network-changed to reconnect within 2s.
        Connection.setEndpoint(direct, { failSocketOpen: false }),
        Story.Network.wakeup("network-changed"),
        Story.advance("2 seconds"),
        Story.Client.awaitConnected(direct, { minGeneration: 1 }),
      );
    },
  );

  it.effect(
    "probes on foreground wakeups, reconnects on failed probe, and seamlessly swaps on slow mobile resume",
    () => {
      const box = Story.Host.define("env-wakeups", {
        label: "Workstation",
        httpBaseUrl: "http://192.168.1.20:3773",
      });

      return Story.make({ name: "foreground-wakeups-and-mobile-resume-swap", hosts: [box] })(
        Story.Client.registerBearer(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        // application-active probes live session without reconnecting; long wake increments confirmedResumes.
        Story.Network.wakeup("application-active"),
        Story.settle(),
        Story.Client.expectConnected(box, { generation: 1 }),

        Story.Network.wakeup("application-active-long"),
        Story.settle(),
        Connection.expectState(box, {
          phase: "connected",
          generation: 1,
          minConfirmedResumes: 1,
        }),

        // Failed probe triggers immediate reconnect to generation 2.
        Story.Host.setProbeBehavior(box, { mode: "fail", message: "probe died" }),
        Story.Network.wakeup("application-active"),
        Story.settle(),
        Story.Host.setProbeBehavior(box, { mode: "ok" }),
        Story.advance("1 second"),
        Story.Client.awaitConnected(box, { minGeneration: 2 }),

        // Mobile resume races slow live probe against speculative replacement and swaps seamlessly.
        Connection.remember(box),
        Connection.watchPhases(box),
        Story.Host.setProbeBehavior(box, { mode: "ok", delay: "5 seconds" }),
        Story.Network.wakeup("application-active-probe"),
        Story.advance("200 millis"),
        Story.Client.awaitConnected(box, { minGeneration: 3 }),
        Connection.expectWatchedPhases(box, { all: "connected", previousSocketClosed: true }),
      );
    },
  );

  it.effect(
    "switches from silent LAN HTTP origin to answering tailnet route on checkHttpOrigin",
    () => {
      const box = Story.Host.define("env-http-switch", {
        label: "Workstation",
        httpBaseUrl: "http://192.168.1.20:3773",
        aliasOrigins: ["http://100.101.102.20:3773"],
      });

      return Story.make({ name: "silent-http-origin-route-switch", hosts: [box] })(
        Story.Client.registerBearer(box, {
          httpBaseUrl: "http://192.168.1.20:3773",
          connectionId: "bearer:lan",
        }),
        Story.Client.registerBearer(box, {
          httpBaseUrl: "http://100.101.102.20:3773",
          connectionId: "bearer:tailnet",
        }),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        Connection.setEndpoint(box, { origin: "http://192.168.1.20:3773", httpSilent: true }),
        Story.Client.expectConnected(box),
        Connection.checkHttpOrigin(box),
        Story.settle(),
        Story.advance("2600 millis"),
        Story.advance("2600 millis"),
        Story.advance("500 millis"),
        Story.Client.awaitConnected(box, { minGeneration: 2 }),
        Connection.expectState(box, { prepared: { httpBaseUrl: "http://100.101.102.20:3773" } }),
      );
    },
  );

  it.effect.each([false, true])(
    "keeps the relay until the preferred LAN accepts authentication, then learns tailnet routes (upgrade headers = %s)",
    (directWebSocketHeaders) => {
      const box = Story.Host.define("env-routes", {
        label: "Multi-route Box",
        httpBaseUrl: "http://192.168.1.50:3773",
        aliasOrigins: ["https://tunnel-routes.example.test", "http://100.101.102.50:3773"],
      });

      return Story.make({
        name: "multi-route-racing-refusal-and-learning",
        connection: { directWebSocketHeaders },
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://tunnel-routes.example.test" }),

        // Slow LAN (>500ms head-start) yields to Relay.
        Connection.setEndpoint(box, {
          origin: "http://192.168.1.50:3773",
          httpDelay: "2500 millis",
        }),
        Story.Client.registerBearer(box, {
          httpBaseUrl: "http://192.168.1.50:3773",
          connectionId: "bearer:lan-routes",
        }),
        Story.Client.registerRelay(box),
        Story.advance("600 millis"),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        Connection.expectState(box, { prepared: { targetTag: "RelayConnectionTarget" } }),

        // Fast LAN refusing auth keeps Relay active and records refusedRouteIds.
        directWebSocketHeaders &&
          Auth.seedDirectDpop(box, {
            connectionId: "bearer:lan-routes",
            accessToken: "revoked-lan-token",
            expiresInMs: 3_600_000,
          }),
        Connection.setEndpoint(box, { origin: "http://192.168.1.50:3773", httpDelay: null }),
        Auth.setHostFault(box, {
          wsTicket: {
            status: 401,
            credentialFailureReason: "session_revoked",
            traceId: "trace-lan-refused",
          },
        }),
        Story.Network.wakeup("network-changed"),
        Story.advance("1 second"),
        Connection.expectState(box, {
          phase: "connected",
          generation: 1,
          hasRefusedRoutes: true,
          prepared: { targetTag: "RelayConnectionTarget" },
        }),

        // Restored LAN auth switches back to preferred LAN and clears refusedRouteIds.
        Auth.setHostFault(box, { wsTicket: null }),
        Story.Network.wakeup("network-changed"),
        Story.advance("1 second"),
        Story.Client.awaitConnected(box, { minGeneration: 2 }),
        Connection.expectState(box, {
          hasRefusedRoutes: false,
          prepared: { targetTag: "BearerConnectionTarget" },
        }),

        // Learned tailnet endpoint from discoveryUpdated is saved without churning active session.
        Connection.pushDiscovery(box, {
          directEndpoints: [{ httpBaseUrl: "http://100.101.102.50:3773", kind: "tailnet" }],
        }),
        Story.settle(12),
        Connection.expectStorage(box, {
          learnedProfile: {
            httpBaseUrlPrefix: "http://100.101.102.50:3773",
            network: "tailscale",
          },
        }),
        Story.Client.expectConnected(box, { generation: 2 }),
      );
    },
  );

  it.effect(
    "blocks publish-only relay alone but backs off transiently alongside silent LAN",
    () => {
      const publishOnly = Story.Host.define("env-publish-only", {
        label: "Publish Only Box",
        httpBaseUrl: "http://192.168.1.51:3773",
        aliasOrigins: ["https://tunnel-publish-only.example.test"],
      });

      return Story.make({
        name: "publish-only-relay-vs-silent-lan",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [publishOnly],
      })(
        Story.Relay.linkHost(publishOnly, {
          httpBaseUrl: "https://tunnel-publish-only.example.test",
        }),
        Auth.setRelay(publishOnly, { connectFault: { kind: "tunnel_not_enabled" } }),
        Story.Client.registerRelay(publishOnly),
        Story.Client.awaitPhase(publishOnly, "blocked"),
        Connection.expectState(publishOnly, {
          failure: { tag: "ConnectionBlockedError", failureCause: "tunnel_not_enabled" },
        }),

        Connection.setEndpoint(publishOnly, {
          origin: "http://192.168.1.51:3773",
          httpSilent: true,
        }),
        Story.Client.registerBearer(publishOnly, {
          httpBaseUrl: "http://192.168.1.51:3773",
          connectionId: "bearer:publish-only-lan",
        }),
        Story.advance("1 second"),
        Story.advance("5 seconds"),
        Story.Client.awaitPhase(publishOnly, "backoff"),
        Connection.expectState(publishOnly, {
          failure: { tag: "ConnectionTransientError" },
        }),
      );
    },
  );

  it.effect(
    "honors routeOrder: saved across restarts instead of racing to relay after 500ms",
    () => {
      const box = Story.Host.define("env-route-order", {
        label: "Route Order Box",
        httpBaseUrl: "http://192.168.1.50:3773",
        aliasOrigins: ["https://tunnel-routes.example.test"],
      });

      return Story.make({
        name: "saved-route-order-across-restart",
        connection: { routeOrder: "saved" },
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://tunnel-routes.example.test" }),
        Story.Client.registerBearer(box, {
          httpBaseUrl: "http://192.168.1.50:3773",
          connectionId: "bearer:lan-routes",
        }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        Connection.setEndpoint(box, {
          origin: "http://192.168.1.50:3773",
          httpDelay: "600 millis",
        }),
        Story.Client.restart(),
        Story.advance("700 millis"),
        Story.advance("700 millis"),
        Story.advance("700 millis"),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        Connection.expectState(box, { prepared: { targetTag: "BearerConnectionTarget" } }),
      );
    },
  );

  it.effect(
    "tracks unsupported protocol recovery, in-place pinning/rename, and credential re-pair rotation",
    () => {
      const box = Story.Host.define("env-reg-1", {
        label: "Alpha",
        httpBaseUrl: "https://alpha.example.test",
        acceptedBearerTokens: ["token-v1", "token-v2"],
      });
      const outdated = Story.Host.define("env-reg-2", {
        label: "Outdated Box",
        httpBaseUrl: "https://outdated.example.test",
        orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1,
      });

      return Story.make({
        name: "registry-compatibility-pinning-and-repair",
        hosts: [box, outdated],
        seedStorage: (storage) => {
          storage.pinnedEnvs.add(box.environmentId);
        },
      })(
        // Outdated host is marked unsupported without persisting disabled or stalling Alpha.
        Story.Client.registerBearer(outdated, { bearerToken: "token-outdated" }),
        Story.Client.registerBearer(box, { bearerToken: "token-v1" }),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        Story.Client.awaitPhase(outdated, "available"),
        Connection.expectEntry(outdated, { unsupported: true }),
        Connection.expectStorage(outdated, { disabled: false }),
        Connection.expectEntry(box, { pinned: true }),

        // Upgrading protocol version and re-enabling clears unsupportedReason and connects.
        Connection.upgradeProtocol(outdated),
        Story.Client.setEnabled(outdated, true),
        Story.Client.awaitConnected(outdated, { minGeneration: 1 }),

        // In-place pinning and server rename keep active supervisor generation intact.
        Connection.setPinned(box, false),
        Connection.setPinned(box, true),
        Story.Host.configure(box, 'rename host to "Alpha Renamed"', (host) => {
          const renamed = {
            ...host.serverConfig,
            environment: { ...host.descriptor, label: "Alpha Renamed" },
          };
          host.serverConfig = renamed;
          host.pushServerConfig({ version: 1, type: "snapshot", config: renamed });
        }),
        Story.settle(2),
        Story.Client.expectConnected(box, { generation: 1 }),
        Connection.expectEntry(box, { label: "Alpha Renamed" }),

        // Credential re-pair replaces the supervisor so the rotated token takes effect.
        Story.Client.registerBearer(box, { bearerToken: "token-v2", label: "Alpha Renamed" }),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        Connection.expectTransport(box, { minSocketCount: 2 }),
        Connection.expectStorage(box, {
          bearerCredential: {
            connectionId: `bearer:${box.environmentId}:https://alpha.example.test`,
            token: "token-v2",
          },
        }),
      );
    },
  );

  it.effect(
    "shadows persisted entry on platform primary takeover, rejects platform removal, and clears owned data on removal",
    () => {
      const box = Story.Host.define("env-reg-primary", {
        label: "Alpha",
        httpBaseUrl: "https://alpha.example.test",
      });
      const removable = Story.Host.define("env-reg-remove", {
        label: "Removable Box",
        httpBaseUrl: "https://removable.example.test",
      });

      return Story.make({
        name: "platform-primary-takeover-and-removal-cleanup",
        hosts: [box, removable],
        seedStorage: (storage) => {
          storage.pinnedEnvs.add(box.environmentId);
        },
      })(
        Story.Client.registerBearer(box),
        Story.Client.registerBearer(removable),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        Story.Client.awaitConnected(removable, { minGeneration: 1 }),

        // Platform primary takeover shadows persisted entry, preserves pin, revokes PR consent, and rejects removal.
        Connection.setPrRoutingPermission(box, "read-write"),
        Connection.expectEntry(box, { prRoutingPermission: "read-write" }),
        Connection.injectStorageFault({
          hook: "registrationRemove",
          times: 1,
          message: "transient disk lock",
        }),
        Story.Client.setPlatformPrimary(box),
        Story.settle(2),
        Story.Client.awaitConnected(box),
        Connection.expectEntry(box, {
          targetTag: "PrimaryConnectionTarget",
          pinned: true,
          prRoutingPermission: "off",
        }),
        Connection.expectRemoveRejected(box, "PlatformEnvironmentRemovalError"),

        // Explicit removal of non-platform entry clears targets, cache, and owned data.
        Connection.seedServerConfigCache(removable),
        Story.Client.remove(removable),
        Connection.expectStorage(removable, {
          hasTargets: false,
          hasServerConfigCache: false,
          ownedDataCleared: true,
        }),
      );
    },
  );

  it.effect(
    "surfaces answered direct auth refusal over silent alternate route and removes environment only on last route",
    () => {
      const dualDirect = Story.Host.define("env-dual-direct", {
        label: "Dual Direct",
        httpBaseUrl: "http://192.168.1.51:3773",
        aliasOrigins: ["http://192.168.1.52:3773"],
      });
      const dualRoute1 = `bearer:${dualDirect.environmentId}:1`;
      const dualRoute2 = `bearer:${dualDirect.environmentId}:2`;

      return Story.make({ name: "direct-refusal-priority-and-route-removal", hosts: [dualDirect] })(
        Auth.setHostFault(dualDirect, {
          wsTicket: { status: 401, credentialFailureReason: "session_revoked" },
        }),
        Connection.setEndpoint(dualDirect, {
          origin: "http://192.168.1.52:3773",
          httpSilent: true,
        }),
        Story.Client.registerBearer(dualDirect, {
          connectionId: dualRoute1,
          httpBaseUrl: "http://192.168.1.51:3773",
          bearerToken: "revoked",
        }),
        Story.Client.registerBearer(dualDirect, {
          connectionId: dualRoute2,
          httpBaseUrl: "http://192.168.1.52:3773",
          bearerToken: "revoked",
        }),
        Connection.stepUntil(dualDirect, { step: "1 second", maxSteps: 6, phase: "blocked" }),
        Story.Client.awaitPhase(dualDirect, "blocked"),
        Connection.expectState(dualDirect, {
          failure: { tag: "ConnectionBlockedError", reason: "authentication" },
        }),

        Connection.seedServerConfigCache(dualDirect),
        Connection.removeRoute(dualDirect, dualRoute2),
        Connection.expectEntry(dualDirect, { present: true }),
        Connection.expectStorage(dualDirect, { hasServerConfigCache: true }),
        Connection.removeRoute(dualDirect, dualRoute1),
        Connection.expectEntry(dualDirect, { present: false }),
        Connection.expectStorage(dualDirect, { hasServerConfigCache: false }),
      );
    },
  );

  it.effect(
    "recovers upgraded relay compatibility via discovery, wakes backed-off relays on fresh online status, and leaves manual bearer unadopted",
    () => {
      const relayWatch = Story.Host.define("env-relay-watch", {
        label: "Watched Relay",
        httpBaseUrl: "https://watched-relay.example.test",
        dpopEnabled: true,
        orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1,
      });
      const relayWake = Story.Host.define("env-relay-wake", {
        label: "Wake Relay",
        httpBaseUrl: "https://wake-relay.example.test",
        dpopEnabled: true,
      });
      const manualNoAdopt = Story.Host.define("env-manual-no-adopt", {
        label: "Manual Saved",
        httpBaseUrl: "https://manual-saved.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "discovery-watchers-compatibility-and-wake",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relayWatch, relayWake, manualNoAdopt],
      })(
        Story.Client.registerBearer(manualNoAdopt, { bearerToken: "manual-only" }),
        Story.Client.awaitConnected(manualNoAdopt, { minGeneration: 1 }),
        Story.Relay.linkHost(manualNoAdopt, {
          status: "online",
          checkedAt: "2026-06-06T00:00:00Z",
        }),
        Story.Relay.linkHost(relayWatch, { status: "online", checkedAt: "2026-06-06T00:00:00Z" }),
        Story.Relay.linkHost(relayWake, { status: "offline", checkedAt: "2026-06-06T00:00:00Z" }),
        Connection.setEndpoint(relayWake, { failSocketOpen: true }),
        Story.Client.registerRelay(relayWatch),
        Story.Client.registerRelay(relayWake),
        Story.advance("10 seconds"),
        Story.Relay.refreshDiscovery(),

        Connection.expectEntry(manualNoAdopt, {
          targetTag: "BearerConnectionTarget",
          alternateRouteCount: 0,
        }),
        Connection.expectEntry(relayWatch, { unsupported: true }),

        Connection.upgradeProtocol(relayWatch, {
          serverVersion: "0.0.1-upgraded",
          syncRelayCheckedAt: "2026-06-06T00:05:00Z",
        }),
        Story.Relay.refreshDiscovery(),
        Story.Client.awaitConnected(relayWatch, { minGeneration: 1 }),

        // Disabled plus unsupported stays disabled when compatibility clears.
        Story.Client.setEnabled(relayWatch, false),
        Connection.setCompatibility(relayWatch, {
          reason: "unsupported",
          detail: "Update server",
          serverUpdateRequired: true,
        }),
        Connection.setCompatibility(relayWatch, null),
        Connection.expectEntry(relayWatch, { enabled: false }),

        // Backed-off relay stays backed off on stale offline refresh, then wakes on fresh online check.
        Story.Client.awaitPhase(relayWake, "backoff"),
        Story.Relay.refreshDiscovery(),
        Story.settle(1),
        Story.Client.expectPhase(relayWake, "backoff"),
        Connection.setEndpoint(relayWake, { failSocketOpen: false }),
        Story.Relay.setStatus(relayWake, { status: "online", checkedAt: "2026-06-06T00:10:00Z" }),
        Story.Relay.refreshDiscovery(),
        Story.Client.awaitConnected(relayWake, { minGeneration: 1 }),
      );
    },
  );

  it.effect(
    "keeps followStream alive across in-place updates and route replacement while preserving PR consent on reorder",
    () => {
      const followBox = Story.Host.define("env-follow", {
        label: "Follow Box",
        httpBaseUrl: "https://follow-1.example.test",
        aliasOrigins: ["https://follow-2.example.test"],
      });
      const followRoute1 = `bearer:${followBox.environmentId}:first`;
      const followRoute2 = `bearer:${followBox.environmentId}:second`;

      return Story.make({ name: "followstream-and-route-reorder-pr-consent", hosts: [followBox] })(
        Story.Client.registerBearer(followBox, {
          connectionId: followRoute1,
          bearerToken: "tok-1",
        }),
        Story.Client.awaitConnected(followBox, { minGeneration: 1 }),
        Connection.startFollowStream(followBox, {
          expectInitialUrl: "https://follow-1.example.test",
        }),
        Connection.setPinned(followBox, true),
        Story.Client.expectConnected(followBox, { generation: 1 }),

        Connection.setPrRoutingPermission(followBox, "read"),
        Connection.expectEntry(followBox, { prRoutingPermission: "read" }),
        Story.Client.registerBearer(followBox, {
          connectionId: followRoute2,
          httpBaseUrl: "https://follow-2.example.test",
          bearerToken: "tok-2",
        }),
        Connection.expectEntry(followBox, { prRoutingPermission: "off" }),

        Connection.setPrRoutingPermission(followBox, "read"),
        Connection.reverseRoutes(followBox),
        Connection.expectEntry(followBox, { prRoutingPermission: "read" }),

        Connection.removeRoute(followBox, followRoute1),
        Story.Client.awaitConnected(followBox),
        Connection.expectFollowStreamObserved(followBox, "https://follow-2.example.test"),
      );
    },
  );

  it.effect(
    "rotates platform-managed bearer tokens live without dropping WS and rolls back failed storage writes",
    () => {
      const platformBearer = Story.Host.define("env-plat-bearer", {
        label: "Platform Bearer",
        httpBaseUrl: "https://plat-bearer.example.test",
        aliasOrigins: ["https://plat-bearer-2.example.test"],
        acceptedBearerTokens: ["plat-tok-1"],
      });

      return Story.make({
        name: "platform-bearer-live-rotation-and-rollback",
        hosts: [platformBearer],
      })(
        Connection.setPlatformBearer(platformBearer, { token: "wrong-tok" }),
        Story.Client.awaitPhase(platformBearer, "blocked"),
        Connection.setPlatformBearer(platformBearer, { token: "plat-tok-1" }),
        Story.Client.awaitConnected(platformBearer, { minGeneration: 1 }),

        Connection.remember(platformBearer),
        Story.Host.configure(platformBearer, "accept rotated bearer tokens", (h) =>
          h.setAcceptedBearerTokens(["plat-tok-1", "plat-tok-2"]),
        ),
        Connection.setPlatformBearer(platformBearer, { token: "plat-tok-2" }),
        Connection.expectState(platformBearer, {
          phase: "connected",
          generation: 1,
          prepared: { bearerToken: "plat-tok-2" },
        }),
        Connection.expectTransport(platformBearer, { socketCountUnchanged: true }),

        Connection.injectStorageFault({ hook: "credentialPut", message: "keychain locked" }),
        Connection.setPlatformBearer(platformBearer, { token: "plat-tok-3" }),
        Connection.expectStorage(platformBearer, {
          bearerCredential: {
            connectionId: `platform:${platformBearer.environmentId}`,
            token: "plat-tok-2",
          },
        }),
        Connection.injectStorageFault({ hook: "credentialPut", clear: true }),

        Connection.setPrRoutingPermission(platformBearer, "read"),
        Connection.injectStorageFault({
          hook: "prPermissionWrite",
          message: "pr store write failed",
        }),
        Connection.setPlatformBearer(platformBearer, {
          token: "plat-tok-2",
          httpBaseUrl: "https://plat-bearer-2.example.test",
        }),
        Connection.expectEntry(platformBearer, {
          profileHttpBaseUrl: "https://plat-bearer.example.test",
          prRoutingPermission: "read",
        }),
        Connection.injectStorageFault({ hook: "prPermissionWrite", clear: true }),
      );
    },
  );

  it.effect(
    "keeps gen 1 when live probe beats mobile replacement, skips direct on credentials-changed, rescues timed-out probe, and detects silent-socket stalls",
    () => {
      const mobileBox = Story.Host.define("env-mobile-deep", {
        label: "Mobile Deep",
        httpBaseUrl: "http://192.168.1.60:3773",
      });

      return Story.make({ name: "supervisor-liveness-probe-and-stall", hosts: [mobileBox] })(
        Story.Client.registerBearer(mobileBox, { bearerToken: "mob-tok" }),
        Story.Client.awaitConnected(mobileBox, { minGeneration: 1 }),

        // Mobile resume where live probe answers before speculative replacement stays gen 1 and increments confirmedResumes.
        Story.Host.setProbeBehavior(mobileBox, { mode: "ok", delay: "300 millis" }),
        Connection.setEndpoint(mobileBox, { httpDelay: "800 millis" }),
        Story.Network.wakeup("application-active-long"),
        Story.settle(2),
        Story.advance("400 millis"),
        Connection.expectState(mobileBox, {
          phase: "connected",
          generation: 1,
          minConfirmedResumes: 1,
        }),
        Story.Host.setProbeBehavior(mobileBox, { mode: "ok" }),
        Connection.setEndpoint(mobileBox, { httpDelay: null }),

        // credentials-changed skips healthy direct; timed-out foreground probe is rescued by follow-up probe at 15s.
        Connection.remember(mobileBox),
        Story.Network.wakeup("credentials-changed"),
        Story.advance("100 millis"),
        Connection.expectTransport(mobileBox, { socketCountUnchanged: true }),
        Story.Client.expectConnected(mobileBox, { generation: 1 }),

        Story.Host.setProbeBehavior(mobileBox, { mode: "silent" }),
        Story.Network.wakeup("application-active"),
        Story.settle(1),
        Story.advance("14 seconds"),
        Story.Host.setProbeBehavior(mobileBox, { mode: "ok" }),
        Story.advance("2 seconds"),
        Story.Client.expectConnected(mobileBox, { generation: 1 }),

        // Foreground silent-socket stall detection replaces socket under 15s on an unanswered RPC without restoring pongs/probes.
        Connection.setEndpoint(mobileBox, { suppressPong: true }),
        Story.Host.setProbeBehavior(mobileBox, { mode: "silent" }),
        Connection.sendPendingRpc(mobileBox),
        Story.advance("4 seconds"),
        Story.Client.awaitConnected(mobileBox, { minGeneration: 2 }),
        Story.Client.expectConnected(mobileBox, { generation: 2 }),
      );
    },
  );

  it.effect(
    "reconnects relay on credentials-changed, upgrades to learned LAN, switches back on dead LAN, and manages learned routes from discovery",
    () => {
      const relayLanBox = Story.Host.define("env-relay-lan-deep", {
        label: "Relay LAN Deep",
        httpBaseUrl: "https://relay-lan-deep.example.test",
        aliasOrigins: ["http://192.168.1.61:3773"],
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-lan-upgrade-fallback-and-learned-routes",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relayLanBox],
      })(
        Story.Relay.linkHost(relayLanBox, { httpBaseUrl: "https://relay-lan-deep.example.test" }),
        Story.Client.registerRelay(relayLanBox),
        Story.Client.awaitConnected(relayLanBox, { minGeneration: 1 }),

        Story.Network.wakeup("credentials-changed"),
        Story.settle(1),
        Story.advance("2 seconds"),
        Story.Client.awaitConnected(relayLanBox, { minGeneration: 2 }),

        Connection.pushDiscovery(relayLanBox, {
          directEndpoints: [{ httpBaseUrl: "http://192.168.1.61:3773", kind: "lan" }],
        }),
        Connection.stepUntil(relayLanBox, {
          step: "100 millis",
          maxSteps: 10,
          preparedUrlIncludes: "http://192.168.1.61:3773",
        }),
        Connection.expectState(relayLanBox, {
          prepared: { httpBaseUrlContains: "http://192.168.1.61:3773" },
        }),

        // Omitted directEndpoints preserves learned route.
        Connection.pushDiscovery(relayLanBox, { availableEditors: ["zed"] }),
        Story.settle(2),
        Connection.expectEntry(relayLanBox, { hasLearnedBearerRoute: true }),

        // Silent LAN switches back to Relay.
        Connection.setEndpoint(relayLanBox, {
          origin: "http://192.168.1.61:3773",
          httpSilent: true,
          socketSilent: true,
        }),
        Story.Network.wakeup("network-changed"),
        Connection.stepUntil(relayLanBox, {
          step: "1 second",
          maxSteps: 6,
          preparedUrl: "https://relay-lan-deep.example.test",
          connected: true,
        }),
        Connection.expectState(relayLanBox, {
          phase: "connected",
          prepared: { httpBaseUrl: "https://relay-lan-deep.example.test" },
        }),

        // Explicit empty directEndpoints clears learned route.
        Connection.pushDiscovery(relayLanBox, { directEndpoints: [] }),
        Story.settle(2),
        Connection.expectEntry(relayLanBox, { hasLearnedBearerRoute: false }),
      );
    },
  );

  it.effect(
    "ignores in-flight wakeups during hung setup, times out at 15s, and cancels cleanly on offline",
    () => {
      const setupTimeoutBox = Story.Host.define("env-setup-timeout", {
        label: "Setup Timeout",
        httpBaseUrl: "https://setup-timeout.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "hung-setup-timeout-and-offline-cancel",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [setupTimeoutBox],
      })(
        Story.Relay.linkHost(setupTimeoutBox),
        Connection.setOAuthTokenBehavior(setupTimeoutBox, "hang"),
        Story.Client.registerRelay(setupTimeoutBox),
        Story.Client.awaitPhase(setupTimeoutBox, "connecting"),
        Story.settle(12),
        Connection.expectTransport(setupTimeoutBox, {
          httpRequests: { pathname: "/oauth/token", count: 1 },
        }),
        Connection.remember(setupTimeoutBox),

        Story.Network.wakeup("application-active"),
        Story.advance("5 seconds"),
        Connection.expectTransport(setupTimeoutBox, {
          httpRequests: { pathname: "/oauth/token", count: 1 },
        }),
        Connection.expectState(setupTimeoutBox, { phase: "connecting", failure: null }),

        Story.advance("10 seconds"),
        Connection.expectState(setupTimeoutBox, { failure: { reason: "timeout" } }),
        Story.advance("1 second"),
        Connection.expectTransport(setupTimeoutBox, {
          httpRequests: { pathname: "/oauth/token", increased: true },
        }),

        Story.Network.setStatus("offline"),
        Story.Client.awaitPhase(setupTimeoutBox, "offline"),
        Connection.setOAuthTokenBehavior(setupTimeoutBox, "ok"),
        Story.Network.setStatus("online"),
      );
    },
  );

  it.effect("polls approval-pending at a fixed 4s cadence without advancing backoff", () => {
    const approvalBox = Story.Host.define("env-approval-poll", {
      label: "Approval Box",
      httpBaseUrl: "https://approval-poll.example.test",
      dpopEnabled: true,
    });

    return Story.make({
      name: "approval-pending-4s-cadence",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [approvalBox],
    })(
      Story.Relay.linkHost(approvalBox),
      Connection.setOAuthTokenBehavior(approvalBox, {
        kind: "approval-pending",
        traceId: "trace-approval-pending",
      }),
      Story.Client.registerRelay(approvalBox),
      Connection.stepUntil(approvalBox, {
        step: "200 millis",
        maxSteps: 6,
        phase: ["backoff", "blocked"],
      }),
      Connection.expectState(approvalBox, {
        phase: "backoff",
        failure: { reason: "approval-pending" },
      }),
      Connection.remember(approvalBox),
      Story.advance("4 seconds"),
      Story.Client.awaitPhase(approvalBox, "backoff"),
      Story.advance("4 seconds"),
      Story.Client.awaitPhase(approvalBox, "backoff"),
      Story.advance("4 seconds"),
      Story.Client.awaitPhase(approvalBox, "backoff"),
      Connection.expectTransport(approvalBox, {
        httpRequests: { pathname: "/oauth/token", minIncrease: 3 },
      }),
      Connection.expectState(approvalBox, { minAttempt: 4 }),
    );
  });

  it.effect(
    "sends direct DPoP upgrade headers without a ticket and falls back to tickets when rejected",
    () => {
      const firstTunnel = "https://retired.example.test";
      const dpopHost = Story.Host.define("env-dpop-headers", {
        label: "DPoP Header Box",
        httpBaseUrl: "https://dpop-headers.example.test",
        aliasOrigins: [firstTunnel],
        dpopEnabled: true,
      });

      return Story.make({
        name: "direct-header-dpop-and-ticket-fallback",
        initialCloudAccount: { accountId: "account-1" },
        connection: { directWebSocketHeaders: true },
        hosts: [dpopHost],
      })(
        Story.Relay.linkHost(dpopHost, { httpBaseUrl: firstTunnel }),
        Connection.setEndpoint(dpopHost, { origin: firstTunnel, failSocketOpen: true }),
        Auth.setHostFault(dpopHost, { wsTicket: { status: 503, once: true } }),
        Story.Client.registerRelay(dpopHost),
        Story.Client.awaitPhase(dpopHost, "backoff"),
        Auth.rememberCounts(dpopHost),
        Connection.setEndpoint(dpopHost, { origin: firstTunnel, failSocketOpen: false }),
        Story.Client.retryNow(dpopHost),
        Story.Client.awaitConnected(dpopHost, { minGeneration: 1 }),
        Auth.expectCounts(dpopHost, {
          relayConnectsDelta: 0,
          tokenExchangesDelta: 0,
          wsTicketFetchesDelta: 0,
        }),
        Story.do("verify DPoP upgrade headers with no secret in URL", (state) => {
          const socket = state.host(dpopHost).sockets.at(-1)!;
          expect(socket.headers?.authorization).toMatch(/^DPoP /);
          expect(socket.headers?.dpop).toBeTruthy();
          expect(socket.url).not.toContain("wsTicket=");
        }),
        Story.do("retire the cached tunnel", (state) => {
          state.host(dpopHost).endpointBehavior(firstTunnel).httpNetworkError = true;
        }),
        Auth.setRelay(dpopHost, {
          endpoint: {
            httpBaseUrl: "https://dpop-headers.example.test",
            wsBaseUrl: "wss://dpop-headers.example.test",
          },
        }),
        Auth.rememberCounts(dpopHost),
        Auth.authorize(dpopHost, {
          mode: "dpop",
          expectHttpBaseUrl: "https://dpop-headers.example.test",
        }),
        Auth.expectCounts(dpopHost, { relayConnectsDelta: 1, wsTicketFetchesDelta: 0 }),
        Story.do("expire the token and reject both header upgrades", (state) => {
          const host = state.host(dpopHost);
          host.endpointBehavior(host.httpBaseUrl).failSocketOpen = true;
          let firstTicket = true;
          host.setHttpHandler("/api/auth/websocket-ticket/rpc", () => {
            if (firstTicket) {
              firstTicket = false;
              return Effect.succeed(
                Response.json(
                  {
                    _tag: "EnvironmentAuthInvalidError",
                    code: "auth_invalid",
                    reason: "invalid_credential",
                    credentialFailureReason: "session_expired",
                    traceId: "expired",
                  },
                  { status: 401 },
                ),
              );
            }
            host.endpointBehavior(host.httpBaseUrl).failSocketOpen = false;
            host.setHttpHandler("/api/auth/websocket-ticket/rpc", undefined);
            return Effect.succeed(
              Response.json({
                ticket: "fallback-ws-ticket",
                expiresAt: "2027-01-01T00:00:00.000Z",
              }),
            );
          });
        }),
        Auth.rememberCounts(dpopHost),
        Story.Client.reconnect(dpopHost),
        Auth.expectCounts(dpopHost, {
          relayConnectsDelta: 1,
          wsTicketFetchesDelta: 2,
          socketsDelta: 3,
        }),
        Story.do("verify fallback socket used wsTicket without headers", (state) => {
          const fallbackSocket = state.host(dpopHost).sockets.at(-1)!;
          expect(fallbackSocket.url).toContain("wsTicket=fallback-ws-ticket");
          expect(fallbackSocket.headers).toBeUndefined();
        }),
      );
    },
  );

  it.effect("keeps a cached relay token when its ticket works and the descriptor is slow", () => {
    const slowHost = Story.Host.define("env-slow-descriptor", {
      label: "Slow Descriptor Box",
      httpBaseUrl: "https://slow-descriptor.example.test",
      dpopEnabled: true,
    });

    return Story.make({
      name: "cached-relay-token-slow-descriptor",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [slowHost],
    })(
      Story.Relay.linkHost(slowHost, { httpBaseUrl: "https://slow-descriptor.example.test" }),
      Story.Client.registerRelay(slowHost),
      Story.Client.awaitConnected(slowHost, { minGeneration: 1 }),
      Auth.rememberCounts(slowHost),
      Story.do("authorize with a descriptor that answers after 4 seconds", (state) =>
        Effect.gen(function* () {
          const host = state.host(slowHost);
          host.setHttpHandler("/.well-known/t3/environment", () =>
            Effect.sleep("4 seconds").pipe(Effect.as(Response.json(host.descriptor))),
          );
          const attempt = yield* state
            .auth()
            .authorizeDpop({ expectedEnvironmentId: slowHost.environmentId })
            .pipe(Effect.forkChild);
          for (let second = 0; second < 5; second += 1) {
            yield* Effect.yieldNow;
            yield* TestClock.adjust("1 second");
          }
          const prepared = yield* Fiber.join(attempt);
          host.setHttpHandler("/.well-known/t3/environment", undefined);
          expect(prepared.socketUrl).toContain("wsTicket=");
        }),
      ),
      Auth.expectCounts(slowHost, { relayConnectsDelta: 0, wsTicketFetchesDelta: 1 }),
    );
  });

  it.effect(
    "prepares the outdated-host updater with a ticket even when sockets send headers",
    () => {
      const direct = Story.Host.define("env-update-ticket", {
        label: "Update Box",
        httpBaseUrl: "https://update.example.test",
      });

      return Story.make({
        name: "update-preparation-uses-ticket",
        connection: { directWebSocketHeaders: true },
        hosts: [direct],
      })(
        Story.Client.registerBearer(direct),
        Story.Client.awaitConnected(direct, { minGeneration: 1 }),
        Story.do("prepare the updater's bare socket", (state) =>
          Effect.gen(function* () {
            const entry = (yield* SubscriptionRef.get(state.registry().entries)).get(
              direct.environmentId,
            );
            const { prepared } = yield* state.resolver().prepareForUpdate(entry!);
            expect(prepared.socketUrl).toContain("wsTicket=");
            expect(prepared.socketHeaders).toBeUndefined();
          }),
        ),
      );
    },
  );

  it.effect(
    "waits for a slow fallback ticket on a direct DPoP host that drops upgrade headers",
    () => {
      const direct = Story.Host.define("env-direct-dpop-slow-ticket", {
        label: "Slow Ticket Box",
        httpBaseUrl: "https://slow-ticket.example.test",
        dpopEnabled: true,
      });
      const ticketPath = "/api/auth/websocket-ticket/rpc";
      const ticketRequested = Deferred.makeUnsafe<void>();

      return Story.make({
        name: "direct-dpop-slow-ticket-fallback",
        connection: { directWebSocketHeaders: true },
        hosts: [direct],
      })(
        Story.do("reject header upgrades and answer the ticket after 4 seconds", (state) => {
          const host = state.host(direct);
          host.endpointBehavior(host.httpBaseUrl).failSocketOpen = true;
          host.setHttpHandler(ticketPath, () =>
            Deferred.succeed(ticketRequested, undefined).pipe(
              Effect.andThen(Effect.sleep("4 seconds")),
              Effect.map(() => {
                host.endpointBehavior(host.httpBaseUrl).failSocketOpen = false;
                host.setHttpHandler(ticketPath, undefined);
                return Response.json({
                  ticket: "slow-ws-ticket",
                  expiresAt: "2027-01-01T00:00:00.000Z",
                });
              }),
            ),
          );
        }),
        Story.Client.pair(direct),
        Story.do("wait for the fallback request", () => Deferred.await(ticketRequested)),
        Story.advance("4 seconds"),
        Story.do("verify the client waited for the ticket", (state) => {
          const ticket = state
            .host(direct)
            .httpRequests.find((request) => request.pathname === ticketPath);
          expect(ticket?.aborted).toBe(false);
        }),
        Story.Client.awaitConnected(direct, { minGeneration: 1 }),
        Story.do("verify the fallback socket used the ticket", (state) => {
          const [upgrade, fallback] = state.host(direct).sockets;
          expect(upgrade?.headers?.dpop).toBeTruthy();
          expect(fallback?.url).toContain("wsTicket=slow-ws-ticket");
          expect(fallback?.headers).toBeUndefined();
        }),
        Story.Client.reconnect(direct),
        Story.do("verify the reconnect went straight to a ticket", (state) => {
          const sockets = state.host(direct).sockets;
          expect(sockets.filter((socket) => socket.headers !== undefined)).toHaveLength(1);
          expect(sockets.at(-1)!.url).toContain("wsTicket=");
        }),
      );
    },
  );
});
