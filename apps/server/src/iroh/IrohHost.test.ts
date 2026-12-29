// oxlint-disable effecttsgo/node-builtin-import -- The ingress hands sockets to the real Node server.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ServerSettingsError } from "@t3tools/contracts/settings";
import { hostIroh } from "@t3tools/iroh";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as DirectEndpoints from "../environment/DirectEndpoints.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as PreviewTunnel from "../preview/PreviewTunnel.ts";
import * as ServerActivation from "../serverActivation.ts";
import type { PersistedServerRuntimeState } from "../serverRuntimeState.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as IrohHost from "./IrohHost.ts";

const dependencies = Layer.merge(
  ServerSecretStore.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "iroh-host-" })),
  ),
  ServerSettings.layerTest({ enablePreviewTunnel: true }),
).pipe(Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)));

const nextState = (host: IrohHost.IrohHost["Service"], status: IrohHost.State["status"]) =>
  host.changes.pipe(
    Stream.filter((state) => state.status === status),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

/** Moves the test clock until `effect` is done. */
const advancing = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.raceFirst(effect, Effect.forever(TestClock.adjust("1 second")));

it.live("waits for activation, follows settings and reuses the saved identity after shutdown", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const server = NodeHttp.createServer();
    yield* NodeHttpServer.make(() => server, { host: "127.0.0.1", port: 0 });
    const activation = yield* Deferred.make<void>();
    const relays: Array<ReadonlyArray<string>> = [];
    let closed = 0;
    let ingressPort = 0;
    const start = IrohHost.make(server, async (options) => {
      relays.push(options.relayUrls ?? []);
      ingressPort = options.target.port;
      const host = await hostIroh({
        target: options.target,
        secretKey: options.secretKey!,
        offline: true,
      });
      return {
        address: host.address,
        close: async () => {
          await host.close();
          closed++;
        },
      };
    });
    yield* settings.updateSettings({ irohEnabled: true });
    const first = yield* Effect.scoped(
      Effect.gen(function* () {
        const host = yield* start.pipe(
          Effect.provideService(ServerActivation.ServerActivation, Deferred.await(activation)),
        );
        expect(yield* host.state).toEqual({ status: "off" });
        expect(relays).toEqual([]);
        yield* Deferred.succeed(activation, undefined);
        const ready = yield* nextState(host, "ready");
        expect(ready).toEqual({
          status: "ready",
          url: expect.stringMatching(/^iroh:\/\/[a-f0-9]{64}\/$/),
        });
        const tunnel = yield* PreviewTunnel.PreviewTunnel.pipe(
          Effect.provide(PreviewTunnel.layer),
          Effect.provideService(IrohHost.IrohHost, host),
        );
        const bound = server.address();
        if (!bound || typeof bound === "string") return yield* Effect.die("expected TCP");
        for (const [port, servedPort] of [
          [bound.port, ingressPort],
          [ingressPort, bound.port],
        ] as const) {
          const error = yield* Effect.flip(tunnel.connect({ port, servedPort }));
          expect(error._tag).toBe("PreviewTunnelPortRefusedError");
        }
        const changes = yield* Stream.toQueue(host.changes, { capacity: "unbounded" });
        expect(yield* Queue.take(changes)).toEqual(ready);
        yield* settings.updateSettings({ irohRelayUrls: ["https://relay.example/"] });
        expect((yield* Queue.take(changes)).status).toBe("starting");
        expect(yield* Queue.take(changes)).toEqual(ready);
        expect(relays).toEqual([[], ["https://relay.example/"]]);
        expect(closed).toBe(1);
        yield* settings.updateSettings({ enablePreviewTunnel: false });
        yield* settings.updateSettings({ irohEnabled: false });
        yield* nextState(host, "off");
        // An unrelated setting did not restart it.
        expect(relays).toHaveLength(2);
        expect(closed).toBe(2);
        yield* settings.updateSettings({ irohEnabled: true });
        return yield* nextState(host, "ready");
      }),
    );
    expect(closed).toBe(3);
    expect(yield* nextState(yield* start, "ready")).toEqual(first);
  }).pipe(Effect.provide(Layer.merge(ManagedPolicy.layerTest(), dependencies))),
);

it.effect("never binds when remote clients are forbidden", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* settings.updateSettings({ irohEnabled: true });
    let started = false;
    const host = yield* IrohHost.make(NodeHttp.createServer(), () => {
      started = true;
      return Promise.reject(new Error("unexpected bind"));
    });
    expect(yield* nextState(host, "failed")).toEqual({ status: "failed", reason: "policy" });
    expect(started).toBe(false);
  }).pipe(
    Effect.provide(
      Layer.merge(
        ManagedPolicy.layerTest({
          schemaVersion: 1,
          organization: "Example",
          limits: { clients: ["desktop"] },
        }),
        dependencies,
      ),
    ),
  ),
);

it.effect("survives native bind failure and can be switched off", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const host = yield* IrohHost.make(NodeHttp.createServer(), () => Promise.reject(new Error()));
    yield* settings.updateSettings({ irohEnabled: true });
    expect(yield* nextState(host, "failed")).toEqual({ status: "failed", reason: "bind" });
    const updates = yield* Stream.toQueue(host.changes, { capacity: "unbounded" });
    yield* Queue.take(updates);
    yield* settings.updateSettings({ irohRelayUrls: ["https://relay.example/?private=1"] });
    expect(yield* Queue.take(updates)).toEqual({ status: "failed", reason: "settings" });
    yield* settings.updateSettings({ irohEnabled: false });
    yield* nextState(host, "off");
  }).pipe(Effect.provide(Layer.merge(ManagedPolicy.layerTest(), dependencies))),
);

it.effect("switches off during a bind that hangs, and closes the endpoint if it ever arrives", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const started = Promise.withResolvers<void>();
    const bound = Promise.withResolvers<Awaited<ReturnType<typeof hostIroh>>>();
    const closed = Promise.withResolvers<void>();
    const host = yield* IrohHost.make(NodeHttp.createServer(), () => {
      started.resolve();
      return bound.promise;
    });
    yield* settings.updateSettings({ irohEnabled: true });
    yield* Effect.promise(() => started.promise);
    yield* settings.updateSettings({ irohEnabled: false });
    yield* advancing(nextState(host, "off"));
    bound.resolve({
      address: () => ({ endpointId: "a".repeat(64) }),
      close: async () => closed.resolve(),
    });
    yield* Effect.promise(() => closed.promise);
  }).pipe(Effect.provide(Layer.merge(ManagedPolicy.layerTest(), dependencies))),
);

it.effect("never binds again while an earlier bind is still open", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const first = Promise.withResolvers<Awaited<ReturnType<typeof hostIroh>>>();
    const events: Array<string> = [];
    const endpoint = (name: string) => ({
      address: () => ({ endpointId: "a".repeat(64) }),
      close: async () => void events.push(`close ${name}`),
    });
    const host = yield* IrohHost.make(NodeHttp.createServer(), () => {
      events.push("bind");
      return events.length === 1 ? first.promise : Promise.resolve(endpoint("second"));
    });
    yield* settings.updateSettings({ irohEnabled: true });
    yield* advancing(nextState(host, "failed"));
    // Several retries later it still waits for the first one.
    for (let minute = 0; minute < 5; minute++) yield* TestClock.adjust("1 minute");
    expect(events).toEqual(["bind"]);
    first.resolve(endpoint("first"));
    yield* advancing(nextState(host, "ready"));
    expect(events).toEqual(["bind", "close first", "bind"]);
  }).pipe(Effect.provide(Layer.merge(ManagedPolicy.layerTest(), dependencies))),
);

it.effect("stops while the settings cannot be read, and comes back", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* settings.updateSettings({ irohEnabled: true });
    let readable = true;
    let closed = 0;
    const host = yield* IrohHost.make(NodeHttp.createServer(), async () => ({
      address: () => ({ endpointId: "a".repeat(64) }),
      close: async () => {
        closed += 1;
      },
    })).pipe(
      Effect.provideService(ServerSettings.ServerSettingsService, {
        ...settings,
        getSettings: Effect.suspend(() =>
          readable
            ? settings.getSettings
            : Effect.fail(
                new ServerSettingsError({
                  settingsPath: "settings.json",
                  operation: "read-file",
                  cause: new Error("EIO"),
                }),
              ),
        ),
      }),
    );
    yield* advancing(nextState(host, "ready"));
    readable = false;
    expect(yield* advancing(nextState(host, "failed"))).toEqual({
      status: "failed",
      reason: "settings",
    });
    expect(closed).toBe(1);
    readable = true;
    yield* advancing(nextState(host, "ready"));
  }).pipe(Effect.provide(Layer.merge(ManagedPolicy.layerTest(), dependencies))),
);

it.effect("refreshes iroh and why it failed alongside settled LAN endpoints", () =>
  Effect.gen(function* () {
    const url = `iroh://${"b".repeat(64)}/`;
    const lan = { kind: "lan" as const, httpBaseUrl: "http://192.168.1.2:3773/" };
    const iroh = { kind: "iroh" as const, httpBaseUrl: url };
    const discovery = yield* DirectEndpoints.startDiscovery({
      resolve: () => Effect.succeed([lan, iroh]),
      resolveAvailable: () => Effect.succeed([lan, iroh]),
      subscribeChanges: Effect.succeed(Stream.empty),
      irohStates: Stream.make<Array<IrohHost.State>>(
        { status: "failed", reason: "bind" },
        { status: "ready", url },
        { status: "failed", reason: "policy" },
      ),
    });
    expect(yield* discovery.initial).toEqual([lan, iroh]);
    expect(yield* Stream.runCollect(discovery.updates)).toEqual([
      { directEndpoints: [lan], irohFailure: "start" },
      { directEndpoints: [lan, iroh], irohFailure: null },
      { directEndpoints: [lan], irohFailure: null },
    ]);
  }),
);

it.effect("publishes each route without dropping the other", () =>
  Effect.gen(function* () {
    const tunnel = { pid: 12, hostname: "box.example", unreachable: false };
    const tunnels = yield* SubscriptionRef.make<typeof tunnel | null>(null);
    const urls = yield* SubscriptionRef.make<string | null>(null);
    const state: PersistedServerRuntimeState = {
      version: 1,
      pid: 1,
      port: 3773,
      origin: "http://127.0.0.1:3773",
      startedAt: "2026-01-01T00:00:00Z",
    };
    const updates = yield* IrohHost.runtimeStates(
      state,
      SubscriptionRef.changes(tunnels),
      SubscriptionRef.changes(urls),
    ).pipe(Stream.toQueue({ capacity: "unbounded" }));
    const irohUrl = `iroh://${"a".repeat(64)}/`;
    expect(yield* Queue.take(updates)).toEqual(state);
    yield* SubscriptionRef.set(urls, irohUrl);
    expect(yield* Queue.take(updates)).toEqual({ ...state, irohUrl });
    yield* SubscriptionRef.set(tunnels, tunnel);
    expect(yield* Queue.take(updates)).toEqual({ ...state, connectTunnel: tunnel, irohUrl });
    yield* SubscriptionRef.set(urls, null);
    expect(yield* Queue.take(updates)).toStrictEqual({ ...state, connectTunnel: tunnel });
  }),
);
