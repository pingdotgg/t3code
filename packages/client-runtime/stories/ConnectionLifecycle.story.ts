import {
  ORCHESTRATION_PROTOCOL_VERSION,
  PROMPT_SUGGESTION_SETTINGS_CAPABILITY,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as Persistence from "../src/platform/persistence.ts";
import { connectionRoutes } from "../src/connection/routes.ts";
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

  it.effect(
    "races LAN vs relay, tracks refused preferred routes, restores on auth recovery, and saves learned tailnet endpoints",
    () => {
      const box = Story.Host.define("env-routes", {
        label: "Multi-route Box",
        httpBaseUrl: "http://192.168.1.50:3773",
        aliasOrigins: ["https://tunnel-routes.example.test", "http://100.101.102.50:3773"],
      });

      return Story.make({
        name: "multi-route-racing-refusal-and-learning",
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
        Connection.expectIncompleteReorderRejected(followBox, [followRoute2]),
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
    "keeps the relay session until a better LAN has connected, and reconnects over the last route",
    () => {
      const lan = "http://192.168.1.62:3773";
      const relay = "https://relay-upgrade.example.test";
      const box = Story.Host.define("env-relay-upgrade", {
        label: "Relay Upgrade",
        httpBaseUrl: relay,
        aliasOrigins: [lan],
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-keeps-session-until-lan-connects",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: relay }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        // The LAN answers its check, but its socket never opens.
        Connection.setEndpoint(box, { origin: lan, failSocketOpen: true }),
        Connection.watchPhases(box),
        Connection.pushDiscovery(box, { directEndpoints: [{ httpBaseUrl: lan, kind: "lan" }] }),
        Connection.stepUntil(box, { step: "100 millis", maxSteps: 20, preparedUrl: lan }),
        Connection.expectEntry(box, { hasLearnedBearerRoute: true }),
        Connection.expectState(box, { generation: 1, prepared: { httpBaseUrl: relay } }),

        // Once it opens, the session moves without passing through a reconnect.
        Connection.setEndpoint(box, { origin: lan, failSocketOpen: false }),
        Connection.stepUntil(box, { step: "30 seconds", maxSteps: 20, preparedUrlIncludes: lan }),
        Connection.expectState(box, { generation: 2, prepared: { httpBaseUrlContains: lan } }),
        Connection.expectWatchedPhases(box, { all: "connected" }),

        // Away from home, only the first reconnect waits for the LAN to answer.
        Connection.setEndpoint(box, { origin: lan, httpSilent: true, socketSilent: true }),
        Story.Host.dropSockets(box),
        Story.Client.awaitPhase(box, "backoff"),
        Connection.stepUntil(box, {
          step: "100 millis",
          maxSteps: 20,
          preparedUrl: relay,
          connected: true,
        }),
        Connection.expectState(box, { generation: 3, prepared: { httpBaseUrl: relay } }),
        Story.advance("31 seconds"),
        Story.Host.dropSockets(box),
        Story.Client.awaitPhase(box, "backoff"),
        Connection.stepUntil(box, {
          step: "100 millis",
          maxSteps: 4,
          preparedUrl: relay,
          connected: true,
        }),
        Connection.expectState(box, { generation: 4, prepared: { httpBaseUrl: relay } }),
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
    "advertises promptSuggestionSettings capability and retires only the matching host on host-key-changed",
    () => {
      const box = Story.Host.define("env-host-key-wakeup", {
        label: "Host Key Box",
        httpBaseUrl: "http://127.0.0.1:4120",
      });

      return Story.make({ name: "host-key-changed-and-prompt-suggestion-cap", hosts: [box] })(
        Story.Client.setPlatformPrimary(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        Connection.expectSocketUrlContains(box, PROMPT_SUGGESTION_SETTINGS_CAPABILITY),
        Connection.remember(box),

        // Another environment's host-key-changed leaves this live session untouched.
        Story.Network.wakeup({
          type: "host-key-changed",
          environmentId: "another-environment",
        }),
        Story.settle(4),
        Story.Client.expectConnected(box, { generation: 1 }),
        Connection.expectTransport(box, { socketCountUnchanged: true }),

        // Matching host-key-changed retires the live session and reconnects cleanly.
        Story.Network.wakeup({
          type: "host-key-changed",
          environmentId: box.environmentId,
        }),
        Story.Client.awaitConnected(box, { minGeneration: 2 }),
        Connection.expectTransport(box, { minSocketCount: 2 }),
      );
    },
  );

  it.effect("only a user retry bypasses SSH backoff while a server restarts", () =>
    Effect.gen(function* () {
      const sshBox = Story.Host.define("env-ssh-restart-nudge", {
        label: "SSH Restart Box",
        httpBaseUrl: "http://127.0.0.1:4121",
      });
      const bypassCalls = yield* Queue.unbounded<boolean>();

      yield* Story.make({ name: "ssh-user-vs-restart-nudge-backoff", hosts: [sshBox] })(
        Connection.configureSshPrepareGate(sshBox, {
          recordBypassQueue: bypassCalls,
          failAlways: true,
        }),
        Connection.registerSsh(sshBox),
        Story.do("initial attempt does not bypass SSH unreachable backoff", () =>
          Effect.gen(function* () {
            expect(yield* Queue.take(bypassCalls)).toBe(false);
          }),
        ),
        Story.Client.awaitPhase(sshBox, "backoff"),

        Connection.nudgeUpdateRestart(sshBox),
        Story.do("automatic update restart nudge does not bypass SSH backoff", () =>
          Effect.gen(function* () {
            expect(yield* Queue.take(bypassCalls)).toBe(false);
          }),
        ),
        Story.Client.awaitPhase(sshBox, "backoff"),

        Story.Client.retryNow(sshBox),
        Story.do("explicit user retry bypasses SSH unreachable backoff", () =>
          Effect.gen(function* () {
            expect(yield* Queue.take(bypassCalls)).toBe(true);
          }),
        ),
      );
    }),
  );

  it.effect.each(["connect", "preparation-timeout", "synchronization-timeout"] as const)(
    "waits for SSH runtime preparation before starting the handshake budget: %s",
    (outcome) => {
      const sshBox = Story.Host.define(`env-ssh-budget-${outcome}`, {
        label: "SSH Budget Box",
        httpBaseUrl: "http://127.0.0.1:4122",
      });
      const preparing = Deferred.makeUnsafe<void>();
      const installed = Deferred.makeUnsafe<void>();

      return Story.make({ name: `ssh-prep-budget-${outcome}`, hosts: [sshBox] })(
        Connection.configureSshPrepareGate(sshBox, {
          started: preparing,
          release: installed,
          holdConfig: outcome === "synchronization-timeout",
        }),
        Connection.registerSsh(sshBox),
        Story.do("await SSH preparation started", () => Deferred.await(preparing)),
        Story.advance("7 minutes"),
        Connection.expectState(sshBox, { phase: "connecting", failure: null }),
        outcome === "preparation-timeout" && Story.advance("83 minutes"),
        outcome !== "preparation-timeout" &&
          Story.do("complete SSH preparation", () =>
            Deferred.succeed(installed, undefined).pipe(Effect.asVoid),
          ),
        outcome === "synchronization-timeout" &&
          Story.Client.awaitPhase(sshBox, "connecting", (s) => s.stage === "synchronizing"),
        outcome === "synchronization-timeout" && Story.advance("90 seconds"),
        outcome === "connect"
          ? Story.Client.awaitConnected(sshBox, { minGeneration: 1 })
          : Story.Client.awaitPhase(sshBox, "backoff"),
        outcome !== "connect" && Connection.expectState(sshBox, { failure: { reason: "timeout" } }),
      );
    },
  );

  it.effect("gives a retried SSH preparation its own budget", () => {
    const sshBox = Story.Host.define("env-ssh-retry-budget", {
      label: "SSH Retry Budget",
      httpBaseUrl: "http://127.0.0.1:4123",
    });
    const preparing = Deferred.makeUnsafe<void>();
    const installed = Deferred.makeUnsafe<void>();

    return Story.make({ name: "ssh-retried-prep-budget", hosts: [sshBox] })(
      Connection.configureSshPrepareGate(sshBox, {
        failFirst: true,
        started: preparing,
        release: installed,
      }),
      Connection.registerSsh(sshBox),
      Story.Client.awaitPhase(sshBox, "backoff"),
      Story.advance("2 seconds"),
      Story.do("await second SSH preparation attempt", () => Deferred.await(preparing)),
      Story.advance("65 minutes"),
      Connection.expectState(sshBox, { phase: "connecting", minAttempt: 2 }),
      Story.do("finish second SSH preparation", () =>
        Deferred.succeed(installed, undefined).pipe(Effect.asVoid),
      ),
      Story.Client.awaitConnected(sshBox, { minGeneration: 1 }),
    );
  });

  it.effect.each([false, true])("budgets the active route with an SSH fallback: %s", (fallback) => {
    const box = Story.Host.define(`env-lan-ssh-budget-${String(fallback)}`, {
      label: "LAN + SSH Box",
      httpBaseUrl: "http://127.0.0.1:4124",
      aliasOrigins: ["http://192.168.1.91:3773"],
    });
    const preparing = Deferred.makeUnsafe<void>();
    const installed = Deferred.makeUnsafe<void>();

    return Story.make({ name: `lan-ssh-fallback-budget-${String(fallback)}`, hosts: [box] })(
      Connection.configureSshPrepareGate(box, {
        started: preparing,
        release: installed,
        holdConfig: !fallback,
      }),
      fallback &&
        Connection.setEndpoint(box, {
          origin: "http://192.168.1.91:3773",
          failSocketOpen: true,
        }),
      Story.Client.registerBearer(box, {
        httpBaseUrl: "http://192.168.1.91:3773",
        connectionId: "bearer:lan-primary",
      }),
      Connection.registerSsh(box, { connectionId: "ssh:fallback" }),
      fallback
        ? Story.do("await SSH fallback preparation", () => Deferred.await(preparing))
        : Story.Client.awaitPhase(box, "connecting", (s) => s.stage === "synchronizing"),
      fallback ? Story.advance("7 minutes") : Story.advance("105 seconds"),
      fallback && Connection.expectState(box, { phase: "connecting" }),
      fallback &&
        Story.do("finish SSH fallback preparation", () =>
          Deferred.succeed(installed, undefined).pipe(Effect.asVoid),
        ),
      fallback
        ? Story.Client.awaitConnected(box, { minGeneration: 1 })
        : Story.Client.awaitPhase(box, "backoff"),
      !fallback && Connection.expectState(box, { failure: { reason: "timeout" } }),
    );
  });

  it.effect(
    "waits for cloud sign-in before attempting relay connection and connects once credentials arrive",
    () => {
      const remote = Story.Host.define("env-session-pending-gate", {
        label: "Pending Cloud Box",
        httpBaseUrl: "https://pending-cloud.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-waits-for-cloud-session-before-connecting",
        hosts: [remote],
      })(
        Story.Relay.linkHost(remote),
        Auth.setCloudState("pending"),
        Story.Client.registerRelay(remote),
        Story.settle(6),
        Story.advance("10 seconds"),

        Connection.expectState(remote, {
          phase: "connecting",
          failure: { reason: "session-pending" },
        }),
        Connection.expectTransport(remote, { relayConnectCalls: 0, socketCount: 0 }),

        Story.Relay.signIn("account-1"),
        Story.Network.wakeup("credentials-changed"),
        Story.Client.awaitConnected(remote, { minGeneration: 1 }),
      );
    },
  );

  it.effect(
    "recovers from session-pending via periodic recheck even if a credentials-changed wakeup was missed",
    () => {
      const remote = Story.Host.define("env-session-pending-missed-wakeup", {
        label: "Missed Wakeup Cloud Box",
        httpBaseUrl: "https://missed-wakeup-cloud.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-recovers-from-session-pending-without-wakeup",
        hosts: [remote],
      })(
        Story.Relay.linkHost(remote),
        Auth.setCloudState("pending"),
        Story.Client.registerRelay(remote),
        Story.settle(6),
        Connection.expectState(remote, {
          phase: "connecting",
          failure: { reason: "session-pending" },
        }),
        Story.Relay.signIn("account-1"),
        Story.advance("16 seconds"),
        Story.Client.awaitConnected(remote, { minGeneration: 1 }),
      );
    },
  );

  it.effect(
    "reuses silent LAN backoff across reconnects and brief app resumes until network changes or user retries",
    () => {
      const lanOrigin = "http://192.168.31.71:3773";
      const box = Story.Host.define("env-silent-lan-backoff", {
        label: "Silent LAN Box",
        httpBaseUrl: "https://silent-lan-relay.example.test",
        aliasOrigins: [lanOrigin],
        dpopEnabled: true,
      });
      const expectLanProbes = (count: number) =>
        Story.do(`expect ${count} LAN descriptor probe(s)`, (state) => {
          const lanProbes = state
            .host(box)
            .httpRequests.filter(
              (request) =>
                new URL(request.url).origin === lanOrigin &&
                new URL(request.url).pathname === "/.well-known/t3/environment",
            );
          expect(lanProbes).toHaveLength(count);
        });

      return Story.make({
        name: "silent-lan-backoff-shared-with-connect",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://silent-lan-relay.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        // Learn a LAN route that is unreachable from this network.
        Connection.setEndpoint(box, {
          origin: lanOrigin,
          httpSilent: true,
          socketSilent: true,
        }),
        Connection.pushDiscovery(box, {
          directEndpoints: [{ httpBaseUrl: lanOrigin, kind: "lan" }],
        }),
        // Let the initial better-route preflight probe time out (2.5s) and enter silent backoff.
        Story.advance("3 seconds"),
        Story.settle(6),
        expectLanProbes(1),

        // Brief app switch (application-active-probe) must preserve silent-route backoff,
        // and reconnecting over relay must not re-probe the known-silent LAN route.
        Story.Network.wakeup("application-active-probe"),
        Story.settle(4),
        Story.Host.dropSockets(box, { code: 1012 }),
        Story.advance("3 seconds"),
        Story.Client.awaitConnected(box, { minGeneration: 2 }),
        expectLanProbes(1),

        // Network change clears silent-route backoff and probes the LAN route again.
        Story.Network.wakeup("network-changed"),
        Story.advance("3 seconds"),
        Story.settle(6),
        expectLanProbes(2),
      );
    },
  );

  it.effect(
    "starts platform environments when persisted catalog fails to load, then hydrates saved environments and adopts new relay hosts on recovery",
    () => {
      const local = Story.Host.define("env-catalog-recovery-local", {
        label: "Local Desktop",
        httpBaseUrl: "http://127.0.0.1:3773",
      });
      const savedDirect = Story.Host.define("env-catalog-recovery-saved", {
        label: "Saved Direct Box",
        httpBaseUrl: "http://saved-direct.example.test",
        dpopEnabled: true,
      });
      const newCloud = Story.Host.define("env-catalog-recovery-cloud", {
        label: "New Cloud Box",
        httpBaseUrl: "https://new-cloud.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "persisted-catalog-failure-does-not-block-startup",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [local, savedDirect, newCloud],
      })(
        Story.Client.setPlatformPrimary(local, { bearerToken: "local-token" }),
        Story.Client.registerBearer(savedDirect, { bearerToken: "saved-token" }),
        Story.Client.awaitConnected(local, { minGeneration: 1 }),
        Story.Client.awaitConnected(savedDirect, { minGeneration: 1 }),
        Story.do("pin local environment", (state) =>
          state.registry().setPinned(local.environmentId, true),
        ),
        Story.Relay.linkHost(savedDirect),
        Story.Relay.linkHost(newCloud),

        // Simulate macOS Keychain prompt timeout during desktop restart.
        Story.do("lock persisted catalog storage", (state) => {
          state.storage.beforeTargetList = () =>
            Effect.fail(
              new Persistence.ConnectionPersistenceError({
                operation: "list-targets",
                message: "Desktop secure storage availability probe timed out.",
              }),
            );
        }),
        Story.Client.restart(),
        Story.settle(6),

        // Local platform environment still connects even while persisted catalog is unavailable.
        Story.Client.awaitConnected(local, { minGeneration: 1 }),
        Story.do("verify persisted and new cloud hosts wait for catalog hydration", (state) =>
          Effect.gen(function* () {
            const registry = state.registry();
            const entries = yield* SubscriptionRef.get(registry.entries);
            expect(entries.has(local.environmentId)).toBe(true);
            expect(entries.has(savedDirect.environmentId)).toBe(false);
            expect(entries.has(newCloud.environmentId)).toBe(false);
            expect(yield* SubscriptionRef.get(registry.persistedCatalogLoaded!)).toBe(false);
          }),
        ),

        // Keychain unlocks and notifies the renderer: saved environments hydrate without adding
        // a duplicate relay route, pinned state restores, and brand-new cloud hosts are adopted.
        Story.do("unlock persisted catalog storage", (state) => {
          state.storage.beforeTargetList = undefined;
        }),
        Story.Network.wakeup("secure-storage-available"),
        Story.settle(8),
        Story.Client.awaitConnected(savedDirect, { minGeneration: 1 }),
        Story.Client.awaitConnected(newCloud, { minGeneration: 1 }),
        Story.do("verify hydrated entries and preserved direct route", (state) =>
          Effect.gen(function* () {
            const registry = state.registry();
            const entries = yield* SubscriptionRef.get(registry.entries);
            expect(yield* SubscriptionRef.get(registry.persistedCatalogLoaded!)).toBe(true);
            expect(entries.get(local.environmentId)?.pinned).toBe(true);
            const savedEntry = entries.get(savedDirect.environmentId);
            expect(savedEntry).toBeDefined();
            expect(savedEntry?.target._tag).toBe("BearerConnectionTarget");
            expect(
              connectionRoutes(savedEntry!).every(
                (route) => route.target._tag !== "RelayConnectionTarget",
              ),
            ).toBe(true);
            expect(entries.get(newCloud.environmentId)?.target._tag).toBe("RelayConnectionTarget");
          }),
        ),
      );
    },
  );

  it.effect(
    "retries persisted catalog hydration on its backoff schedule even without an explicit wakeup",
    () => {
      const local = Story.Host.define("env-catalog-backoff-local", {
        label: "Local Desktop",
        httpBaseUrl: "http://127.0.0.1:3773",
      });
      const savedDirect = Story.Host.define("env-catalog-backoff-saved", {
        label: "Saved Box",
        httpBaseUrl: "http://saved-backoff.example.test",
      });

      return Story.make({
        name: "persisted-catalog-backoff-retry-without-wakeup",
        hosts: [local, savedDirect],
      })(
        Story.Client.setPlatformPrimary(local, { bearerToken: "local-token" }),
        Story.Client.registerBearer(savedDirect, { bearerToken: "saved-token" }),
        Story.Client.awaitConnected(local, { minGeneration: 1 }),
        Story.Client.awaitConnected(savedDirect, { minGeneration: 1 }),

        Story.do("lock persisted catalog storage", (state) => {
          state.storage.beforeTargetList = () =>
            Effect.fail(
              new Persistence.ConnectionPersistenceError({
                operation: "list-targets",
                message: "Desktop secure storage availability probe timed out.",
              }),
            );
        }),
        Story.Client.restart(),
        Story.settle(6),
        Story.Client.awaitConnected(local, { minGeneration: 1 }),

        Story.do("unlock persisted catalog storage without sending a wakeup", (state) => {
          state.storage.beforeTargetList = undefined;
        }),
        Story.advance("5 seconds"),
        Story.settle(6),
        Story.Client.awaitConnected(savedDirect, { minGeneration: 1 }),
      );
    },
  );
});
