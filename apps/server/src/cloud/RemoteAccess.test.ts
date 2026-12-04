import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  DESKTOP_UPDATE_RESTART_MARKER_FILE,
  SpacetimeLinkUnavailableError,
} from "@t3tools/contracts";
import type { EnvironmentConnectReachability, ManagedPolicyDocument } from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { LINKED_ACCOUNT_SECRET } from "./config.ts";
import * as SpacetimeRelay from "../relay/SpacetimeRelay.ts";
import { writeServiceState } from "../serviceLauncher.ts";
import * as ConnectReachability from "./ConnectReachability.ts";
import * as ManagedEndpointRuntime from "./ManagedEndpointRuntime.ts";
import { pendingServiceUpdateExists } from "./updateHandoff.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as RemoteAccess from "./RemoteAccess.ts";
import {
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_STATE_FILE,
  SERVICE_STOP_MARKER_FILE,
} from "./serviceProtocol.ts";

const linked: SpacetimeRelay.SpacetimeEnvironmentState = {
  connected: true,
  linked: true,
  account: "user_connect",
  tunnel: null,
  hooks: null,
};
const readyTunnel = {
  hostname: "env.t3.example.test",
  connectorToken: "connector-token",
  ready: true,
  error: "",
  released: false,
  off: false,
};

const memorySecretStore = (initial: Iterable<readonly [string, string]> = []) => {
  const values = new Map<string, Uint8Array>(
    Array.from(initial, ([name, value]) => [name, new TextEncoder().encode(value)] as const),
  );
  const store: ServerSecretStore.ServerSecretStore["Service"] = {
    get: (name) => Effect.sync(() => Option.fromNullishOr(values.get(name))),
    set: (name, value) => Effect.sync(() => void values.set(name, value)),
    create: () => Effect.die("unused"),
    getOrCreateRandom: () => Effect.die("unused"),
    remove: (name) => Effect.sync(() => void values.delete(name)),
  };
  return { store, values };
};

/**
 * A fake Spacetime relay and cloudflared runtime. Every reconcile ends with
 * exactly one connector change, so `applied` is the receipt tests wait on.
 */
const makeHarness = (options: {
  readonly state: SpacetimeRelay.SpacetimeEnvironmentState;
  readonly secrets?: Iterable<readonly [string, string]>;
  readonly spacetimeConfigured?: boolean;
  readonly refusedRequests?: number;
  /** How many connector starts fail as if cloudflared were not installed. */
  readonly failedStarts?: number;
  readonly host?: string;
  readonly policy?: ManagedPolicyDocument;
}) =>
  Effect.gen(function* () {
    const state = yield* SubscriptionRef.make(options.state);
    const applied = yield* Queue.unbounded<string | null>();
    const recoveries = yield* Queue.unbounded<string>();
    const recoveryHandled = yield* Queue.unbounded<void>();
    let recoveryPulls = 0;
    const restartFailures = yield* Queue.unbounded<void>();
    let failedStarts = options.failedStarts ?? 0;
    const calls: Array<string> = [];
    // What the running connector reports; tests flip it to cover each state.
    const connection =
      yield* SubscriptionRef.make<ManagedEndpointRuntime.CloudManagedEndpointConnection>({
        state: "connected",
        error: null,
      });
    const reported = yield* Queue.unbounded<boolean>();
    let refusedRequests = options.refusedRequests ?? 0;
    let connects = 0;
    const { store, values } = memorySecretStore(options.secrets);
    const relay: SpacetimeRelay.SpacetimeRelayShape = {
      ...SpacetimeRelay.SpacetimeRelay.defaultValue(),
      environment: SubscriptionRef.get(state),
      environmentChanges: SubscriptionRef.changes(state),
      requestTunnel: (port) =>
        Effect.suspend(() => {
          calls.push(`request:${port}`);
          return refusedRequests-- > 0
            ? Effect.fail(new SpacetimeLinkUnavailableError({ message: "tunnel limit reached" }))
            : Effect.void;
        }),
      // Like the module, a release shows up as a released tunnel.
      releaseTunnel: (off) =>
        Effect.sync(() => void calls.push(off ? "release:off" : "release")).pipe(
          Effect.andThen(
            SubscriptionRef.update(state, (current) =>
              current.tunnel
                ? {
                    ...current,
                    tunnel: {
                      ...current.tunnel,
                      ready: false,
                      connectorToken: "",
                      released: true,
                      off,
                    },
                  }
                : current,
            ),
          ),
        ),
      forgetLinks: Effect.sync(() => void calls.push("forget")),
      reportTunnelConnected: (connected) => Queue.offer(reported, connected).pipe(Effect.asVoid),
      connect: Effect.sync(() => void connects++),
    };
    const runtime = ManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
      configured: Effect.succeed(true),
      connectedHostname: Effect.succeed(null),
      inspectConnector: Effect.succeed(null),
      restartConnector: () => Effect.succeed(false),
      applyConfig: (config) =>
        Queue.offer(applied, config?.connectorToken ?? null).pipe(
          Effect.map(() =>
            !config
              ? ({ status: "disabled" } as const)
              : failedStarts-- > 0
                ? ({
                    status: "failed",
                    reason: "The relay client is not installed.",
                    retryable: true,
                  } as const)
                : ({ status: "running" } as const),
          ),
        ),
      connection: SubscriptionRef.get(connection),
      connectionChanges: SubscriptionRef.changes(connection),
      // Pulled one at a time, so every pull after the first means the last
      // recovery request was handled.
      recoveryRequests: Stream.fromEffectRepeat(
        Effect.suspend(() =>
          recoveryPulls++ > 0 ? Queue.offer(recoveryHandled, undefined) : Effect.void,
        ).pipe(Effect.andThen(Queue.take(recoveries))),
      ),
      restartFailures: Stream.fromQueue(restartFailures),
    });
    let reachability = Option.none<EnvironmentConnectReachability>();
    const reachabilityService = ConnectReachability.ConnectReachability.of({
      check: Effect.die("not used"),
      latest: Effect.sync(() => reachability),
    });
    const remoteAccess = yield* RemoteAccess.make.pipe(
      Effect.updateService(ServerConfig.ServerConfig, (config) => ({
        ...config,
        host: options.host,
      })),
      Effect.provideService(SpacetimeRelay.SpacetimeRelay, relay),
      Effect.provideService(ManagedEndpointRuntime.CloudManagedEndpointRuntime, runtime),
      Effect.provideService(ConnectReachability.ConnectReachability, reachabilityService),
      Effect.provideService(ServerSecretStore.ServerSecretStore, store),
      Effect.provide(
        Layer.merge(
          ManagedPolicy.layerTest(options.policy),
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env:
                options.spacetimeConfigured === false
                  ? {}
                  : { T3CODE_SPACETIME_URL: "wss://spacetime.example.test" },
            }),
          ),
        ),
      ),
    );
    const setConnection = (next: ManagedEndpointRuntime.CloudManagedEndpointConnection) =>
      SubscriptionRef.set(connection, next);
    return {
      remoteAccess,
      state,
      applied,
      calls,
      values,
      setConnection,
      reported,
      /** Reports that this connector token's tunnel looks dead, once handled. */
      reject: (connectorToken: string) =>
        Queue.offer(recoveries, connectorToken).pipe(Effect.andThen(Queue.take(recoveryHandled))),
      /** Reports that the runtime could not restart cloudflared on its own. */
      failRestart: Queue.offer(restartFailures, undefined),
      connects: () => connects,
      /** Sets what the latest reachability check found. */
      setReachability: (result: EnvironmentConnectReachability) => {
        reachability = Option.some(result);
      },
    };
  });

const testLayer = ServerConfig.layerTest("/", { prefix: "t3-remote-access-test-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

const desiredSecret = [[RemoteAccess.REMOTE_ACCESS_SECRET, "managed"]] as const;

describe("remote access desire", () => {
  it.effect("connects to Spacetime once remote access is wanted, not before", () =>
    Effect.gen(function* () {
      const off = yield* makeHarness({ state: { ...linked, linked: false } });
      yield* Effect.forkScoped(off.remoteAccess.supervise(3773));
      expect(yield* Queue.take(off.applied)).toBe(null);
      expect(off.connects()).toBe(0);
      yield* off.remoteAccess.setEnabled(true);
      expect(off.connects()).toBe(1);

      const on = yield* makeHarness({
        state: { ...linked, linked: false },
        secrets: desiredSecret,
      });
      yield* Effect.forkScoped(on.remoteAccess.supervise(3773));
      expect(yield* Queue.take(on.applied)).toBe(null);
      expect(on.connects()).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps legacy managed intents and ignores legacy publish-only intents", () =>
    Effect.gen(function* () {
      const { store, values } = memorySecretStore();
      const read = RemoteAccess.readRemoteAccessDesired.pipe(
        Effect.provideService(ServerSecretStore.ServerSecretStore, store),
      );
      const set = (enabled: boolean) =>
        RemoteAccess.setRemoteAccessDesired(enabled).pipe(
          Effect.provideService(ServerSecretStore.ServerSecretStore, store),
        );

      expect(yield* read).toBe(false);
      yield* set(true);
      expect(yield* read).toBe(true);
      values.set(RemoteAccess.REMOTE_ACCESS_SECRET, new TextEncoder().encode("true"));
      expect(yield* read).toBe(true);
      values.set(RemoteAccess.REMOTE_ACCESS_SECRET, new TextEncoder().encode("publish_only"));
      expect(yield* read).toBe(false);
      yield* set(false);
      expect(values.has(RemoteAccess.REMOTE_ACCESS_SECRET)).toBe(false);
    }),
  );
});

describe("RemoteAccess tunnel lifecycle", () => {
  it.effect("reads ready only once cloudflared registers, and reports a crash loop", () =>
    Effect.gen(function* () {
      const { remoteAccess, applied, setConnection } = yield* makeHarness({
        state: { ...linked, tunnel: readyTunnel },
        secrets: desiredSecret,
      });
      yield* Effect.forkScoped(remoteAccess.supervise(3773));
      expect(yield* Queue.take(applied)).toBe("connector-token");
      const tunnel = () => remoteAccess.linkState.pipe(Effect.map((state) => state.tunnel));

      yield* setConnection({ state: "connecting", error: null });
      expect(yield* tunnel()).toEqual({ status: "provisioning", hostname: "env.t3.example.test" });

      yield* setConnection({ state: "failing", error: "ERR Unauthorized: Invalid tunnel secret" });
      expect(yield* tunnel()).toEqual({
        status: "error",
        error: "The tunnel connector keeps exiting: ERR Unauthorized: Invalid tunnel secret",
        hostname: "env.t3.example.test",
      });

      yield* setConnection({ state: "connected", error: null });
      expect(yield* tunnel()).toEqual({ status: "ready", hostname: "env.t3.example.test" });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("tells clients whenever the connector connects or drops", () =>
    Effect.gen(function* () {
      const { remoteAccess, setConnection, reported } = yield* makeHarness({
        state: { ...linked, tunnel: readyTunnel },
        secrets: desiredSecret,
      });
      yield* Effect.forkScoped(remoteAccess.supervise(3773));
      expect(yield* Queue.take(reported)).toBe(true);

      yield* setConnection({ state: "connecting", error: null });
      expect(yield* Queue.take(reported)).toBe(false);
      // A failing connector is still not connected: nothing new to tell.
      yield* setConnection({ state: "failing", error: "ERR" });
      yield* setConnection({ state: "connected", error: null });
      expect(yield* Queue.take(reported)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("requests the tunnel once, then runs and rotates cloudflared with its token", () =>
    Effect.gen(function* () {
      const { remoteAccess, state, applied, calls } = yield* makeHarness({
        state: linked,
        secrets: desiredSecret,
      });
      yield* Effect.forkScoped(remoteAccess.supervise(3773));

      expect(yield* Queue.take(applied)).toBe(null);
      expect(calls).toEqual(["request:3773"]);
      expect((yield* remoteAccess.linkState).tunnel).toEqual({ status: "provisioning" });

      yield* SubscriptionRef.set(state, { ...linked, tunnel: readyTunnel });
      expect(yield* Queue.take(applied)).toBe("connector-token");
      expect(yield* remoteAccess.linkState).toEqual({
        linked: true,
        accountLinked: true,
        remoteAccess: true,
        tunnel: { status: "ready", hostname: "env.t3.example.test" },
      });

      yield* SubscriptionRef.set(state, {
        ...linked,
        tunnel: { ...readyTunnel, connectorToken: "rotated-token" },
      });
      expect(yield* Queue.take(applied)).toBe("rotated-token");

      // Losing Spacetime keeps the working tunnel; the next state is what
      // the connector sees next.
      yield* SubscriptionRef.set(state, { ...linked, connected: false, tunnel: readyTunnel });
      yield* SubscriptionRef.set(state, { ...linked, tunnel: null });
      expect(yield* Queue.take(applied)).toBe(null);
      // A reconnect requests the tunnel again.
      expect(calls).toEqual(["request:3773", "request:3773"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("retries a refused tunnel request when the environment's links change", () =>
    Effect.gen(function* () {
      const { remoteAccess, state, applied, calls } = yield* makeHarness({
        state: linked,
        secrets: desiredSecret,
        refusedRequests: 1,
      });
      yield* Effect.forkScoped(remoteAccess.supervise(3773));

      expect(yield* Queue.take(applied)).toBe(null);
      expect((yield* remoteAccess.linkState).tunnel).toEqual({
        status: "error",
        error: "tunnel limit reached",
      });

      // A signed-in account links, which the module needs for a tunnel: the
      // links change, so the environment asks again.
      yield* SubscriptionRef.set(state, { ...linked });
      expect(yield* Queue.take(applied)).toBe(null);
      expect(calls).toEqual(["request:3773", "request:3773"]);
      expect((yield* remoteAccess.linkState).tunnel).toEqual({ status: "provisioning" });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("asks again for a tunnel that was released, and runs its new token", () =>
    Effect.gen(function* () {
      const { remoteAccess, state, applied, calls } = yield* makeHarness({
        state: { ...linked, tunnel: readyTunnel },
        secrets: desiredSecret,
      });
      yield* Effect.forkScoped(remoteAccess.supervise(3773));
      expect(yield* Queue.take(applied)).toBe("connector-token");

      // `sweep`, or another server shutting down, released it.
      yield* SubscriptionRef.set(state, {
        ...linked,
        tunnel: { ...readyTunnel, ready: false, connectorToken: "", released: true },
      });
      expect(yield* Queue.take(applied)).toBe(null);
      expect(calls).toEqual(["request:3773", "request:3773"]);

      yield* SubscriptionRef.set(state, {
        ...linked,
        tunnel: { ...readyTunnel, connectorToken: "reprovisioned-token" },
      });
      expect(yield* Queue.take(applied)).toBe("reprovisioned-token");
      expect(calls).toEqual(["request:3773", "request:3773"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "replaces a dead tunnel, waiting longer after each replacement that never connects",
    () =>
      Effect.gen(function* () {
        const { remoteAccess, state, applied, calls, reject, setConnection, reported } =
          yield* makeHarness({
            state: { ...linked, tunnel: readyTunnel },
            secrets: desiredSecret,
          });
        yield* Effect.forkScoped(remoteAccess.supervise(3773));
        expect(yield* Queue.take(applied)).toBe("connector-token");

        // Its tunnel was deleted: releasing it makes the environment ask again.
        yield* reject("connector-token");
        expect(yield* Queue.take(applied)).toBe(null);
        expect(calls).toEqual(["request:3773", "release", "request:3773"]);
        yield* SubscriptionRef.set(state, {
          ...linked,
          tunnel: { ...readyTunnel, connectorToken: "new-token" },
        });
        expect(yield* Queue.take(applied)).toBe("new-token");

        // A replaced connector's rejection is stale, and a fresh tunnel may be
        // rejected while Cloudflare propagates it.
        yield* reject("connector-token");
        yield* reject("new-token");
        expect(calls).toEqual(["request:3773", "release", "request:3773"]);

        const replaces = Effect.fnUntraced(function* (connectorToken: string) {
          yield* reject(connectorToken);
          expect(yield* Queue.take(applied)).toBe(null);
          yield* SubscriptionRef.set(state, {
            ...linked,
            tunnel: { ...readyTunnel, connectorToken },
          });
          expect(yield* Queue.take(applied)).toBe(connectorToken);
        });
        const releases = () => calls.filter((call) => call === "release").length;

        yield* TestClock.adjust("2 minutes");
        yield* replaces("new-token");
        expect(releases()).toBe(2);
        // The second replacement doubled the wait to four minutes.
        yield* TestClock.adjust("2 minutes");
        yield* reject("new-token");
        expect(releases()).toBe(2);
        yield* TestClock.adjust("2 minutes");
        yield* replaces("new-token");
        expect(releases()).toBe(3);

        // A connector that connects starts the doubling over.
        expect(yield* Queue.take(reported)).toBe(true);
        yield* setConnection({ state: "connecting", error: null });
        expect(yield* Queue.take(reported)).toBe(false);
        yield* setConnection({ state: "connected", error: null });
        expect(yield* Queue.take(reported)).toBe(true);
        yield* TestClock.adjust("8 minutes");
        yield* replaces("new-token");
        yield* TestClock.adjust("2 minutes");
        yield* replaces("new-token");
        expect(releases()).toBe(5);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("retries cloudflared when the runtime could not restart it on its own", () =>
    Effect.gen(function* () {
      const { remoteAccess, applied, failRestart } = yield* makeHarness({
        state: { ...linked, tunnel: readyTunnel },
        secrets: desiredSecret,
      });
      yield* Effect.forkScoped(remoteAccess.supervise(3773));
      expect(yield* Queue.take(applied)).toBe("connector-token");

      yield* failRestart;
      yield* TestClock.adjust("1 second");
      expect(yield* Queue.take(applied)).toBe("connector-token");
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.size(applied)).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("retries a connector that could not start, backing off", () =>
    Effect.gen(function* () {
      const { remoteAccess, applied } = yield* makeHarness({
        state: { ...linked, tunnel: readyTunnel },
        secrets: desiredSecret,
        failedStarts: 2,
      });
      yield* Effect.forkScoped(remoteAccess.supervise(3773));
      expect(yield* Queue.take(applied)).toBe("connector-token");
      expect((yield* remoteAccess.linkState).tunnel).toEqual({
        status: "error",
        error: "The relay client is not installed.",
        hostname: "env.t3.example.test",
      });

      yield* TestClock.adjust("1 second");
      expect(yield* Queue.take(applied)).toBe("connector-token");
      yield* TestClock.adjust("1999 millis");
      expect(yield* Queue.size(applied)).toBe(0);
      // Installed now: the next try starts it.
      yield* TestClock.adjust("1 millis");
      expect(yield* Queue.take(applied)).toBe("connector-token");
      expect((yield* remoteAccess.linkState).tunnel).toEqual({
        status: "ready",
        hostname: "env.t3.example.test",
      });

      // Started, it is not tried again.
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.size(applied)).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("reports an origin the tunnel cannot reach instead of asking for it", () =>
    Effect.gen(function* () {
      const { remoteAccess, applied, calls } = yield* makeHarness({
        state: linked,
        secrets: desiredSecret,
        host: "192.168.1.20",
      });
      yield* Effect.forkScoped(remoteAccess.supervise(3773));

      expect(yield* Queue.take(applied)).toBe(null);
      expect(calls).toEqual([]);
      expect((yield* remoteAccess.linkState).tunnel).toEqual({
        status: "error",
        error:
          "Remote access needs the server to listen on a loopback address (127.0.0.1, ::1, or localhost) or all interfaces.",
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it("points the tunnel at the loopback host the server listens on", () => {
    expect(RemoteAccess.tunnelOriginHost(undefined)).toBe("127.0.0.1");
    expect(RemoteAccess.tunnelOriginHost("0.0.0.0")).toBe("127.0.0.1");
    expect(RemoteAccess.tunnelOriginHost("[::1]")).toBe("::1");
    expect(RemoteAccess.tunnelOriginHost("localhost")).toBe("localhost");
    expect(RemoteAccess.tunnelOriginHost("192.168.1.20")).toBeNull();
  });

  it.effect("reports a tunnel the module could not provision", () =>
    Effect.gen(function* () {
      const { remoteAccess } = yield* makeHarness({
        state: {
          ...linked,
          tunnel: { ...readyTunnel, ready: false, connectorToken: "", error: "DNS failed" },
        },
        secrets: desiredSecret,
      });

      expect((yield* remoteAccess.linkState).tunnel).toEqual({
        status: "error",
        error: "DNS failed",
        hostname: "env.t3.example.test",
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("asks again when the module deletes its tunnel", () =>
    Effect.gen(function* () {
      const { remoteAccess, state, applied, calls } = yield* makeHarness({
        state: { ...linked, tunnel: readyTunnel },
        secrets: desiredSecret,
      });
      yield* Effect.forkScoped(remoteAccess.supervise(3773));
      expect(yield* Queue.take(applied)).toBe("connector-token");

      // Its account unlinked while another link keeps the machine linked.
      yield* SubscriptionRef.set(state, { ...linked, tunnel: null });
      expect(yield* Queue.take(applied)).toBe(null);
      expect(calls).toEqual(["request:3773", "request:3773"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("runs the connector it last ran when Spacetime is unreachable at startup", () =>
    Effect.gen(function* () {
      const { remoteAccess, applied } = yield* makeHarness({
        state: SpacetimeRelay.OFFLINE_ENVIRONMENT,
        secrets: [
          ...desiredSecret,
          [RemoteAccess.SAVED_CONNECTOR_SECRET, "env.t3.example.test\nsaved-token"],
        ],
      });
      yield* Effect.forkScoped(remoteAccess.supervise(3773));
      expect(yield* Queue.take(applied)).toBe("saved-token");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("reports the saved link and connector while Spacetime is unreachable", () =>
    Effect.gen(function* () {
      const { remoteAccess, applied, setConnection } = yield* makeHarness({
        state: SpacetimeRelay.OFFLINE_ENVIRONMENT,
        secrets: [
          ...desiredSecret,
          [SpacetimeRelay.LINKED_SECRET, "1"],
          [LINKED_ACCOUNT_SECRET, "user_connect"],
          [RemoteAccess.SAVED_CONNECTOR_SECRET, "env.t3.example.test\nsaved-token"],
        ],
      });
      yield* setConnection({ state: "connecting", error: null });
      yield* Effect.forkScoped(remoteAccess.supervise(3773));
      expect(yield* Queue.take(applied)).toBe("saved-token");
      expect(yield* remoteAccess.linkState).toEqual({
        linked: true,
        accountLinked: true,
        remoteAccess: true,
        tunnel: { status: "provisioning", hostname: "env.t3.example.test" },
      });

      yield* setConnection({ state: "connected", error: null });
      expect((yield* remoteAccess.linkState).tunnel).toEqual({
        status: "ready",
        hostname: "env.t3.example.test",
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("saves the running connector and forgets it once remote access is off", () =>
    Effect.gen(function* () {
      const { remoteAccess, applied, values } = yield* makeHarness({
        state: { ...linked, tunnel: readyTunnel },
        secrets: desiredSecret,
      });
      yield* Effect.forkScoped(remoteAccess.supervise(3773));
      expect(yield* Queue.take(applied)).toBe("connector-token");
      const saved = values.get(RemoteAccess.SAVED_CONNECTOR_SECRET);
      expect(saved && new TextDecoder().decode(saved)).toBe("env.t3.example.test\nconnector-token");

      yield* remoteAccess.setEnabled(false);
      expect(yield* Queue.take(applied)).toBe(null);
      expect(values.has(RemoteAccess.SAVED_CONNECTOR_SECRET)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("reports the latest reachability check only while the tunnel is on", () =>
    Effect.gen(function* () {
      const { remoteAccess, state, applied, setReachability } = yield* makeHarness({
        state: linked,
        secrets: desiredSecret,
      });
      yield* Effect.forkScoped(remoteAccess.supervise(3773));
      yield* SubscriptionRef.set(state, { ...linked, tunnel: readyTunnel });
      expect(yield* Queue.take(applied)).toBe("connector-token");
      const reachable = {
        status: "reachable",
        checkedAt: "2026-11-24T00:00:00.000Z",
        readyConnections: 4,
        protocol: "quic",
      } as const;
      setReachability(reachable);
      expect((yield* remoteAccess.linkState).reachability).toEqual(reachable);

      // A check from before the tunnel config was applied says nothing about this tunnel.
      setReachability({
        status: "unreachable",
        checkedAt: "2026-11-24T00:00:00.000Z",
        cause: "not_linked",
        reason: "",
        hint: null,
        fix: "",
      });
      expect((yield* remoteAccess.linkState).reachability).toBeUndefined();

      setReachability(reachable);
      yield* remoteAccess.setEnabled(false);
      expect(yield* Queue.take(applied)).toBe(null);
      expect((yield* remoteAccess.linkState).reachability).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("stays off without a link, and turning it off releases a live tunnel", () =>
    Effect.gen(function* () {
      const { remoteAccess, state, applied, calls, values } = yield* makeHarness({
        state: { ...linked, linked: false },
        secrets: desiredSecret,
      });
      yield* Effect.forkScoped(remoteAccess.supervise(3773));
      expect(yield* Queue.take(applied)).toBe(null);
      expect(calls).toEqual([]);
      expect((yield* remoteAccess.linkState).tunnel).toEqual({ status: "off" });

      yield* SubscriptionRef.set(state, { ...linked, tunnel: readyTunnel });
      expect(yield* Queue.take(applied)).toBe("connector-token");

      const result = yield* remoteAccess.setEnabled(false);
      expect(yield* Queue.take(applied)).toBe(null);
      expect(calls).toEqual(["request:3773", "release:off"]);
      expect(result).toEqual({
        linked: true,
        accountLinked: true,
        remoteAccess: false,
        tunnel: { status: "off" },
      });
      expect(values.has(RemoteAccess.REMOTE_ACCESS_SECRET)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("marks a tunnel a shutdown released as off once remote access is off", () =>
    Effect.gen(function* () {
      const { remoteAccess, applied, calls } = yield* makeHarness({
        state: { ...linked, tunnel: { ...readyTunnel, ready: false, released: true } },
      });
      yield* Effect.forkScoped(remoteAccess.supervise(3773));
      expect(yield* Queue.take(applied)).toBe(null);
      // Off, it no longer counts toward the account's tunnel limit.
      expect(calls).toEqual(["release:off"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("refuses to turn on under a managed policy without T3 Connect", () =>
    Effect.gen(function* () {
      const { remoteAccess, values } = yield* makeHarness({
        state: linked,
        policy: { schemaVersion: 1, organization: "Acme", limits: { connect: false } },
      });
      const refused = yield* remoteAccess.setEnabled(true).pipe(Effect.flip);
      expect(refused.message).toContain("T3 Connect");
      expect(values.has(RemoteAccess.REMOTE_ACCESS_SECRET)).toBe(false);
      // Turning it off stays allowed.
      expect((yield* remoteAccess.setEnabled(false)).remoteAccess).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("refuses to turn on without Spacetime", () =>
    Effect.gen(function* () {
      const { remoteAccess, values } = yield* makeHarness({
        state: SpacetimeRelay.OFFLINE_ENVIRONMENT,
        spacetimeConfigured: false,
      });

      const error = yield* Effect.flip(remoteAccess.setEnabled(true));

      expect(error).toBeInstanceOf(SpacetimeLinkUnavailableError);
      expect(values.has(RemoteAccess.REMOTE_ACCESS_SECRET)).toBe(false);
      expect(yield* remoteAccess.linkState).toEqual({
        linked: false,
        accountLinked: false,
        remoteAccess: false,
        tunnel: { status: "off" },
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("unlink turns remote access off, stops cloudflared, and forgets the links", () =>
    Effect.gen(function* () {
      const { remoteAccess, applied, calls, values } = yield* makeHarness({
        state: { ...linked, tunnel: readyTunnel },
        secrets: desiredSecret,
      });

      yield* remoteAccess.unlink;

      expect(yield* Queue.take(applied)).toBe(null);
      expect(calls).toEqual(["release:off", "forget"]);
      expect(values.has(RemoteAccess.REMOTE_ACCESS_SECRET)).toBe(false);
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("RemoteAccess.releaseOnShutdown", () => {
  const writeLauncherState = (status: "pending" | "committed") =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      yield* Effect.promise(() =>
        writeServiceState(path.join(config.baseDir, "runtime", SERVICE_STATE_FILE), {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "0.0.30",
          update:
            status === "pending"
              ? {
                  id: "update-1",
                  fromVersion: "0.0.30",
                  targetVersion: "0.0.31",
                  dbPath: "/tmp/state.sqlite",
                  status,
                }
              : { id: "update-1", fromVersion: "0.0.30", targetVersion: "0.0.31", status },
        }),
      );
    });

  it.effect("stops cloudflared, then releases the tunnel", () =>
    Effect.gen(function* () {
      const { remoteAccess, applied, calls } = yield* makeHarness({
        state: { ...linked, tunnel: readyTunnel },
        secrets: desiredSecret,
      });

      expect(yield* remoteAccess.releaseOnShutdown).toBe(true);
      expect(yield* Queue.take(applied)).toBe(null);
      expect(calls).toEqual(["release"]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("does not ask for the tunnel again while supervise outlives the release", () =>
    Effect.gen(function* () {
      const { remoteAccess, state, applied, calls } = yield* makeHarness({
        state: { ...linked, tunnel: readyTunnel },
        secrets: desiredSecret,
      });
      yield* Effect.forkScoped(remoteAccess.supervise(3773));
      expect(yield* Queue.take(applied)).toBe("connector-token");

      expect(yield* remoteAccess.releaseOnShutdown).toBe(true);
      expect(yield* Queue.take(applied)).toBe(null);
      // Reconciling a later change is the receipt that the released tunnel
      // was reconciled first.
      yield* SubscriptionRef.set(state, { ...linked, linked: false });
      expect(yield* Queue.take(applied)).toBe(null);
      expect(calls).toEqual(["request:3773", "release"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("has nothing to release without a tunnel", () =>
    Effect.gen(function* () {
      const noTunnel = yield* makeHarness({ state: linked, secrets: desiredSecret });
      const neverConnected = yield* makeHarness({ state: SpacetimeRelay.OFFLINE_ENVIRONMENT });

      expect(yield* noTunnel.remoteAccess.releaseOnShutdown).toBe(false);
      expect(yield* neverConnected.remoteAccess.releaseOnShutdown).toBe(false);
      expect([...noTunnel.calls, ...neverConnected.calls]).toEqual([]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("releases while Spacetime is unreachable or was never reached", () =>
    Effect.gen(function* () {
      const offline = yield* makeHarness({
        state: { ...linked, connected: false, tunnel: readyTunnel },
        secrets: desiredSecret,
      });
      // A launcher trial stopped before activation never connected.
      const neverConnected = yield* makeHarness({
        state: SpacetimeRelay.OFFLINE_ENVIRONMENT,
        secrets: desiredSecret,
      });

      expect(yield* offline.remoteAccess.releaseOnShutdown).toBe(true);
      expect(yield* neverConnected.remoteAccess.releaseOnShutdown).toBe(true);
      expect([...offline.calls, ...neverConnected.calls]).toEqual(["release", "release"]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("keeps the tunnel when shutdown hands off to a pending update", () =>
    Effect.gen(function* () {
      yield* writeLauncherState("pending");
      const { remoteAccess, calls } = yield* makeHarness({
        state: { ...linked, tunnel: readyTunnel },
        secrets: desiredSecret,
      });

      // The launcher restarts a server at once, which picks the same tunnel
      // back up instead of waiting out a new hostname route.
      expect(yield* remoteAccess.releaseOnShutdown).toBe(false);
      expect(calls).toEqual([]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("still releases a pending update when the launcher is stopping", () =>
    Effect.gen(function* () {
      yield* writeLauncherState("pending");
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      yield* fs.writeFileString(path.join(config.baseDir, "runtime", SERVICE_STOP_MARKER_FILE), "");
      const { remoteAccess, calls } = yield* makeHarness({
        state: { ...linked, tunnel: readyTunnel },
        secrets: desiredSecret,
      });

      expect(yield* pendingServiceUpdateExists).toBe(true);
      expect(yield* remoteAccess.releaseOnShutdown).toBe(true);
      expect(calls).toEqual(["release"]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("releases once the recorded update settled", () =>
    Effect.gen(function* () {
      yield* writeLauncherState("committed");
      const { remoteAccess, calls } = yield* makeHarness({
        state: { ...linked, tunnel: readyTunnel },
        secrets: desiredSecret,
      });

      expect(yield* remoteAccess.releaseOnShutdown).toBe(true);
      expect(calls).toEqual(["release"]);
    }).pipe(Effect.provide(testLayer)),
  );

  // Writes the marker the desktop app leaves right before it stops this server
  // to install an update, and returns when it was written.
  const writeDesktopUpdateRestartMarker = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const markerPath = path.join(config.baseDir, "runtime", DESKTOP_UPDATE_RESTART_MARKER_FILE);
    yield* fs.makeDirectory(path.dirname(markerPath), { recursive: true });
    yield* fs.writeFileString(markerPath, "");
    return Option.getOrThrow((yield* fs.stat(markerPath)).mtime).getTime();
  });

  it.effect("keeps the tunnel once when the desktop app restarts for an update", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(yield* writeDesktopUpdateRestartMarker);
      const { remoteAccess, calls } = yield* makeHarness({
        state: { ...linked, tunnel: readyTunnel },
        secrets: desiredSecret,
      });

      expect(yield* remoteAccess.releaseOnShutdown).toBe(false);
      expect(calls).toEqual([]);
      // Shutdown consumed the marker, so a later quit releases the tunnel.
      expect(yield* remoteAccess.releaseOnShutdown).toBe(true);
      expect(calls).toEqual(["release"]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("consumes the desktop update marker even with no tunnel to keep", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(yield* writeDesktopUpdateRestartMarker);
      const idle = yield* makeHarness({ state: linked, secrets: desiredSecret });
      expect(yield* idle.remoteAccess.releaseOnShutdown).toBe(false);

      // The updated server provisions a tunnel, and a quit right away releases it.
      const { remoteAccess, calls } = yield* makeHarness({
        state: { ...linked, tunnel: readyTunnel },
        secrets: desiredSecret,
      });
      expect(yield* remoteAccess.releaseOnShutdown).toBe(true);
      expect(calls).toEqual(["release"]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("releases the tunnel when the desktop update marker is stale", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime((yield* writeDesktopUpdateRestartMarker) + 2 * 60_000);
      const { remoteAccess, calls } = yield* makeHarness({
        state: { ...linked, tunnel: readyTunnel },
        secrets: desiredSecret,
      });

      expect(yield* remoteAccess.releaseOnShutdown).toBe(true);
      expect(calls).toEqual(["release"]);
    }).pipe(Effect.provide(testLayer)),
  );
});
