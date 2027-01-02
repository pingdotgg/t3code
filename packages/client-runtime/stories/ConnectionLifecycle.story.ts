import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { RemoteDpopAccessToken } from "../src/authorization/tokenStore.ts";
import { setBackgroundUse } from "../src/connection/backgroundUse.ts";
import { HeaderAddressStore } from "../src/connection/headerAddressStore.ts";
import * as ClientCapabilities from "../src/platform/capabilities.ts";
import { FakeWebSocket } from "../testkit/FakeHost.ts";
import * as Story from "../testkit/story/Story.ts";

const { Auth, Connection, Onboarding, Shell } = Story;
type HostRef = ReturnType<typeof Story.Host.define>;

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
    "opens a paired DPoP socket without waiting for its ticket, and uses tickets once a header upgrade is refused",
    () => {
      const paired = Story.Host.define("env-dpop-headers", {
        label: "Paired Box",
        httpBaseUrl: "http://192.168.1.70:3773",
        dpopEnabled: true,
      });
      const bearer = Story.Host.define("env-bearer-tickets", {
        label: "Bearer Box",
        httpBaseUrl: "https://bearer.example.test",
      });
      const tickets = (count: number) => ({
        httpRequests: { pathname: "/api/auth/websocket-ticket/rpc", count },
      });

      return Story.make({
        name: "direct-dpop-header-upgrade-and-ticket-fallback",
        connection: { directWebSocketHeaders: "dpop" },
        hosts: [paired, bearer],
      })(
        // DPoP-only headers leave a Bearer pairing on tickets, which a proxy that drops
        // upgrade headers lets through.
        Connection.setEndpoint(bearer, { headerSockets: "refused" }),
        Story.Client.registerBearer(bearer),
        Story.Client.awaitConnected(bearer, { minGeneration: 1 }),
        Connection.expectTransport(bearer, { socketCount: 1, ...tickets(1) }),

        // The ticket is requested beside the socket with headers, which does not wait for it: the
        // clock stands still here, so the ticket never arrives.
        Auth.setHostFault(paired, { wsTicket: { status: "slow", delay: "4 seconds" } }),
        Story.Client.pair(paired),
        Story.Client.awaitConnected(paired, { minGeneration: 1 }),
        Connection.expectTransport(paired, { socketCount: 1, ...tickets(1) }),

        Connection.setEndpoint(paired, { headerSockets: "refused", httpDelay: "20 millis" }),
        Auth.setHostFault(paired, { wsTicket: { status: 503, once: true } }),
        Story.Host.dropSockets(paired, { code: 1012 }),
        Story.Client.awaitPhase(paired, "backoff"),
        Story.Client.retryNow(paired),
        Connection.stepUntil(paired, { step: "10 millis", maxSteps: 10, phase: "connecting" }),
        Connection.stepUntil(paired, { step: "10 millis", maxSteps: 10, phase: "backoff" }),
        Connection.expectTransport(paired, { socketCount: 2, ...tickets(2) }),
        Connection.setEndpoint(paired, { httpDelay: null }),

        // The address is remembered even though the ticket failed too, so the next connects do
        // not repeat the refused upgrade.
        Story.Client.retryNow(paired),
        Story.Client.awaitConnected(paired, { minGeneration: 2 }),
        Connection.expectTransport(paired, { socketCount: 3, ...tickets(3) }),

        // An hour later the reason may have passed, so headers are tried again.
        Connection.setEndpoint(paired, { headerSockets: "ok" }),
        Story.advance("1 hour"),
        Story.Host.dropSockets(paired, { code: 1012 }),
        Story.Client.awaitPhase(paired, "backoff"),
        Story.Client.retryNow(paired),
        Story.Client.awaitConnected(paired, { minGeneration: 3 }),
        Connection.expectTransport(paired, { socketCount: 4, ...tickets(4) }),
      );
    },
  );

  it.effect(
    "a launch skips the T3 Connect status check of a T3 Connect machine it connects to",
    () => {
      const [live, down, added, paired] = ["live", "down", "added", "paired"].map((name) =>
        Story.Host.define(`env-launch-${name}`, {
          label: name,
          httpBaseUrl: `https://launch-${name}.example.test`,
        }),
      ) as [HostRef, HostRef, HostRef, HostRef];
      return Story.make({
        name: "launch-status-checks",
        connection: { skipConnectedStatusChecks: true },
        initialCloudAccount: { accountId: "account-1" },
        hosts: [live, down, added, paired],
      })(
        ...[live, down].flatMap((box) => [
          Story.Relay.linkHost(box),
          Story.Client.registerRelay(box),
          Story.Client.awaitConnected(box, { minGeneration: 1 }),
        ]),
        Connection.setEndpoint(down, { failSocketOpen: true }),
        Story.Relay.linkHost(added),
        // Connected without T3 Connect, whose list still offers it with its name and status.
        Story.Relay.linkHost(paired),
        Story.Client.registerBearer(paired),
        Story.Client.awaitConnected(paired, { minGeneration: 1 }),
        Story.do("forget the checks before the restart", (state) => {
          state.relay.statusCalls.length = 0;
        }),
        Story.Client.restart(),
        Story.Client.awaitConnected(live, { minGeneration: 1 }),
        // The list waits this long for the platform's own machines.
        Story.advance("10 seconds"),
        Story.Client.awaitConnected(added, { minGeneration: 1 }),
        Story.advance("3 seconds"),
        Story.do("the live machine was not checked", (state) => {
          expect(state.relay.statusCalls.map(({ environmentId }) => environmentId).sort()).toEqual([
            added.environmentId,
            down.environmentId,
            paired.environmentId,
          ]);
        }),
      );
    },
  );

  // A launch can keep the app too busy to read the answer of a socket that opened long ago.
  for (const provenBefore of [true, false]) {
    it.effect(
      `a header socket that syncs seconds after it opened is kept, ${provenBefore ? "also" : "even"} where headers ${provenBefore ? "worked before" : "are new"}`,
      () => {
        const address = "http://192.168.1.74:3773/";
        const box = Story.Host.define(`env-busy-launch-${provenBefore}`, {
          label: "Busy Launch",
          httpBaseUrl: "http://192.168.1.74:3773",
          dpopEnabled: true,
        });
        const answer = Deferred.makeUnsafe<void>();
        const saved: Array<boolean> = [];
        const counts = {
          socketCount: 1,
          httpRequests: {
            pathname: "/api/auth/websocket-ticket/rpc",
            count: provenBefore ? 0 : 1,
          },
        };
        return Story.make({
          name: `header-socket-slow-sync-${provenBefore}`,
          connection: { directWebSocketHeaders: "dpop" },
          hosts: [box],
        })(
          Story.do("the host's first answer stays unread", (state) => {
            state.host(box).setDeferInitialConfig(answer);
          }),
          Story.Client.pair(box),
          Story.Client.awaitPhase(box, "connecting"),
          Story.advance("200 millis"),
          Story.settle(12),
          Story.do("the socket opened", (state) => {
            expect(state.host(box).sockets.map(({ readyState }) => readyState)).toEqual([
              WebSocket.OPEN,
            ]);
          }),
          Story.advance("2 seconds"),
          Story.settle(12),
          Connection.expectTransport(box, counts),
          Connection.expectState(box, { phase: "connecting" }),
          Story.do("the app gets to it", () => Deferred.succeed(answer, undefined)),
          Story.Client.awaitConnected(box, { minGeneration: 1 }),
          Story.advance("10 seconds"),
          Connection.expectTransport(box, counts),
          Story.do("the address still counts as one that takes headers", () => {
            expect(saved).toEqual(provenBefore ? [] : [true]);
          }),
        ).pipe(
          Effect.provideService(HeaderAddressStore, {
            load: Effect.succeed(provenBefore ? [address] : []),
            set: (_environmentId, _httpBaseUrl, opens) =>
              Effect.sync(() => {
                saved.push(opens);
              }),
          }),
        );
      },
    );
  }

  // What a host that cannot handle header sockets may cost a connect: nothing if it closes them, a
  // second if they never open, and five for one that opens and then stays silent.
  for (const [headerSockets, maxSteps] of [
    ["ignored", 20],
    ["closed", 10],
    ["silent", 60],
  ] as const) {
    it.effect(
      `a host with ${headerSockets} header sockets connects with a ticket soon after`,
      () => {
        const box = Story.Host.define(`env-${headerSockets}-headers`, {
          label: "No Headers",
          httpBaseUrl: "http://192.168.1.61:3773",
          dpopEnabled: true,
        });
        const fresh = Story.Host.define(`env-${headerSockets}-fresh`, {
          label: "Never Took Headers",
          httpBaseUrl: "http://192.168.1.65:3773",
          dpopEnabled: true,
        });
        const tickets = (count: number) => ({
          httpRequests: { pathname: "/api/auth/websocket-ticket/rpc", count },
        });
        return Story.make({
          name: `header-sockets-${headerSockets}`,
          connection: { directWebSocketHeaders: "dpop" },
          hosts: [box, fresh],
        })(
          // Headers have not worked here yet, so the ticket is asked for beside them.
          Connection.setEndpoint(fresh, { headerSockets }),
          Story.Client.pair(fresh),
          Story.advance("400 millis"),
          Connection.expectTransport(fresh, tickets(1)),
          Connection.stepUntil(fresh, { step: "100 millis", maxSteps, connected: true }),
          Connection.expectState(fresh, { phase: "connected" }),

          Story.Client.pair(box),
          Story.Client.awaitConnected(box, { minGeneration: 1 }),
          Connection.expectTransport(box, tickets(1)),
          Connection.setEndpoint(box, { headerSockets }),
          Story.Host.dropSockets(box, { code: 1012 }),
          Story.Client.awaitPhase(box, "backoff"),
          Story.advance("400 millis"),
          Story.settle(12),
          Connection.expectTransport(box, tickets(headerSockets === "closed" ? 2 : 1)),
          Connection.stepUntil(box, { step: "100 millis", maxSteps, connected: true }),
          Connection.expectState(box, { phase: "connected" }),
          Connection.expectTransport(box, tickets(2)),

          // Android stops the timers of a closed app, so nothing waits for one there.
          Story.advance("1 hour"),
          Story.do("the app is left", (state) => state.platform.appState.set("background")),
          Story.Host.dropSockets(box, { code: 1012 }),
          Story.Client.awaitPhase(box, "backoff"),
          Story.advance("400 millis"),
          Story.Client.awaitConnected(box, { minGeneration: 3 }),
        );
      },
    );
  }

  it.effect(
    "an address that took headers before gets no ticket request, also after a restart",
    () => {
      const box = Story.Host.define("env-took-headers", {
        label: "Took Headers",
        httpBaseUrl: "http://192.168.1.66:3773",
        dpopEnabled: true,
      });
      const tickets = { pathname: "/api/auth/websocket-ticket/rpc" };
      const saved = new Map<string, boolean>();
      return Story.make({
        name: "header-upgrade-without-ticket",
        connection: { directWebSocketHeaders: "dpop" },
        hosts: [box],
      })(
        Story.Client.pair(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        Connection.expectTransport(box, { socketCount: 1, httpRequests: { ...tickets, count: 0 } }),
        Story.Host.dropSockets(box, { code: 1012 }),
        Story.Client.awaitPhase(box, "backoff"),
        Story.Client.retryNow(box),
        Story.Client.awaitConnected(box, { minGeneration: 2 }),
        Connection.expectTransport(box, { socketCount: 2, httpRequests: { ...tickets, count: 0 } }),

        // A refusal asks for the ticket at once, and the next launch for one beside the headers.
        Connection.setEndpoint(box, { headerSockets: "refused" }),
        Story.Host.dropSockets(box, { code: 1012 }),
        Story.Client.awaitPhase(box, "backoff"),
        Story.Client.retryNow(box),
        Story.Client.awaitConnected(box, { minGeneration: 3 }),
        Connection.expectTransport(box, { socketCount: 4, httpRequests: { ...tickets, count: 1 } }),
        Story.do("the address is no longer saved as one that takes headers", () => {
          expect([...saved]).toEqual([["http://192.168.1.66:3773/", false]]);
        }),
      ).pipe(
        Effect.provideService(HeaderAddressStore, {
          load: Effect.succeed(["http://192.168.1.66:3773/"]),
          set: (_environmentId, httpBaseUrl, opens) =>
            Effect.sync(() => {
              saved.set(httpBaseUrl, opens);
            }),
        }),
      );
    },
  );

  it.effect("a slow host that ignores header sockets connects within the setup time", () => {
    const box = Story.Host.define("env-slow-setup", {
      label: "Slow Setup",
      httpBaseUrl: "http://100.64.1.62:3773",
      dpopEnabled: true,
    });
    return Story.make({
      name: "ignored-header-upgrade-slow-setup",
      connection: { directWebSocketHeaders: "dpop" },
      hosts: [box],
    })(
      Story.Client.pair(box),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      Connection.setEndpoint(box, { httpSilent: true }),
      Story.Host.dropSockets(box, { code: 1012 }),
      Story.advance("65 minutes"),
      Connection.setEndpoint(box, {
        httpSilent: false,
        httpDelay: "9 seconds",
        headerSockets: "ignored",
      }),
      Story.Network.setStatus("offline"),
      Story.Network.setStatus("online"),
      Story.Client.awaitPhase(box, "connecting"),

      // The descriptor and a new token take 14.4 of the 15 s for setup. The socket with headers is in
      // time, so the ticket and its socket may come later than that.
      Story.advance("5 seconds"),
      Connection.setEndpoint(box, { httpDelay: "5400 millis" }),
      Story.advance("4 seconds"),
      Connection.setEndpoint(box, { httpDelay: "500 millis" }),
      Story.advance("5400 millis"),
      Connection.stepUntil(box, { step: "100 millis", maxSteps: 24, connected: true }),
      Connection.expectState(box, { phase: "connected" }),
    );
  });

  // A token sent later than the address check can reach another machine.
  it.effect("a socket carries no token while the device id still loads from storage", () => {
    const box = Story.Host.define("env-ticket-only", {
      label: "Ticket Only",
      httpBaseUrl: "http://192.168.1.63:3773",
      dpopEnabled: true,
    });
    return Story.make({
      name: "header-upgrade-not-offered",
      connection: { directWebSocketHeaders: "dpop" },
      hosts: [box],
    })(
      Story.Client.pair(box),
      Connection.stepUntil(box, { step: "50 millis", maxSteps: 20, connected: true }),
      Connection.expectState(box, { phase: "connected" }),
      Story.do("the only socket used a ticket", (state) => {
        expect(state.host(box).sockets.map((socket) => socket.headers)).toEqual([undefined]);
      }),
    ).pipe(
      Effect.provideService(ClientCapabilities.AnalyticsDevice, {
        id: Effect.delay(Effect.succeedNone, "200 millis"),
      }),
    );
  });

  it.effect("a socket that is not open yet keeps its token when the network changes", () => {
    const box = Story.Host.define("env-moved-network", {
      label: "Moved Network",
      httpBaseUrl: "http://192.168.1.64:3773",
      dpopEnabled: true,
    });
    return Story.make({
      name: "header-upgrade-network-change",
      connection: { directWebSocketHeaders: "dpop" },
      hosts: [box],
    })(
      Story.Client.pair(box),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      Story.do("signing takes a while", (state) => {
        state.dpopSigner.socketProofDelay = "500 millis";
      }),
      Story.Host.dropSockets(box, { code: 1012 }),
      Story.Client.awaitPhase(box, "backoff"),
      Connection.stepUntil(box, { step: "50 millis", maxSteps: 20, phase: "connecting" }),
      Connection.expectTransport(box, {
        httpRequests: { pathname: "/api/auth/websocket-ticket/rpc", count: 1 },
      }),

      // The address may be another machine's now, and only the old one has shown who it is.
      Story.Network.wakeup("network-changed"),
      Connection.stepUntil(box, { step: "50 millis", maxSteps: 40, connected: true }),
      Connection.expectState(box, { phase: "connected" }),

      // The same while an expired token is renewed, which can take longer than the check.
      Connection.setEndpoint(box, { httpSilent: true }),
      Story.Host.dropSockets(box, { code: 1012 }),
      Story.advance("65 minutes"),
      Connection.setEndpoint(box, { httpSilent: false, httpDelay: "400 millis" }),
      Story.Network.setStatus("offline"),
      Story.Network.setStatus("online"),
      Story.Client.awaitPhase(box, "connecting"),
      Story.advance("600 millis"),
      Connection.expectTransport(box, { httpRequests: { pathname: "/oauth/token", count: 2 } }),
      Story.Network.wakeup("network-changed"),
      Connection.stepUntil(box, { step: "50 millis", maxSteps: 60, connected: true }),
      Connection.expectState(box, { phase: "connected" }),

      // A retry the user asked for goes on while the device is offline between two networks.
      Connection.setEndpoint(box, { httpDelay: null }),
      Story.advance("1 minute"),
      Story.Host.dropSockets(box, { code: 1012 }),
      Story.Client.awaitPhase(box, "backoff"),
      Story.Client.retryNow(box),
      Connection.stepUntil(box, { step: "50 millis", maxSteps: 20, phase: "connecting" }),
      Story.Network.setStatus("offline"),
      Connection.stepUntil(box, { step: "50 millis", maxSteps: 60, connected: true }),
      Connection.expectState(box, { phase: "connected" }),
      Story.do("every later socket used a ticket", (state) => {
        const [, ...later] = state.host(box).sockets;
        expect(later.map((socket) => socket.headers)).toEqual([undefined, undefined, undefined]);
      }),
    );
  });

  // A ticket for a new token has 10 s, one for a cached token 3 s. The header socket mints the
  // token, and its ticket must not count that as cached.
  it.effect(
    "the ticket after an ignored header upgrade keeps the time a new token gives it",
    () => {
      const relay = "https://slow-ticket.example.test";
      const lan = "http://192.168.1.62:3773";
      const box = Story.Host.define("env-slow-ticket", {
        label: "Slow Ticket",
        httpBaseUrl: relay,
        aliasOrigins: [lan],
        dpopEnabled: true,
      });
      return Story.make({
        name: "ignored-header-upgrade-new-token-slow-ticket",
        connection: { directWebSocketHeaders: "dpop" },
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: relay }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        Connection.pushDiscovery(box, { directEndpoints: [{ httpBaseUrl: lan, kind: "lan" }] }),
        Connection.stepUntil(box, { step: "100 millis", maxSteps: 20, preparedUrl: lan }),
        Story.advance("31 seconds"),
        Auth.setRelayDpop(box, null),
        Auth.setHostFault(box, { wsTicket: { status: "slow", delay: "4 seconds" } }),
        Connection.setEndpoint(box, { origin: relay, failSocketOpen: true }),
        Connection.setEndpoint(box, { origin: lan, headerSockets: "ignored" }),
        Story.Host.dropSockets(box, { code: 1012 }),
        Story.Client.awaitPhase(box, "backoff"),
        Connection.stepUntil(box, { step: "100 millis", maxSteps: 70, connected: true }),
        Connection.expectState(box, { phase: "connected", prepared: { httpBaseUrlContains: lan } }),
      );
    },
  );

  it.effect(
    "a route that answers no upgrade makes way for T3 Connect after its ticket socket",
    () => {
      const relay = "https://two-routes.example.test";
      const direct = "http://192.168.1.60:3773";
      const box = Story.Host.define("env-two-routes", {
        label: "Two Routes",
        httpBaseUrl: direct,
        aliasOrigins: [relay],
        dpopEnabled: true,
      });
      return Story.make({
        name: "unanswered-upgrades-relay-fallback",
        connection: { directWebSocketHeaders: "dpop" },
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: relay }),
        Story.Client.pair(box),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        Connection.setEndpoint(box, { origin: direct, socketOpenSilent: true }),
        Story.Host.dropSockets(box, { code: 1012 }),
        Story.Client.awaitPhase(box, "backoff"),
        // 15 s for the ticket socket, as without headers.
        Connection.stepUntil(box, {
          step: "100 millis",
          maxSteps: 175,
          connected: true,
          preparedUrl: relay,
        }),
        Connection.expectState(box, { phase: "connected", prepared: { httpBaseUrl: relay } }),
      );
    },
  );

  it.effect(
    "a header socket that opens during the check before the ticket keeps its sync time",
    () => {
      const relay = "https://late-open.example.test";
      const direct = "http://192.168.1.75:3773";
      const box = Story.Host.define("env-late-open", {
        label: "Late Open",
        httpBaseUrl: direct,
        aliasOrigins: [relay],
        dpopEnabled: true,
      });
      const answer = Deferred.makeUnsafe<void>();
      let checks = 0;
      let sockets = 0;
      return Story.make({
        name: "header-socket-opens-during-check",
        connection: { directWebSocketHeaders: "dpop" },
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: relay }),
        Story.Client.pair(box),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        // Slower than a socket may be to open. The check then takes 2.5 s to get no answer.
        Connection.setEndpoint(box, { origin: direct, socketOpenDelay: "1500 millis" }),
        Story.do("the LAN answers one more check", (state) => {
          const host = state.host(box);
          host.setDeferInitialConfig(answer);
          host.setHttpHandler("/.well-known/t3/environment", ({ url }) =>
            Effect.suspend(() => {
              if (url.origin === direct && ++checks > 1) return Effect.never;
              return Effect.succeed(Response.json(host.descriptor));
            }),
          );
        }),
        Story.Host.dropSockets(box, { code: 1012 }),
        Story.Client.awaitPhase(box, "backoff"),
        Story.do("count the sockets so far", (state) => {
          sockets = state.host(box).sockets.length;
        }),
        Story.Client.retryNow(box),
        ...Array.from({ length: 50 }, () => Story.advance("100 millis")),
        Story.do("the check got no answer, and the socket is still the only one", (state) => {
          expect(checks).toBe(2);
          expect(state.host(box).sockets).toHaveLength(sockets + 1);
          return Deferred.succeed(answer, undefined).pipe(Effect.asVoid);
        }),
        Connection.stepUntil(box, { step: "100 millis", maxSteps: 10, connected: true }),
        Connection.expectState(box, {
          phase: "connected",
          prepared: { httpBaseUrlContains: direct },
        }),
        Story.do("it connected with that socket", (state) => {
          expect(state.host(box).sockets).toHaveLength(sockets + 1);
        }),
      );
    },
  );

  it.effect.each([
    { change: "during", sends: ["check", "check", "changed"] },
    { change: "before", sends: ["check", "changed", "check", "token"] },
  ] as const)(
    "a network change $change the check before a late ticket decides whether its token leaves",
    ({ change, sends }) => {
      const direct = "http://192.168.1.77:3773";
      const box = Story.Host.define(`env-late-ticket-${change}`, {
        label: "Late Ticket",
        httpBaseUrl: direct,
        dpopEnabled: true,
      });
      const ticketPath = "/api/auth/websocket-ticket/rpc";
      const sent: Array<string> = [];
      return Story.make({
        name: `network-change-${change}-late-check`,
        connection: { directWebSocketHeaders: "dpop" },
        hosts: [box],
      })(
        Story.Client.pair(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        Connection.setEndpoint(box, { headerSockets: "ignored" }),
        Story.do("the network changes around the second check", (state) => {
          const host = state.host(box);
          host.setHttpHandler("/.well-known/t3/environment", () =>
            Effect.gen(function* () {
              sent.push("check");
              if (sent.length === 2 && change === "during") {
                yield* state.platform.emitWakeup("network-changed");
                yield* Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));
                sent.push("changed");
              }
              return Response.json(host.descriptor);
            }),
          );
          host.setHttpHandler(ticketPath, () =>
            Effect.sync(() => {
              sent.push("token");
              return new Response("unavailable", { status: 503 });
            }),
          );
        }),
        Story.Host.dropSockets(box, { code: 1012 }),
        Story.Client.awaitPhase(box, "backoff"),
        Story.Client.retryNow(box),
        ...(change === "before"
          ? [
              Story.advance("500 millis"),
              Story.do("the network changes while the headers wait", (state) =>
                state.platform
                  .emitWakeup("network-changed")
                  .pipe(Effect.tap(() => Effect.sync(() => sent.push("changed")))),
              ),
            ]
          : []),
        ...Array.from({ length: 15 }, () => Story.advance("100 millis")),
        Story.do("the token left only after a check on the new network", () => {
          expect(sent).toEqual(sends);
        }),
      );
    },
  );

  // The first sync fails at once on a closed socket, and hangs on a silent one.
  for (const headerSockets of ["closed", "silent"] as const) {
    it.effect(
      `a LAN host lost after its ${headerSockets} header socket opened makes way for T3 Connect`,
      () => {
        const relay = "https://lost-lan.example.test";
        const direct = "http://192.168.1.67:3773";
        const box = Story.Host.define(`env-lost-lan-${headerSockets}`, {
          label: "Lost LAN",
          httpBaseUrl: direct,
          aliasOrigins: [relay],
          dpopEnabled: true,
        });
        let checks = 0;
        return Story.make({
          name: `header-socket-${headerSockets}-then-lan-lost`,
          connection: { directWebSocketHeaders: "dpop" },
          initialCloudAccount: { accountId: "account-1" },
          hosts: [box],
        })(
          Story.Relay.linkHost(box, { httpBaseUrl: relay }),
          Story.Client.pair(box),
          Story.Client.registerRelay(box),
          Story.Client.awaitConnected(box, { minGeneration: 1 }),
          Connection.setEndpoint(box, { origin: direct, headerSockets }),
          Story.do("the LAN answers one more check", (state) => {
            const host = state.host(box);
            host.setHttpHandler("/.well-known/t3/environment", ({ url }) =>
              Effect.suspend(() => {
                if (url.origin === direct && ++checks > 1) return Effect.never;
                return Effect.succeed(Response.json(host.descriptor));
              }),
            );
          }),
          Story.Host.dropSockets(box, { code: 1012 }),
          Story.Client.awaitPhase(box, "backoff"),
          Connection.stepUntil(box, {
            step: "100 millis",
            maxSteps: 110,
            connected: true,
            preparedUrl: relay,
          }),
          Connection.expectState(box, { phase: "connected", prepared: { httpBaseUrl: relay } }),
          Story.do("the ticket waited for a check that got no answer", (state) => {
            expect(checks).toBeGreaterThan(1);
            expect(state.host(box).sockets.filter(({ headers }) => headers)).toHaveLength(2);
            expect(
              state
                .host(box)
                .httpRequests.filter(({ url }) =>
                  url.startsWith(`${direct}/api/auth/websocket-ticket`),
                ),
            ).toHaveLength(1);
          }),
        );
      },
    );
  }

  // A connect checks both LAN addresses at once, and the one it tries first then fails at its
  // ticket. What happens during that decides whether the check of the other still counts. Another
  // machine at the same address on another network answers a check too, with its own identity.
  it.effect.each([
    { between: "nothing", reads: 1 },
    // Mobile reports it again on every return to the app.
    { between: "a repeated online", reads: 1 },
    { between: "a network change", reads: 2 },
    { between: "a move to another machine", reads: 2 },
    { between: "going offline", reads: 2 },
    { between: "coming back online", reads: 2 },
    { between: "more than a second", reads: 2 },
    { between: "a clock set back", reads: 2 },
  ] as const)(
    "with $between before its credential, a checked LAN address is read $reads×",
    (test) => {
      const addresses = ["http://192.168.1.69:3773", "http://192.168.7.69:3773"] as const;
      const box = Story.Host.define(`env-${test.between.replaceAll(" ", "-")}`, {
        label: "Two Addresses",
        httpBaseUrl: addresses[0],
        aliasOrigins: [addresses[1]],
      });
      const moves = test.between === "a move to another machine";
      const ticketPath = "/api/auth/websocket-ticket/rpc";
      const clockSetBack = Deferred.makeUnsafe<void>();
      let other = "";
      return Story.make({ name: `lan-check-${test.between.replaceAll(" ", "-")}`, hosts: [box] })(
        ...addresses.map((httpBaseUrl) =>
          Story.Client.registerBearer(box, { httpBaseUrl, connectionId: `bearer:${httpBaseUrl}` }),
        ),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        Story.do("the next ticket request fails", (state) => {
          const host = state.host(box);
          host.httpRequests.length = 0;
          host.setHttpHandler(
            ticketPath,
            Effect.fn("failNextTicket")(function* ({ url }) {
              host.setHttpHandler(ticketPath, undefined);
              other = addresses.find((address) => address !== url.origin)!;
              if (moves) {
                host.endpointBehavior(other).descriptorOverride = {
                  ...host.descriptor,
                  environmentId: EnvironmentId.make("env-neighbour"),
                };
              }
              switch (test.between) {
                case "nothing":
                  break;
                case "more than a second":
                  yield* Effect.sleep("1100 millis");
                  break;
                case "a clock set back":
                  yield* Deferred.await(clockSetBack);
                  break;
                case "going offline":
                  yield* state.platform.setNetworkStatus("offline");
                  break;
                case "a repeated online":
                case "coming back online":
                  yield* state.platform.setNetworkStatus("online");
                  break;
                case "a network change":
                case "a move to another machine":
                  yield* state.platform.emitWakeup("network-changed");
                  break;
              }
              yield* Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));
              return new Response("unavailable", { status: 503 });
            }),
          );
        }),
        Story.Host.dropSockets(box, { code: 1012 }),
        Story.Client.awaitPhase(box, "backoff"),
        // A retry the user asked for goes on while the device is offline.
        ...(test.between === "coming back online"
          ? [Story.Network.setStatus("offline"), Story.Client.awaitPhase(box, "offline")]
          : []),
        Story.Client.retryNow(box),
        ...(test.between === "a clock set back"
          ? [
              Story.advance("1100 millis"),
              Story.do("the clock goes back by half a second", () =>
                Effect.gen(function* () {
                  yield* TestClock.setTime((yield* Clock.currentTimeMillis) - 500);
                  yield* Deferred.succeed(clockSetBack, undefined);
                }),
              ),
            ]
          : []),
        Connection.stepUntil(box, {
          step: "100 millis",
          maxSteps: 30,
          ...(moves ? { phase: "backoff" } : { connected: true }),
        }),
        Story.do("the other address proved who it is before its credential", (state) => {
          const sent = state.host(box).httpRequests.filter(({ url }) => url.startsWith(other));
          const credential = sent.findIndex(({ headers }) => "authorization" in headers);
          const before = moves ? sent : sent.slice(0, credential);
          expect(credential === -1).toBe(moves);
          expect(before.map(({ url }) => url)).toEqual(
            Array.from({ length: test.reads }, () => `${other}/.well-known/t3/environment`),
          );
        }),
      );
    },
  );

  it.effect(
    "a device that comes back online reads a LAN address once, and keeps its socket",
    () => {
      const lan = "http://192.168.1.73:3773";
      const box = Story.Host.define("env-back-online", {
        label: "Back Online",
        httpBaseUrl: lan,
        aliasOrigins: ["http://192.168.7.73:3773"],
        dpopEnabled: true,
      });
      let sockets = 0;
      return Story.make({
        name: "lan-read-after-offline",
        connection: { directWebSocketHeaders: "dpop" },
        hosts: [box],
      })(
        Story.Client.pair(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        // With a second route, a connect checks both before it uses one.
        Connection.setEndpoint(box, { origin: "http://192.168.7.73:3773", httpSilent: true }),
        Story.Client.registerBearer(box, { httpBaseUrl: "http://192.168.7.73:3773" }),
        Story.advance("3 seconds"),
        Connection.expectState(box, { phase: "connected", prepared: { httpBaseUrlContains: lan } }),
        Story.Network.setStatus("offline"),
        Story.Host.dropSockets(box, { code: 1012 }),
        Story.Client.awaitPhase(box, "offline"),
        Story.do("forget the requests so far", (state) => {
          state.host(box).httpRequests.length = 0;
          sockets = state.host(box).sockets.length;
        }),
        // Coming back must not end the socket of the connect that it starts.
        Connection.setEndpoint(box, { origin: lan, socketOpenDelay: "50 millis" }),
        Story.Network.setStatus("online"),
        Connection.stepUntil(box, { step: "100 millis", maxSteps: 20, connected: true }),
        Connection.expectState(box, { phase: "connected" }),
        Story.do("nothing was asked for twice", (state) => {
          const host = state.host(box);
          const sent = host.httpRequests.filter(({ url }) => url.startsWith(lan));
          expect(sent.map(({ url }) => new URL(url).pathname)).toEqual([
            "/.well-known/t3/environment",
          ]);
          expect(host.sockets).toHaveLength(sockets + 1);
        }),
      );
    },
  );

  it.effect("a token renewed while the network changes goes to no other machine", () => {
    const box = Story.Host.define("env-renewed-elsewhere", {
      label: "Renewed Elsewhere",
      httpBaseUrl: "http://192.168.1.72:3773",
      dpopEnabled: true,
    });
    let sockets = 0;
    const tickets = { pathname: "/api/auth/websocket-ticket/rpc" };
    return Story.make({
      name: "renewal-across-network-change",
      connection: { directWebSocketHeaders: "dpop" },
      hosts: [box],
    })(
      Story.Client.pair(box),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      Connection.setEndpoint(box, { httpSilent: true }),
      Story.Host.dropSockets(box, { code: 1012 }),
      Story.advance("65 minutes"),
      Connection.setEndpoint(box, { httpSilent: false, httpDelay: "400 millis" }),
      Story.Network.setStatus("offline"),
      Story.Network.setStatus("online"),
      Story.Client.awaitPhase(box, "connecting"),
      Story.advance("600 millis"),
      Connection.expectTransport(box, {
        httpRequests: { pathname: "/oauth/token", count: 2 },
      }),
      Story.do("another machine has the address now", (state) => {
        const host = state.host(box);
        sockets = host.sockets.length;
        host.endpointBehavior().descriptorOverride = {
          ...host.descriptor,
          environmentId: EnvironmentId.make("env-neighbour"),
        };
      }),
      Story.Network.wakeup("network-changed"),
      Connection.stepUntil(box, { step: "100 millis", maxSteps: 30, phase: "backoff" }),
      Connection.expectTransport(box, { httpRequests: { ...tickets, count: 1 } }),
      Story.do("it got no socket either", (state) => {
        expect(state.host(box).sockets).toHaveLength(sockets);
      }),
    );
  });

  const tunnelHost = (name: string) => {
    const tunnel = `https://${name}.example.test`;
    const moved = `https://${name}-moved.example.test`;
    const box = Story.Host.define(`env-${name}`, {
      label: "Tunnel Box",
      httpBaseUrl: tunnel,
      aliasOrigins: [moved],
      dpopEnabled: true,
    });
    const kept = { configs: 0 };
    const story = Story.make({
      name,
      connection: { directWebSocketHeaders: "dpop" },
      initialCloudAccount: { accountId: "account-1" },
      hosts: [box],
      seedStorage: (storage) => {
        storage.serverConfigs = {
          keepServerConfigs: () => () => {
            kept.configs += 1;
          },
        };
      },
    });
    const saved = [
      Story.Relay.linkHost(box),
      Story.Client.registerRelay(box),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      Auth.rememberCounts(box),
    ];
    const reconnect = [
      Story.Host.dropSockets(box, { code: 1012 }),
      Story.Client.awaitPhase(box, "backoff"),
      Story.Client.retryNow(box),
    ];
    const expectSockets = (...kinds: ReadonlyArray<"headers" | "ticket">) =>
      Story.do(`sockets used ${kinds.join(", ")}`, (state) => {
        expect(
          state.host(box).sockets.map(({ headers }) => (headers ? "headers" : "ticket")),
        ).toEqual(kinds);
      });
    return { tunnel, moved, box, kept, story, saved, reconnect, expectSockets };
  };

  it.effect(
    "a saved T3 Connect token opens its socket without a ticket, and nothing sees it before the live descriptor",
    () => {
      const { tunnel, box, story, saved, reconnect, expectSockets } = tunnelHost("tunnel-headers");
      const answer = Deferred.makeUnsafe<void>();
      const config = Deferred.makeUnsafe<void>();
      return story(
        ...saved,
        Story.do("the descriptor comes after the socket opened", (state) => {
          const host = state.host(box);
          host.setDeferInitialConfig(config);
          host.setHttpHandler("/.well-known/t3/environment", () =>
            Deferred.await(answer).pipe(Effect.as(Response.json(host.descriptor))),
          );
        }),
        ...reconnect,
        Story.settle(12),
        expectSockets("ticket", "headers"),
        Story.do("the open socket is not shown yet", (state) =>
          Effect.gen(function* () {
            expect(state.host(box).sockets[1]!.readyState).toBe(FakeWebSocket.OPEN);
            expect(yield* state.currentPrepared(box.environmentId)).toBeUndefined();
            yield* Deferred.succeed(answer, undefined);
          }),
        ),
        Story.settle(12),
        // Before the config, so that the thread list is asked for beside it.
        Story.do("the checked socket is shown with its descriptor", (state) =>
          Effect.gen(function* () {
            const prepared = yield* state.currentPrepared(box.environmentId);
            expect(prepared?.descriptor?.environmentId).toBe(box.environmentId);
            yield* Deferred.succeed(config, undefined);
          }),
        ),
        Story.Client.awaitConnected(box, { minGeneration: 2 }),
        Auth.expectCounts(box, {
          wsTicketFetchesDelta: 0,
          descriptorFetchesDelta: 1,
          relayConnectsDelta: 0,
        }),
        Story.do("the proof names this tunnel and this token", (state) =>
          Effect.gen(function* () {
            const prepared = yield* state.currentPrepared(box.environmentId);
            expect(prepared?.descriptor?.environmentId).toBe(box.environmentId);
            const token = state.storage.dpopTokens.get(box.environmentId)!.accessToken;
            const { headers, url } = state.host(box).sockets[1]!;
            expect(headers?.authorization).toBe(`DPoP ${token}`);
            expect(url).not.toContain(token);
            expect(state.dpopSigner.proofs.find(({ proof }) => proof === headers?.dpop)).toEqual({
              proof: headers?.dpop,
              method: "GET",
              url: `${tunnel}/ws`,
              accessToken: token,
            });
          }),
        ),
      );
    },
  );

  // What a launch on a slow phone does: signing and opening wait their turn, and the first answer
  // is held until the first frame.
  it.effect.each([
    { open: "150 millis", tickets: 0 },
    { open: "1500 millis", tickets: 1 },
  ] as const)(
    "a busy launch keeps the header socket of a T3 Connect tunnel that opens in $open",
    ({ open, tickets }) => {
      const { box, story, saved, reconnect, expectSockets } = tunnelHost(`tunnel-busy-${tickets}`);
      const held = Deferred.makeUnsafe<void>();
      return story(
        ...saved,
        Story.do("signing is slow and the config is held", (state) => {
          state.dpopSigner.socketProofDelay = "1200 millis";
          state.host(box).setDeferInitialConfig(held);
        }),
        Connection.setEndpoint(box, { socketOpenDelay: open }),
        Auth.setHostFault(box, { wsTicket: { status: "slow", delay: "1 second" } }),
        ...reconnect,
        ...Array.from({ length: 35 }, () => Story.advance("100 millis")),
        Story.do("signing is quick again", (state) => {
          state.dpopSigner.socketProofDelay = 0;
        }),
        Connection.setEndpoint(box, { socketOpenDelay: null }),
        ...Array.from({ length: 60 }, () => Story.advance("100 millis")),
        expectSockets("ticket", "headers"),
        Auth.expectCounts(box, { wsTicketFetchesDelta: tickets }),
        Story.do("the app reads the config", () => Deferred.succeed(held, undefined)),
        Story.Client.awaitConnected(box, { minGeneration: 2 }),
        Story.do("the header socket won", (state) =>
          Effect.map(state.currentPrepared(box.environmentId), (prepared) => {
            expect(prepared?.socketHeaders).toBeDefined();
            expect(prepared?.descriptor?.environmentId).toBe(box.environmentId);
          }),
        ),
      );
    },
  );

  it.effect(
    "a T3 Connect tunnel that refuses or ignores a header socket recovers through the ticket path",
    () => {
      const { tunnel, moved, box, story, saved, reconnect, expectSockets } =
        tunnelHost("tunnel-fallback");
      return story(
        ...saved,
        // A refused token is replaced, and the next connect tries headers again.
        Connection.setEndpoint(box, { headerSockets: "refused" }),
        Auth.setHostFault(box, { wsTicket: { status: 401, once: true } }),
        Story.Client.reconnect(box),
        // The descriptor read beside the refused upgrade serves the ticket path too.
        Auth.expectCounts(box, {
          relayConnectsDelta: 1,
          tokenExchangesDelta: 1,
          descriptorFetchesDelta: 2,
        }),
        expectSockets("ticket", "headers", "ticket"),

        // A tunnel that answers nothing costs one second more than without headers.
        Auth.rememberCounts(box),
        Connection.setEndpoint(box, { httpSilent: true, socketOpenSilent: true }),
        Auth.setRelay(box, {
          endpoint: { httpBaseUrl: moved, wsBaseUrl: moved.replace("https", "wss") },
        }),
        ...reconnect,
        ...Array.from({ length: 39 }, () => Story.advance("100 millis")),
        Auth.expectCounts(box, { wsTicketFetchesDelta: 1, relayConnectsDelta: 0 }),
        Connection.stepUntil(box, { step: "100 millis", maxSteps: 5, connected: true }),
        Connection.expectState(box, { phase: "connected", prepared: { httpBaseUrl: moved } }),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),
        Story.do("the silent socket was closed", (state) => {
          const silent = state
            .host(box)
            .sockets.filter(({ url }) => url.startsWith(tunnel.replace("https", "wss")));
          expect(silent.at(-1)?.headers).toBeDefined();
          expect(silent.at(-1)?.readyState).toBe(FakeWebSocket.CLOSED);
        }),

        // Dropped headers leave the token valid, so later connects ask for a ticket at once.
        Auth.rememberCounts(box),
        Connection.setEndpoint(box, { origin: moved, headerSockets: "refused" }),
        Story.Client.reconnect(box),
        Story.Client.reconnect(box),
        Auth.expectCounts(box, { wsTicketFetchesDelta: 2, relayConnectsDelta: 0 }),
        expectSockets(
          "ticket",
          "headers",
          "ticket",
          "headers",
          "ticket",
          "headers",
          "ticket",
          "ticket",
        ),

        // The error is the one the ticket path gives.
        Story.advance("1 hour"),
        Auth.setHostFault(box, { wsTicket: { status: 401 } }),
        Auth.setRelay(box, { connectFault: { kind: "tunnel_not_enabled", traceId: "trace-off" } }),
        ...reconnect,
        Connection.stepUntil(box, {
          step: "100 millis",
          maxSteps: 20,
          phase: ["backoff", "blocked"],
        }),
        Connection.expectState(box, { failure: { traceId: "trace-off" } }),
      );
    },
  );

  it.effect(
    "a header socket on a T3 Connect tunnel is dropped when another environment or protocol answers",
    () => {
      const { tunnel, moved, box, kept, story, saved, reconnect } = tunnelHost("tunnel-identity");
      return story(
        ...saved,
        Connection.seedServerConfigCache(box),
        // The socket opens and syncs before the descriptor tells who answered.
        Connection.setEndpoint(box, { origin: tunnel, httpDelay: "100 millis" }),
        Auth.setIdentity(box, "env-other", { origin: tunnel }),
        Auth.setRelay(box, {
          endpoint: { httpBaseUrl: moved, wsBaseUrl: moved.replace("https", "wss") },
        }),
        ...reconnect,
        Story.settle(20),
        Story.advance("50 millis"),
        Story.do("the synced socket is not shown, and its config is not kept", (state) =>
          Effect.gen(function* () {
            expect(state.host(box).sockets[1]!.readyState).toBe(FakeWebSocket.OPEN);
            expect(yield* state.currentPrepared(box.environmentId)).toBeUndefined();
            expect(kept.configs).toBe(1);
          }),
        ),
        Connection.stepUntil(box, { step: "100 millis", maxSteps: 10, connected: true }),
        Connection.expectState(box, { phase: "connected", prepared: { httpBaseUrl: moved } }),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),
        Story.do("the socket to the other environment was closed", (state) => {
          expect(state.host(box).sockets[1]!.readyState).toBe(FakeWebSocket.CLOSED);
          expect(kept.configs).toBe(2);
        }),

        Connection.setEndpoint(box, { origin: moved, httpDelay: "100 millis" }),
        Connection.upgradeProtocol(box, { protocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1 }),
        ...reconnect,
        Connection.stepUntil(box, { step: "100 millis", maxSteps: 10, phase: "available" }),
        Connection.expectEntry(box, { unsupported: true }),
        Connection.expectTransport(box, { allSocketsClosed: true }),
      );
    },
  );

  it.effect("a descriptor that arrives after its header socket failed shows nothing", () => {
    const { box, story, saved, reconnect } = tunnelHost("tunnel-late-descriptor");
    const answer = Deferred.makeUnsafe<void>();
    return story(
      ...saved,
      Story.do("the first descriptor is late", (state) => {
        const host = state.host(box);
        host.setHttpHandler("/.well-known/t3/environment", () => {
          host.setHttpHandler("/.well-known/t3/environment", undefined);
          return Deferred.await(answer).pipe(Effect.as(Response.json(host.descriptor)));
        });
      }),
      Auth.setHostFault(box, { wsTicket: { status: "slow", delay: "500 millis" } }),
      ...reconnect,
      Story.settle(20),
      // It had its config already, and the ticket is asked for without waiting for the descriptor.
      Story.Host.dropSockets(box, { code: 1012 }),
      Story.advance("100 millis"),
      Auth.expectCounts(box, { wsTicketFetchesDelta: 1 }),
      Story.do("the descriptor arrives", () => Deferred.succeed(answer, undefined)),
      Story.settle(20),
      Story.do("the closed socket stays hidden", (state) =>
        Effect.map(state.currentPrepared(box.environmentId), (prepared) => {
          expect(prepared).toBeUndefined();
        }),
      ),
      Connection.stepUntil(box, { step: "100 millis", maxSteps: 10, connected: true }),
      Connection.expectState(box, { phase: "connected" }),
    );
  });

  it.effect(
    "a saved T3 Connect token goes in no header once the account changed or to another host",
    () => {
      const { tunnel, moved, box, story, saved } = tunnelHost("tunnel-account");
      return story(
        ...saved,
        Story.do("the account changes while the proof is signed", (state) =>
          Effect.gen(function* () {
            const socket = yield* state
              .auth()
              .authorizeDpop({ expectedEnvironmentId: box.environmentId });
            if (!("withHeaders" in socket)) throw new Error("Expected a socket with headers.");
            state.platform.signInCloud("account-2");
            for (const attempt of [socket.withHeaders, socket.withTicket]) {
              expect(yield* Effect.flip(attempt)).toMatchObject({ reason: "authentication" });
            }
          }),
        ),
        Auth.expectCounts(box, { wsTicketFetchesDelta: 0 }),
        Story.Relay.signIn("account-1"),
        Story.do("a socket address on another host keeps tickets", (state) =>
          Effect.gen(function* () {
            const token = state.storage.dpopTokens.get(box.environmentId)!;
            state.storage.dpopTokens.set(
              box.environmentId,
              new RemoteDpopAccessToken({
                ...token,
                endpoint: { ...token.endpoint, wsBaseUrl: moved.replace("https", "wss") },
              }),
            );
            const socket = yield* state
              .auth()
              .authorizeDpop({ expectedEnvironmentId: box.environmentId });
            expect(socket).toMatchObject({ httpBaseUrl: tunnel });
            expect(socket).not.toHaveProperty("socketHeaders");
          }),
        ),
      );
    },
  );

  it.effect("a LAN address that no check read before is read before its credential", () => {
    const box = Story.Host.define("env-unchecked-lan", {
      label: "Only LAN",
      httpBaseUrl: "http://192.168.1.71:3773",
      dpopEnabled: true,
    });
    return Story.make({ name: "unchecked-lan-descriptor", hosts: [box] })(
      Story.Client.pair(box),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      Story.do("forget the requests so far", (state) => {
        state.host(box).httpRequests.length = 0;
      }),
      Story.Host.dropSockets(box, { code: 1012 }),
      Story.Client.awaitPhase(box, "backoff"),
      Story.Client.retryNow(box),
      Story.Client.awaitConnected(box, { minGeneration: 2 }),
      Story.do("the address is read first", (state) => {
        expect(state.host(box).httpRequests.map(({ url }) => new URL(url).pathname)).toEqual([
          "/.well-known/t3/environment",
          "/api/auth/websocket-ticket/rpc",
        ]);
      }),
    );
  });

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

  describe("on another network", () => {
    const LAN = "http://192.168.1.80:3773";
    const TAILNET = "http://100.101.102.80:3773";
    const RELAY = "https://moved-phone.example.test";
    const box = Story.Host.define("env-moved-phone", {
      label: "Workstation",
      httpBaseUrl: LAN,
      aliasOrigins: [TAILNET, RELAY],
    });
    const onLan = (
      name: string,
      steps: ReadonlyArray<ReturnType<typeof Story.advance>>,
      connection: NonNullable<Parameters<typeof Story.make>[0]["connection"]> = {},
    ) =>
      Story.make({
        name,
        connection,
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: RELAY }),
        Story.Client.registerBearer(box, { httpBaseUrl: LAN, connectionId: "bearer:moved-lan" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        Connection.expectState(box, { prepared: { httpBaseUrl: LAN } }),
        Story.advance("31 seconds"),
        ...steps,
      );
    const setLanSilent = (silent: boolean) =>
      Connection.setEndpoint(box, { origin: LAN, httpSilent: silent, socketSilent: silent });
    const routeWithin = (ms: number, httpBaseUrl: string) => [
      Connection.stepUntil(box, {
        step: "10 millis",
        maxSteps: ms / 10,
        preparedUrl: httpBaseUrl,
        connected: true,
      }),
      Connection.expectState(box, { phase: "connected", prepared: { httpBaseUrl } }),
    ];
    const relayWithin = (ms: number) => [
      Connection.stepUntil(box, {
        step: "50 millis",
        maxSteps: ms / 50,
        preparedUrl: RELAY,
        connected: true,
      }),
      Connection.expectState(box, { phase: "connected", prepared: { httpBaseUrl: RELAY } }),
    ];

    it.effect("moves a session to T3 Connect as soon as the LAN is gone, without a reconnect", () =>
      onLan("network-change-replaces-at-once", [
        Connection.watchPhases(box),
        setLanSilent(true),
        Story.Network.wakeup("network-changed"),
        ...relayWithin(700),
        Connection.expectWatchedPhases(box, { all: "connected" }),
      ]),
    );

    it.effect("goes straight to the LAN on coming home, not over T3 Connect again", () =>
      onLan("network-change-comes-home", [
        setLanSilent(true),
        Story.Network.wakeup("network-changed"),
        ...relayWithin(700),
        Story.advance("31 seconds"),
        Connection.watchPhases(box),
        Connection.setEndpoint(box, {
          origin: RELAY,
          socketSilent: true,
          socketOpenDelay: "600 millis",
        }),
        setLanSilent(false),
        Connection.setEndpoint(box, { origin: LAN, httpDelay: "20 millis" }),
        Story.Network.wakeup("network-changed"),
        ...routeWithin(300, LAN),
        Connection.expectState(box, { generation: 3 }),
        Story.advance("5 seconds"),
        Story.Client.expectConnected(box, { generation: 3 }),
        Connection.expectWatchedPhases(box, { all: "connected" }),
      ]),
    );

    type Steps = ReadonlyArray<ReturnType<typeof Story.advance>>;
    // The relay leads the replacement, and its handshake never ends here.
    const backWithStalledRelay = (
      name: string,
      steps: { readonly before?: Steps; readonly onRelay?: Steps; readonly back: Steps },
    ) =>
      onLan(name, [
        ...(steps.before ?? []),
        setLanSilent(true),
        Story.Network.wakeup("network-changed"),
        ...relayWithin(700),
        Story.advance("31 seconds"),
        Connection.watchPhases(box),
        Connection.setEndpoint(box, { origin: RELAY, socketSilent: true, socketOpenSilent: true }),
        ...(steps.onRelay ?? []),
        Story.Network.setStatus("online"),
        ...steps.back,
      ]);
    const comeHome = [
      setLanSilent(false),
      Story.Network.wakeup("network-changed"),
      ...routeWithin(300, LAN),
      Connection.expectState(box, { generation: 3 }),
      Connection.expectWatchedPhases(box, { all: "connected" }),
    ];
    const withSilentTailnet = [
      Connection.setEndpoint(box, { origin: TAILNET, httpSilent: true, socketSilent: true }),
      Story.Client.registerBearer(box, { httpBaseUrl: TAILNET, connectionId: "bearer:moved-ts" }),
      // A new route connects again.
      ...routeWithin(300, LAN),
      Story.advance("31 seconds"),
    ];

    it.effect("goes to the LAN when it was offline just before", () =>
      backWithStalledRelay("comes-home-after-offline", {
        onRelay: [Story.Network.setStatus("offline"), Story.advance("250 millis")],
        back: comeHome,
      }),
    );

    it.effect("goes to the LAN while a check from the old network still waits for it", () =>
      backWithStalledRelay("comes-home-during-old-check", {
        onRelay: [Story.Network.wakeup("application-active-probe"), Story.advance("250 millis")],
        back: comeHome,
      }),
    );

    it.effect("goes to the LAN without waiting for a silent Tailscale address behind it", () =>
      backWithStalledRelay("comes-home-with-silent-tailnet", {
        before: withSilentTailnet,
        back: [
          setLanSilent(false),
          Connection.setEndpoint(box, { origin: LAN, httpDelay: "100 millis" }),
          Story.Network.wakeup("network-changed"),
          ...routeWithin(800, LAN),
        ],
      }),
    );

    it.effect("gives a silent LAN only a moment once the Tailscale address is ready", () =>
      backWithStalledRelay("tailnet-back-with-silent-lan", {
        before: withSilentTailnet,
        back: [
          Connection.setEndpoint(box, { origin: TAILNET, httpSilent: false, socketSilent: false }),
          Story.Network.wakeup("network-changed"),
          ...routeWithin(800, TAILNET),
        ],
      }),
    );

    // The old session is given up 1 s into its probe, while the LAN still connects.
    const homeAsTheSessionEnds = [
      Story.Network.setStatus("offline"),
      ...Array.from({ length: 19 }, () => Story.advance("50 millis")),
    ];
    const slowLanAnswers = [
      setLanSilent(false),
      Connection.setEndpoint(box, { origin: LAN, httpDelay: "30 millis" }),
      Story.Network.wakeup("network-changed"),
    ];

    it.effect("goes to the LAN when the old session ends while the LAN connects", () =>
      backWithStalledRelay("comes-home-as-session-ends", {
        onRelay: homeAsTheSessionEnds,
        back: [...slowLanAnswers, ...routeWithin(500, LAN)],
      }),
    );

    it.effect("goes to a LAN that is back just after the old session ended", () =>
      backWithStalledRelay("comes-home-after-session-ended", {
        onRelay: [
          ...homeAsTheSessionEnds,
          Story.Network.setStatus("online"),
          Story.Network.wakeup("network-changed"),
          ...Array.from({ length: 4 }, () => Story.advance("50 millis")),
          Connection.expectState(box, { phase: "connecting" }),
        ],
        back: [...slowLanAnswers, ...routeWithin(500, LAN)],
      }),
    );

    it.effect("drops that connection when the account changes first", () =>
      backWithStalledRelay("account-changes-as-session-ends", {
        onRelay: homeAsTheSessionEnds,
        back: [
          Connection.setEndpoint(box, { origin: LAN, socketOpenDelay: "400 millis" }),
          ...slowLanAnswers,
          ...Array.from({ length: 30 }, () => Story.advance("10 millis")),
          Connection.expectState(box, { phase: "connecting" }),
          Connection.remember(box),
          Story.Network.wakeup("credentials-changed"),
          ...Array.from({ length: 40 }, () => Story.advance("10 millis")),
          // The old account's socket opened, and did not become the session.
          Connection.expectState(box, { phase: "connecting" }),
        ],
      }),
    );

    it.effect("closes that connection at once, though the next attempt looks the same", () => {
      const lanSocketWhilePreparing = (check: string, readyState: number) =>
        Story.do(check, (state) =>
          Effect.gen(function* () {
            const current = yield* state.currentState(box.environmentId);
            expect(current).toMatchObject({ phase: "connecting", stage: "preparing" });
            const sockets = state.host(box).sockets.filter((one) => one.origin.includes("192.168"));
            expect(sockets.map((socket) => socket.readyState)).toEqual([
              FakeWebSocket.CLOSED,
              readyState,
            ]);
          }),
        );
      return backWithStalledRelay("account-changes-while-preparing", {
        onRelay: [
          // No request is answered, so the attempt and the one after it both stay at "preparing".
          Connection.setEndpoint(box, { origin: RELAY, httpSilent: true }),
          Story.Network.setStatus("offline"),
          ...Array.from({ length: 58 }, () => Story.advance("50 millis")),
        ],
        back: [
          Connection.setEndpoint(box, { origin: LAN, socketOpenSilent: true }),
          ...slowLanAnswers,
          ...Array.from({ length: 30 }, () => Story.advance("10 millis")),
          lanSocketWhilePreparing("the LAN is connecting", FakeWebSocket.CONNECTING),
          setLanSilent(true),
          Story.Network.wakeup("credentials-changed"),
          Story.advance("10 millis"),
          lanSocketWhilePreparing("the old account's connection is closed", FakeWebSocket.CLOSED),
        ],
      });
    });

    it.effect("keeps a session that still answers", () =>
      onLan("network-change-keeps-live-session", [
        Story.Host.setProbeBehavior(box, { mode: "ok", delay: "80 millis" }),
        Connection.setEndpoint(box, { httpDelay: "100 millis" }),
        Story.Network.wakeup("network-changed"),
        Story.advance("5 seconds"),
        Story.Client.expectConnected(box, { generation: 1 }),
      ]),
    );

    it.effect("connects soon after a new network that was not ready at first", () => {
      const remote = Story.Host.define("env-slow-network", {
        label: "Remote",
        httpBaseUrl: "https://slow-network.example.test",
      });
      return Story.make({ name: "network-change-replacement-retries", hosts: [remote] })(
        Story.Client.registerBearer(remote),
        Story.Client.awaitConnected(remote, { minGeneration: 1 }),
        Connection.watchPhases(remote),
        Connection.setEndpoint(remote, { socketSilent: true, httpNetworkError: true }),
        Story.Network.wakeup("network-changed"),
        Story.advance("100 millis"),
        Story.advance("500 millis"),
        Connection.setEndpoint(remote, { socketSilent: false, httpNetworkError: false }),
        Story.advance("500 millis"),
        Story.Client.awaitConnected(remote, { minGeneration: 2 }),
        Connection.expectWatchedPhases(remote, { all: "connected" }),
      );
    });

    it.effect("does not check the old address when the change shows up after a resume", () =>
      onLan("resume-on-another-network", [
        setLanSilent(true),
        Story.Network.wakeup("application-active-probe"),
        Story.advance("200 millis"),
        Story.Network.wakeup("network-changed"),
        ...relayWithin(700),
      ]),
    );

    it.effect("drops a replacement that was still dialing when the app was suspended", () =>
      onLan("replacement-stuck-in-suspension", [
        setLanSilent(true),
        Connection.setEndpoint(box, { origin: RELAY, socketOpenSilent: true }),
        Story.do("the app is left", (state) => state.platform.appState.set("background")),
        Story.Network.wakeup("network-changed"),
        ...Array.from({ length: 10 }, () => Story.advance("100 millis")),
        Connection.expectTransport(box, { socketCount: 2 }),
        Connection.setEndpoint(box, { origin: RELAY, socketOpenSilent: false }),
        Story.do("the app is opened", (state) => state.platform.appState.set("active")),
        Story.Network.wakeup("application-active-long"),
        ...relayWithin(700),
      ]),
    );

    it.effect("leaves a closed app's session alone until the app is opened", () =>
      onLan("network-change-in-closed-app", [
        Story.do("the app is left", (state) => state.platform.appState.set("background")),
        Story.advance("31 seconds"),
        setLanSilent(true),
        Connection.remember(box),
        Story.Network.wakeup("network-changed"),
        ...Array.from({ length: 20 }, () => Story.advance("100 millis")),
        Connection.expectTransport(box, { socketCountUnchanged: true }),
        Story.do("the app is opened", (state) => state.platform.appState.set("active")),
        Story.Network.wakeup("application-active-probe"),
        ...relayWithin(700),
      ]),
    );

    it.effect("tries T3 Connect again while a dead LAN is still being checked", () =>
      onLan("failed-relay-retries-beside-silent-lan", [
        setLanSilent(true),
        Auth.setHostFault(box, { wsTicket: { status: 503, once: true } }),
        Story.Host.dropSockets(box),
        Story.Client.awaitPhase(box, "backoff"),
        Story.Client.retryNow(box),
        // 500 ms for the LAN and 250 ms before the second try.
        ...relayWithin(1_000),
      ]),
    );

    it.effect("prefers a LAN that answers late over that second try", () =>
      onLan("late-lan-beats-relay-retry", [
        Connection.setEndpoint(box, { origin: LAN, httpDelay: "900 millis" }),
        Connection.setEndpoint(box, { origin: RELAY, failSocketOpen: true }),
        Story.Host.dropSockets(box),
        Story.Client.awaitPhase(box, "backoff"),
        Story.Client.retryNow(box),
        ...Array.from({ length: 11 }, () => Story.advance("50 millis")),
        Connection.expectTransport(box, { socketCount: 2 }),
        Connection.setEndpoint(box, { origin: LAN, httpDelay: null }),
        // The second try starts, and is still opening when the LAN answers.
        Connection.setEndpoint(box, {
          origin: RELAY,
          failSocketOpen: false,
          socketOpenSilent: true,
        }),
        ...Array.from({ length: 5 }, () => Story.advance("50 millis")),
        Connection.expectTransport(box, { socketCount: 3 }),
        Connection.stepUntil(box, { step: "50 millis", maxSteps: 10, connected: true }),
        Connection.expectState(box, { phase: "connected", prepared: { httpBaseUrl: LAN } }),
      ]),
    );

    it.effect("does not wait for that second try once every silent route was checked", () =>
      onLan("stalled-relay-retry-gives-up", [
        setLanSilent(true),
        Auth.setHostFault(box, { wsTicket: { status: 503, once: true } }),
        Connection.setEndpoint(box, { origin: RELAY, socketOpenSilent: true }),
        Story.Host.dropSockets(box),
        Story.Client.awaitPhase(box, "backoff"),
        Story.Client.retryNow(box),
        ...Array.from({ length: 30 }, () => Story.advance("100 millis")),
        // The second try is stuck in its handshake when the Wi-Fi comes back.
        Connection.expectTransport(box, { socketCount: 2 }),
        setLanSilent(false),
        Story.Network.wakeup("network-changed"),
        Connection.stepUntil(box, { step: "50 millis", maxSteps: 4, connected: true }),
        Connection.expectState(box, { phase: "connected", prepared: { httpBaseUrl: LAN } }),
      ]),
    );

    it.effect("waits for a silent LAN only once, and still prefers it when it is back", () =>
      onLan("silent-lan-remembered-across-attempts", [
        setLanSilent(true),
        Connection.setEndpoint(box, { origin: RELAY, failSocketOpen: true }),
        Story.Host.dropSockets(box),
        Story.Client.awaitPhase(box, "backoff"),
        Story.Client.retryNow(box),
        Connection.stepUntil(box, { step: "100 millis", maxSteps: 10, phase: "connecting" }),
        Connection.stepUntil(box, { step: "100 millis", maxSteps: 40, phase: "backoff" }),
        Connection.setEndpoint(box, { origin: RELAY, failSocketOpen: false }),
        Story.Client.retryNow(box),
        ...relayWithin(200),

        Connection.setEndpoint(box, { origin: RELAY, failSocketOpen: true }),
        Story.Host.dropSockets(box),
        Story.Client.awaitPhase(box, "backoff"),
        Story.Client.retryNow(box),
        Connection.stepUntil(box, { step: "100 millis", maxSteps: 10, phase: "connecting" }),
        Connection.stepUntil(box, { step: "100 millis", maxSteps: 40, phase: "backoff" }),
        Connection.setEndpoint(box, { origin: RELAY, failSocketOpen: false }),
        setLanSilent(false),
        Connection.setEndpoint(box, { origin: LAN, httpDelay: "20 millis" }),
        Story.Client.retryNow(box),
        Connection.stepUntil(box, { step: "50 millis", maxSteps: 10, connected: true }),
        Connection.expectState(box, { phase: "connected", prepared: { httpBaseUrl: LAN } }),
      ]),
    );

    const android = { routeOrder: "responsive-in-foreground" } as const;
    it.effect("Android races routes, and stops waiting for its timers when the app is closed", () =>
      onLan(
        "responsive-in-foreground",
        [
          setLanSilent(true),
          Story.Host.dropSockets(box),
          Story.Client.awaitPhase(box, "backoff"),
          Story.Client.retryNow(box),
          Connection.stepUntil(box, { step: "50 millis", maxSteps: 4, phase: "connecting" }),
          // The LAN still has its head start, and no timer fires from here on.
          Story.do("the app is left", (state) => state.platform.appState.set("background")),
          Story.Client.awaitConnected(box, { minGeneration: 2 }),
          Connection.expectState(box, { prepared: { httpBaseUrl: RELAY } }),
        ],
        android,
      ),
    );

    it.effect("Android keeps the saved order for a connect that starts in a closed app", () =>
      onLan(
        "saved-order-in-closed-android-app",
        [
          Connection.setEndpoint(box, { origin: LAN, httpDelay: "700 millis" }),
          Story.do("the app is left", (state) => state.platform.appState.set("background")),
          Story.Host.dropSockets(box),
          Story.Client.awaitPhase(box, "backoff"),
          Story.Client.retryNow(box),
          Connection.stepUntil(box, { step: "100 millis", maxSteps: 30, connected: true }),
          Connection.expectState(box, { phase: "connected", prepared: { httpBaseUrl: LAN } }),
        ],
        android,
      ),
    );
  });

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

        Story.do("the app is left", (state) => state.platform.appState.set("background")),
        Story.advance("31 seconds"),
        // The LAN answers its check, but its socket never opens.
        Connection.setEndpoint(box, { origin: lan, failSocketOpen: true }),
        Connection.watchPhases(box),
        Connection.pushDiscovery(box, { directEndpoints: [{ httpBaseUrl: lan, kind: "lan" }] }),
        Connection.stepUntil(box, { step: "100 millis", maxSteps: 20, preparedUrl: lan }),
        Connection.expectEntry(box, { hasLearnedBearerRoute: true }),
        Connection.expectState(box, { generation: 1, prepared: { httpBaseUrl: relay } }),

        // Once it opens, the session moves without passing through a reconnect, even while the
        // app is closed.
        Connection.setEndpoint(box, { origin: lan, failSocketOpen: false }),
        Connection.stepUntil(box, { step: "30 seconds", maxSteps: 20, preparedUrlIncludes: lan }),
        Connection.expectState(box, { generation: 2, prepared: { httpBaseUrlContains: lan } }),
        Connection.expectWatchedPhases(box, { all: "connected" }),
        Story.do("the app is opened", (state) => state.platform.appState.set("active")),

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
          maxSteps: 3,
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
    "redials at once on a long wake while the interrupted retry's socket is opening",
    () => {
      const box = Story.Host.define("env-wake-socket-opening", {
        label: "Workstation",
        httpBaseUrl: "https://wake-socket-opening.example.test",
        dpopEnabled: true,
      });
      const holdSocketOpen = (hold: boolean) =>
        Story.Host.configure(box, `hold socket open: ${hold}`, (host) => {
          host.endpointBehavior().socketOpenSilent = hold;
        });
      let socketsSoonAfterWake = 0;

      return Story.make({
        name: "long-wake-while-socket-opening",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        Auth.setRelayDpop(box, { expiresInMs: 3_000_000 }),

        Auth.rememberCounts(box),
        holdSocketOpen(true),
        Story.Host.dropSockets(box),
        Story.Client.awaitPhase(box, "backoff"),
        Story.advance("400 millis"),
        Auth.expectCounts(box, { socketsDelta: 1 }),

        holdSocketOpen(false),
        Story.Network.wakeup("application-active-long"),
        Story.advance("100 millis"),
        Story.Host.configure(box, "record sockets 100 ms after the wake", (host) => {
          socketsSoonAfterWake = host.sockets.length;
        }),
        // Asserting while the old attempt still closes would hang teardown on the paused clock.
        Story.advance("1 second"),
        Story.Client.awaitConnected(box, { minGeneration: 2 }),
        Story.do("the wake redialed within 100 ms", () => {
          expect(socketsSoonAfterWake).toBe(3);
        }),
      );
    },
  );

  it.effect("connects for 30 s after the app is used, then not until it is opened again", () => {
    const box = Story.Host.define("env-left-app", {
      label: "Workstation",
      httpBaseUrl: "https://left-app.example.test",
    });
    const other = Story.Host.define("env-left-app-other", {
      label: "Laptop",
      httpBaseUrl: "https://left-app-other.example.test",
    });
    const setAppState = (appState: string) =>
      Story.do(`the app becomes ${appState}`, (state) => state.platform.appState.set(appState));
    const readAloudFrom = (...hosts: ReadonlyArray<typeof box>) =>
      Story.do(`${hosts.length} hosts read aloud`, () =>
        setBackgroundUse(
          "read-aloud",
          hosts.map((host) => host.environmentId),
        ),
      );
    const dropAndWait = (duration: Duration.Input) => [
      Story.Host.dropSockets(box),
      Story.Host.dropSockets(other),
      Story.advance(duration),
    ];

    return Story.make({
      name: "left-app-rests",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [box, other],
    })(
      Story.Relay.linkHost(box),
      Story.Relay.linkHost(other),
      Story.Client.registerRelay(box),
      Story.Client.registerRelay(other),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      Story.Client.awaitConnected(other, { minGeneration: 1 }),

      // Control Center leaves the app on screen.
      setAppState("inactive"),
      Story.advance("1 minute"),
      ...dropAndWait("2 seconds"),
      Story.Client.awaitConnected(box, { minGeneration: 2 }),

      Story.advance("1 minute"),
      setAppState("background"),
      Story.advance("20 seconds"),
      ...dropAndWait("2 seconds"),
      Story.Client.awaitConnected(box, { minGeneration: 3 }),
      Story.Client.awaitConnected(other, { minGeneration: 3 }),

      Story.advance("20 seconds"),
      Connection.remember(box),
      Connection.remember(other),
      ...dropAndWait("5 minutes"),
      Story.Network.setStatus("offline"),
      Story.Network.setStatus("online"),
      Story.advance("5 minutes"),
      // A server update retries on its own while the server restarts.
      Story.Client.retryNow(box),
      Story.advance("1 minute"),
      Connection.expectTransport(box, { socketCountUnchanged: true }),

      // Reading aloud goes on behind the lock screen, and its environment makes each part.
      readAloudFrom(box),
      Story.advance("100 millis"),
      Story.Client.awaitConnected(box, { minGeneration: 4 }),
      Story.advance("1 minute"),
      ...dropAndWait("2 seconds"),
      Story.Client.awaitConnected(box, { minGeneration: 5 }),
      Connection.expectTransport(other, { socketCountUnchanged: true }),

      // The 30 s start over when that work ends, with quick retries whatever failed before.
      Connection.setEndpoint(box, { failSocketOpen: true }),
      ...dropAndWait("10 minutes"),
      readAloudFrom(),
      Story.advance("5 seconds"),
      Connection.setEndpoint(box, { failSocketOpen: false }),
      Story.advance("20 seconds"),
      Story.Client.awaitConnected(box, { minGeneration: 6 }),
      Story.advance("40 seconds"),
      Connection.remember(box),
      ...dropAndWait("5 minutes"),
      Connection.expectTransport(box, { socketCountUnchanged: true }),
      Connection.expectTransport(other, { socketCountUnchanged: true }),

      setAppState("active"),
      Story.Network.wakeup("application-active-long"),
      Story.advance("100 millis"),
      Story.Client.awaitConnected(box, { minGeneration: 7 }),
      Story.Client.awaitConnected(other, { minGeneration: 4 }),
    );
  });

  it.effect(
    "an adopted SSH replacement may prepare for minutes, then times out if it stalls",
    () => {
      const oldOrigin = "http://127.0.0.1:4201";
      const nextOrigin = "http://127.0.0.1:4202";
      const sshHost = Story.Host.define("env-ssh-resume-timeout", {
        label: "SSH Devbox",
        httpBaseUrl: oldOrigin,
        aliasOrigins: [nextOrigin],
        acceptedBearerTokens: ["ssh-token-1"],
      });
      const configGate = Deferred.makeUnsafe<void>();
      const prepareAt = (origin: string, delay: Duration.Input) =>
        Story.do("configure SSH prepare", (state) =>
          Effect.sync(() =>
            state.platform.ssh.setPrepareHandler((input) =>
              Effect.succeed({
                bearerToken: input.bearerToken ?? "ssh-token-1",
                bootstrap: {
                  httpBaseUrl: origin,
                  wsBaseUrl: origin.replace(/^http/, "ws"),
                  pairingToken: null,
                  target: {
                    alias: "devbox",
                    hostname: "devbox.internal",
                    username: "julius",
                    port: 22,
                  },
                },
              }).pipe(Effect.delay(delay)),
            ),
          ),
        );
      const expectStage = (stage: "preparing" | "synchronizing") =>
        Story.do(`replacement is ${stage}`, (state) =>
          Effect.gen(function* () {
            expect(yield* state.currentState(sshHost.environmentId)).toMatchObject({
              phase: "connecting",
              stage,
              lastFailure: null,
            });
          }),
        );

      return Story.make({ name: "ssh-resume-adopted-replacement-timeout", hosts: [sshHost] })(
        Onboarding.configureSsh(sshHost, {
          provision: { label: "SSH Devbox", bearerToken: "ssh-token-1" },
        }),
        prepareAt(oldOrigin, 0),
        Onboarding.registerSsh(),
        Story.Client.awaitConnected(sshHost, { minGeneration: 1 }),

        Story.Host.setProbeBehavior(sshHost, { mode: "silent" }),
        Connection.setEndpoint(sshHost, {
          origin: oldOrigin,
          httpSilent: true,
          socketSilent: true,
        }),
        Story.do("hold the initial config", (state) =>
          Effect.sync(() => state.host(sshHost).setDeferInitialConfig(configGate)),
        ),
        prepareAt(nextOrigin, "4 minutes"),
        Story.Network.wakeup("application-active-long"),
        Story.advance("3 minutes"),
        expectStage("preparing"),
        Story.advance("62 seconds"),
        expectStage("synchronizing"),
        prepareAt(nextOrigin, 0),
        Story.advance("91 seconds"),
        Connection.expectState(sshHost, { failure: { reason: "timeout" } }),

        Story.do("release the initial config", (state) =>
          Effect.sync(() => state.host(sshHost).setDeferInitialConfig(null)).pipe(
            Effect.andThen(Deferred.succeed(configGate, undefined)),
          ),
        ),
        Story.Host.setProbeBehavior(sshHost, { mode: "ok" }),
        // Exactly the retry delay: more would also run out the new handshake's timeouts.
        Story.advance("1 second"),
        Story.Client.awaitConnected(sshHost, { minGeneration: 2 }),
        Connection.expectState(sshHost, { phase: "connected", generation: 2 }),
      );
    },
  );

  it.effect("an adopted replacement syncs the shell before its initial config arrives", () => {
    const box = Shell.familyBox("env-resume-adopted-shell");

    return Story.make({ name: "adopted-replacement-shell-sync", hosts: [box] })(
      Shell.open(box),
      Shell.acceptSub(box),
      Shell.push(box, Shell.snapshot(1), Shell.synced()),
      Shell.expectLive(box, { sequence: 1 }),

      Shell.holdConfig(box),
      Story.Host.setProbeBehavior(box, { mode: "silent" }),
      Story.Network.wakeup("application-active-long"),
      Story.advance("1600 millis"),
      // The replacement reached synchronizing before adoption, so this needs the replay.
      Shell.acceptSub(box),
      Shell.push(box, Shell.snapshot(2), Shell.synced()),
      Shell.releaseConfig(box),
      Story.Host.setProbeBehavior(box, { mode: "ok" }),
      Story.Client.awaitConnected(box, { minGeneration: 2 }),
      Shell.expectLive(box, { sequence: 2 }),
    );
  });
});
