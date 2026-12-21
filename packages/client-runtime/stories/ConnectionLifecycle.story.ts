import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";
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
        Story.settle(),
        Story.advance("400 millis"),
        Story.Client.awaitConnected(box, { minGeneration: 3 }),
        Story.advance("1 second"),
        Story.Host.configure(box, "brief wake keeps the probe running", (host) => {
          expect(host.sockets.slice(-2).map((socket) => socket.readyState)).toEqual([1, 1]);
        }),
        Story.advance("1 second"),
        Connection.expectWatchedPhases(box, { all: "connected", previousSocketClosed: true }),
      );
    },
  );

  it.effect("discards closed or stranded replacements while probing the original socket", () => {
    const box = Story.Host.define("lost-replacement", {
      label: "Laptop",
      httpBaseUrl: "https://laptop.example.test",
    });
    return Story.make({ name: "replacement-closes", hosts: [box] })(
      Story.Client.registerBearer(box),
      Story.Client.awaitConnected(box),
      Connection.setEndpoint(box, { socketOpenDelay: "300 millis" }),
      Story.Host.setProbeBehavior(box, { mode: "ok", delay: "400 millis" }),
      Story.Network.wakeup("application-active-long"),
      Story.settle(),
      Story.advance("200 millis"),
      Story.Host.configure(box, "drop the replacement", (host) => host.sockets[1]!.failHandshake()),
      Story.advance("1 second"),
      Story.Client.expectConnected(box, { generation: 1 }),
      Story.Host.configure(box, "only the original is open", (host) => {
        expect(host.sockets.map((s) => s.readyState)).toEqual([1, 3]);
      }),

      // A network change can strand a replacement before its handshake finishes.
      Story.Host.setProbeBehavior(box, { mode: "silent" }),
      Connection.setEndpoint(box, { socketOpenSilent: true, socketOpenDelay: null }),
      Story.Network.wakeup("application-active-long"),
      Story.settle(),
      Story.advance("100 millis"),
      Connection.expectTransport(box, { socketCount: 3 }),
      Connection.setEndpoint(box, { socketOpenSilent: false }),
      Story.Network.wakeup("network-changed"),
      Story.advance("1 second"),
      Story.advance("1 second"),
      Story.Client.expectConnected(box, { generation: 2 }),
      Story.Host.configure(box, "only the new path is open", (host) => {
        expect(host.sockets.map((s) => s.readyState)).toEqual([3, 3, 3, 1]);
      }),

      // Cellular answers, then Wi-Fi returns before the probe gives up.
      Story.Network.wakeup("network-changed"),
      Story.settle(),
      Story.advance("450 millis"),
      Story.Client.expectConnected(box, { generation: 3 }),
      Connection.expectTransport(box, { socketCount: 5 }),
      Story.Network.wakeup("network-changed"),
      Story.advance("3 seconds"),
      Story.Client.expectConnected(box, { generation: 4 }),
      Story.Host.configure(box, "discard the ready cellular socket", (host) => {
        expect(host.sockets.slice(3).map((socket) => socket.readyState)).toEqual([3, 3, 1]);
      }),
    );
  });

  it.effect(
    "races a stalled route check even when the saved direct socket supports headers",
    () => {
      const box = Story.Host.define("stalled-route", {
        label: "Laptop",
        httpBaseUrl: "https://laptop.lan",
        dpopEnabled: true,
        aliasOrigins: ["https://laptop-tunnel.example.test"],
      });
      return Story.make({
        name: "stalled-route",
        hosts: [box],
        initialCloudAccount: { accountId: "account-1" },
        connection: { dpopWebSocketHeaders: true },
      })(
        Story.Client.pair(box),
        Story.Relay.linkHost(box, { httpBaseUrl: "https://laptop-tunnel.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box),
        Connection.expectState(box, { prepared: { targetTag: "BearerConnectionTarget" } }),
        Story.Host.setProbeBehavior(box, { mode: "silent" }),
        Connection.setEndpoint(box, { httpSilent: true }),
        Story.Network.wakeup("application-active-long"),
        Story.settle(),
        Story.advance("100 millis"),
        Connection.setEndpoint(box, { httpSilent: false }),
        Story.advance("350 millis"),
        Connection.expectTransport(box, { socketCount: 2 }),
        Story.advance("500 millis"),
        Connection.expectState(box, {
          generation: 2,
          prepared: { targetTag: "BearerConnectionTarget" },
        }),
      );
    },
  );

  it.effect("drains pre-suspension frames before deciding whether the old socket is alive", () => {
    const box = Story.Host.define("env-resume-buffer", {
      label: "Laptop",
      httpBaseUrl: "https://laptop.example.test",
      dpopEnabled: true,
    });
    return Story.make({
      name: "resume-with-buffered-frames",
      hosts: [box],
      connection: { dpopWebSocketHeaders: true },
    })(
      Story.Client.pair(box),
      Story.Client.awaitConnected(box),
      Connection.setEndpoint(box, { socketOpenDelay: "1 second", httpDelay: "1200 millis" }),
      Story.Host.setProbeBehavior(box, { mode: "silent" }),
      Story.Network.wakeup("application-active-long"),
      Story.settle(),
      Story.advance("200 millis"),
      Connection.pushDiscovery(box, { availableEditors: ["zed"] }),
      Story.advance("700 millis"),
      Story.Client.expectConnected(box, { generation: 1 }),
      Story.advance("200 millis"),
      Story.Client.expectConnected(box, { generation: 2 }),
      Connection.expectTransport(box, { socketCount: 2 }),
    );
  });

  describe("a checked LAN becomes ready while a tunnel read is pending", () => {
    const tunnel = "https://mobile.example.test";
    const lan = "http://192.168.1.50:3773";
    const box = Story.Host.define("move-pr", {
      label: "Workstation",
      httpBaseUrl: tunnel,
      aliasOrigins: [lan],
      dpopEnabled: true,
    });
    const input = { ...Story.PullRequests.ACTION_REFERENCE, host: "github.com" };
    const run = Story.make({
      name: "move-mounted-queries",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [box],
    });
    const moving = [
      Story.PullRequests.setupHost(box, { refreshStream: "silent", gateDetailOnRead: 2 }),
      Story.Relay.linkHost(box, { httpBaseUrl: tunnel }),
      Story.Client.registerRelay(box),
      Story.Client.awaitConnected(box),
      Story.PullRequests.openClient(),
      Story.PullRequests.mount(box, [{ kind: "detail", as: "settled", input }]),
      Story.PullRequests.expectAtom("settled", { number: 1 }),
      Story.PullRequests.mount(
        box,
        [{ kind: "detail", as: "pending", input: { ...input, number: 2 } }],
        { load: "none" },
      ),
      Story.PullRequests.awaitHostGate(box, "detail"),
      Connection.pushDiscovery(box, { directEndpoints: [{ httpBaseUrl: lan, kind: "lan" }] }),
      Story.settle(),
      Story.advance("1 second"),
      Story.settle(),
      Connection.expectState(box, { phase: "connected", prepared: { httpBaseUrl: tunnel } }),
      Connection.expectTransport(box, { socketCount: 2 }),
    ];
    const onLan = [
      Connection.stepUntil(box, {
        step: "250 millis",
        maxSteps: 32,
        connected: true,
        preparedUrlIncludes: lan,
      }),
      Connection.expectState(box, { phase: "connected", prepared: { httpBaseUrlContains: lan } }),
      Story.settle(),
      Story.PullRequests.expectAtom("pending", { number: 2 }),
    ];

    it.effect(
      "probes again if the network changes after the tunnel answered during a LAN dial",
      () =>
        run(
          Story.PullRequests.setupHost(box, { refreshStream: "silent" }),
          Story.Relay.linkHost(box, { httpBaseUrl: tunnel }),
          Story.Client.registerRelay(box),
          Story.Client.awaitConnected(box),
          Story.PullRequests.openClient(),
          Story.PullRequests.mount(box, [{ kind: "detail", as: "settled", input }]),
          Connection.setEndpoint(box, { origin: lan, httpSilent: true }),
          Connection.pushDiscovery(box, { directEndpoints: [{ httpBaseUrl: lan, kind: "lan" }] }),
          Story.settle(),
          Story.advance("3 seconds"),
          Connection.setEndpoint(box, { origin: lan, httpSilent: false, socketOpenSilent: true }),
          Story.Host.setProbeBehavior(box, { mode: "ok", delay: "100 millis" }),
          Story.Network.wakeup("application-active-probe"),
          Story.settle(),
          Story.advance("400 millis"),
          Connection.expectTransport(box, { socketCount: 2 }),
          Story.Client.expectConnected(box, { generation: 1 }),
          Connection.setEndpoint(box, { origin: lan, httpSilent: true }),
          Story.Host.setProbeBehavior(box, { mode: "silent" }),
          Story.Network.wakeup("network-changed"),
          Story.settle(),
          Story.advance("1 second"),
          Story.Client.expectConnected(box, { generation: 2 }),
          Story.PullRequests.expectHostStats(box, { detail: 1 }),
          Story.advance("2 seconds"),
          Story.PullRequests.expectHostStats(box, { detail: 2 }),
          Story.Host.configure(box, "only the replacement is open", (host) => {
            expect(host.sockets.map((socket) => socket.readyState)).toEqual([3, 3, 1]);
          }),
        ),
    );

    it.effect("retries only the unanswered read on a live move", () =>
      run(
        ...moving,
        ...onLan,
        Story.PullRequests.expectHostStats(box, { detailByNumber: { 1: 1, 2: 2 } }),
        Story.PullRequests.releaseHostGate(box, "detail"),
      ),
    );

    it.effect("refreshes a settled read if the tunnel went silent before a LAN move", () =>
      run(
        ...moving,
        Story.Host.setProbeBehavior(box, { mode: "silent" }),
        ...onLan,
        Story.Host.setProbeBehavior(box, { mode: "ok" }),
        Story.advance("3 seconds"),
        Story.PullRequests.expectHostStats(box, { detailByNumber: { 1: 2, 2: 2 } }),
        Story.PullRequests.releaseHostGate(box, "detail"),
      ),
    );

    it.effect("closes both sockets on sign-out", () =>
      run(
        ...moving,
        Story.Relay.signOut(),
        Story.settle(),
        Connection.expectTransport(box, { allSocketsClosed: true }),
        Story.PullRequests.releaseHostGate(box, "detail"),
      ),
    );

    it.effect("refreshes unconfirmed tunnel reads when sign-out leaves LAN connected", () =>
      run(
        ...moving,
        Story.Host.setProbeBehavior(box, { mode: "silent" }),
        ...onLan,
        Story.PullRequests.expectHostStats(box, { detailByNumber: { 1: 1, 2: 2 } }),
        Auth.setCloudState("signed-out"),
        Story.Network.wakeup("credentials-changed"),
        Story.settle(),
        Connection.expectState(box, { phase: "connected", prepared: { httpBaseUrlContains: lan } }),
        Story.PullRequests.expectHostStats(box, { detailByNumber: { 1: 2, 2: 2 } }),
        Story.PullRequests.releaseHostGate(box, "detail"),
      ),
    );

    it.effect("cancels a tunnel opening with the previous account while on LAN", () =>
      run(
        ...moving,
        ...onLan,
        Story.PullRequests.releaseHostGate(box, "detail"),
        Connection.setEndpoint(box, { origin: lan, httpSilent: true, socketSilent: true }),
        Connection.setEndpoint(box, { origin: tunnel, socketOpenDelay: "1500 millis" }),
        Story.Network.wakeup("network-changed"),
        Story.settle(),
        Story.advance("800 millis"),
        Story.Host.configure(box, "the tunnel is opening", (host) => {
          expect(host.sockets.at(-1)?.url).toContain(new URL(tunnel).host);
          expect(host.sockets.at(-1)?.readyState).toBe(0);
        }),
        Auth.setCloudState("signed-out"),
        Story.Network.wakeup("credentials-changed"),
        Story.settle(),
        Story.advance("2 seconds"),
        Story.Host.configure(box, "sign-out cancels the pending tunnel", (host) => {
          expect(host.sockets.at(-1)?.readyState).toBe(3);
        }),
      ),
    );

    it.effect("refreshes both reads if the tunnel drops before the move", () =>
      run(
        ...moving,
        Story.Host.configure(box, "drop the tunnel", (host) => host.sockets[0]!.serverClose()),
        ...onLan,
        Story.PullRequests.expectHostStats(box, { detailByNumber: { 1: 2, 2: 2 } }),
        Story.PullRequests.releaseHostGate(box, "detail"),
      ),
    );
  });

  it.effect("keeps the live tunnel when a checked LAN fails its socket upgrade", () => {
    const tunnel = "https://mobile.example.test";
    const lan = "http://192.168.1.50:3773";
    const box = Story.Host.define("failed-move", {
      label: "Workstation",
      httpBaseUrl: tunnel,
      aliasOrigins: [lan],
      dpopEnabled: true,
    });
    return Story.make({
      name: "failed-live-move",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [box],
    })(
      Story.Relay.linkHost(box, { httpBaseUrl: tunnel }),
      Story.Client.registerRelay(box),
      Story.Client.awaitConnected(box),
      Story.settle(),
      Connection.setEndpoint(box, { origin: lan, httpSilent: true }),
      Connection.pushDiscovery(box, { directEndpoints: [{ httpBaseUrl: lan, kind: "lan" }] }),
      Story.settle(),
      Story.advance("3 seconds"),
      Connection.setEndpoint(box, { origin: lan, httpSilent: false, failSocketOpen: true }),
      Story.Host.setProbeBehavior(box, { mode: "ok", delay: "100 millis" }),
      Story.Network.wakeup("application-active-probe"),
      Story.settle(),
      Story.advance("1 second"),
      Connection.expectTransport(box, { socketCount: 2 }),
      Connection.setEndpoint(box, { origin: lan, failSocketOpen: false }),
      Story.advance("60 seconds"),
      Connection.expectState(box, {
        phase: "connected",
        generation: 1,
        prepared: { httpBaseUrl: tunnel },
      }),
      Connection.expectTransport(box, { socketCount: 2 }),
    );
  });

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

  it.effect("resumes a silent tunnel directly on the first learned LAN address", () => {
    const lan = "http://192.168.1.50:3773";
    const secondLan = "http://192.168.1.51:3773";
    const tailnet = "http://100.64.0.9:3773";
    const tunnel = "https://away.example.test";
    const box = Story.Host.define("return-home", {
      label: "Home",
      httpBaseUrl: lan,
      aliasOrigins: [tunnel, secondLan, tailnet],
    });
    return Story.make({
      name: "return-home",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [box],
    })(
      Story.Relay.linkHost(box, { httpBaseUrl: tunnel }),
      Connection.setEndpoint(box, { httpSilent: true }),
      Connection.setEndpoint(box, { origin: secondLan, httpSilent: true }),
      Connection.setEndpoint(box, { origin: tailnet, httpSilent: true }),
      Story.Client.registerRelay(box),
      Story.Client.awaitConnected(box),
      Connection.pushDiscovery(box, {
        directEndpoints: [
          { httpBaseUrl: lan, kind: "lan" },
          { httpBaseUrl: secondLan, kind: "lan" },
          { httpBaseUrl: tailnet, kind: "tailnet" },
        ],
      }),
      Story.advance("3 seconds"),
      Connection.expectState(box, { prepared: { targetTag: "RelayConnectionTarget" } }),
      Story.Host.setProbeBehavior(box, { mode: "silent" }),
      Connection.setEndpoint(box, { origin: tunnel, httpSilent: true }),
      Story.Network.wakeup("application-active-long"),
      Story.settle(),
      Story.advance("250 millis"),
      // Both lower-ranked addresses answer before the preferred LAN address.
      Connection.setEndpoint(box, { origin: tailnet, httpSilent: false, httpDelay: "15 millis" }),
      Connection.setEndpoint(box, { origin: secondLan, httpSilent: false, httpDelay: "30 millis" }),
      Connection.setEndpoint(box, { httpSilent: false, httpDelay: "100 millis" }),
      Connection.setEndpoint(box, { origin: tunnel, httpSilent: false }),
      Story.Network.wakeup("network-changed"),
      Connection.stepUntil(box, {
        step: "100 millis",
        maxSteps: 16,
        connected: true,
        preparedUrlIncludes: lan,
      }),
      Connection.expectState(box, {
        phase: "connected",
        generation: 2,
        prepared: { httpBaseUrlContains: lan },
      }),
      // Losing the preferred LAN socket must not switch us to the faster second LAN.
      Story.Network.wakeup("application-active-long"),
      Story.settle(),
      Story.advance("100 millis"),
      Story.advance("100 millis"),
      Story.advance("1 second"),
      Connection.expectState(box, {
        phase: "connected",
        generation: 3,
        prepared: { httpBaseUrlContains: lan },
      }),
    );
  });

  it.effect(
    "tries the last working route on restart even in saved order and returns to LAN",
    () => {
      const box = Story.Host.define("env-route-order", {
        label: "Route Order Box",
        dpopEnabled: true,
        httpBaseUrl: "http://192.168.1.50:3773",
        aliasOrigins: ["https://tunnel-routes.example.test"],
      });

      return Story.make({
        name: "saved-route-order-across-restart",
        connection: { routeOrder: "saved", dpopWebSocketHeaders: true },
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
        Connection.setEndpoint(box, { httpDelay: null, httpSilent: true, socketSilent: true }),
        Story.Network.wakeup("network-changed"),
        Connection.stepUntil(box, {
          step: "500 millis",
          maxSteps: 20,
          connected: true,
          preparedUrlIncludes: "https://tunnel-routes.example.test",
        }),
        Connection.expectState(box, {
          phase: "connected",
          prepared: { targetTag: "RelayConnectionTarget" },
        }),
        Story.Client.restart(),
        Connection.stepUntil(box, {
          step: "50 millis",
          maxSteps: 8,
          connected: true,
          preparedUrlIncludes: "https://tunnel-routes.example.test",
        }),
        Story.advance("12 seconds"),
        Story.Host.setProbeBehavior(box, { mode: "silent" }),
        Story.Network.wakeup("application-active-long"),
        Story.advance("100 millis"),
        Connection.expectTransport(box, { socketCount: 5 }),
        Story.advance("400 millis"),
        Story.advance("200 millis"),
        Story.Client.awaitConnected(box, { minGeneration: 2 }),
        Connection.expectState(box, {
          phase: "connected",
          generation: 2,
          prepared: { targetTag: "RelayConnectionTarget" },
        }),
        Connection.setEndpoint(box, {
          httpSilent: false,
          socketSilent: false,
          httpDelay: "350 millis",
        }),
        Connection.setEndpoint(box, {
          origin: "https://tunnel-routes.example.test",
          socketOpenDelay: "220 millis",
        }),
        Story.Network.wakeup("application-active-long"),
        Story.advance("10 millis"),
        Story.Network.wakeup("network-changed"),
        Story.advance("30 millis"),
        Story.Host.configure(box, "lose cellular before LAN answers", (host) => {
          host.sockets[4]!.serverClose();
        }),
        Connection.stepUntil(box, {
          step: "500 millis",
          maxSteps: 20,
          connected: true,
          preparedUrlIncludes: "http://192.168.1.50:3773",
        }),
        Connection.expectState(box, {
          phase: "connected",
          generation: 3,
          prepared: { targetTag: "BearerConnectionTarget" },
        }),
        // A slow direct address still has priority over the tunnel in saved order.
        Story.advance("31 seconds"),
        Story.Host.dropSockets(box, { code: 1012 }),
        Story.Client.awaitPhase(box, "backoff"),
        Connection.setEndpoint(box, { httpDelay: "1200 millis" }),
        Story.Network.wakeup("network-changed"),
        Connection.stepUntil(box, { step: "250 millis", maxSteps: 24, connected: true }),
        Connection.expectState(box, {
          phase: "connected",
          generation: 4,
          prepared: { targetTag: "BearerConnectionTarget" },
        }),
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
      const lan = "http://192.168.1.61:3773";
      const relayLanBox = Story.Host.define("env-relay-lan-deep", {
        label: "Relay LAN Deep",
        httpBaseUrl: "https://relay-lan-deep.example.test",
        aliasOrigins: [lan],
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
          directEndpoints: [{ httpBaseUrl: lan, kind: "lan" }],
        }),
        Connection.stepUntil(relayLanBox, {
          step: "100 millis",
          maxSteps: 10,
          preparedUrlIncludes: lan,
        }),
        Connection.expectState(relayLanBox, {
          prepared: { httpBaseUrlContains: lan },
        }),

        // Omitted directEndpoints preserves learned route.
        Connection.pushDiscovery(relayLanBox, { availableEditors: ["zed"] }),
        Story.settle(2),
        Connection.expectEntry(relayLanBox, { hasLearnedBearerRoute: true }),

        // The socket and the pooled HTTP connection died together. Only the first check stalls.
        Story.advance("31 seconds"),
        Story.Host.dropSockets(relayLanBox, { code: 1012 }),
        Story.Client.awaitPhase(relayLanBox, "backoff"),
        Connection.setEndpoint(relayLanBox, { origin: lan, httpSilent: true }),
        Story.Network.wakeup("network-changed"),
        Story.settle(),
        Story.advance("25 millis"),
        Connection.setEndpoint(relayLanBox, {
          origin: lan,
          httpSilent: false,
          httpDelay: "250 millis",
        }),
        Connection.stepUntil(relayLanBox, { step: "100 millis", maxSteps: 20, connected: true }),
        Connection.expectState(relayLanBox, {
          phase: "connected",
          prepared: { httpBaseUrlContains: lan },
        }),

        // Silent LAN switches back to Relay.
        Connection.setEndpoint(relayLanBox, {
          origin: lan,
          httpDelay: null,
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
    "checks a silent host before dialing again across wakes while another host reconnects",
    () => {
      const offline = Story.Host.define("silent-phone", {
        label: "Offline",
        httpBaseUrl: "https://silent.example.test",
        dpopEnabled: true,
      });
      const live = Story.Host.define("live-phone", {
        label: "Online",
        httpBaseUrl: "https://live.example.test",
        dpopEnabled: true,
      });
      return Story.make({
        name: "silent-upgrade-retry",
        hosts: [offline, live],
        connection: { dpopWebSocketHeaders: true },
      })(
        Story.Client.pair(offline),
        Story.Client.pair(live),
        Story.Client.awaitConnected(offline),
        Story.Client.awaitConnected(live),
        Connection.setEndpoint(offline, {
          socketSilent: true,
          socketOpenSilent: true,
          httpSilent: true,
        }),
        Story.Host.setProbeBehavior(live, { mode: "silent" }),
        Story.Network.wakeup("network-changed"),
        Story.advance("3 seconds"),
        Story.Client.expectConnected(live, { generation: 2 }),
        Story.Network.wakeup("application-active-long"),
        Story.advance("13 seconds"),
        Story.Network.wakeup("application-active-long"),
        Story.advance("3 seconds"),
        Story.Client.expectConnected(live, { generation: 4 }),
        Connection.expectTransport(offline, { socketCount: 2 }),
        Story.Client.setEnabled(offline, false),
        Story.advance("2 seconds"),
        Connection.expectTransport(offline, { allSocketsClosed: true }),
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
});
