import * as NodeEvents from "node:events";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import { Y3_CONNECT_PATHS } from "@t3tools/contracts/y3Connect";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { DesktopEnvironment } from "../app/DesktopEnvironment.ts";
import * as DesktopManagedPolicy from "../app/DesktopManagedPolicy.ts";
import { ElectronSafeStorage } from "../electron/ElectronSafeStorage.ts";
import type { DesktopBackendStartConfig } from "./DesktopBackendManager.ts";
import { DesktopBackendPool, type DesktopBackendInstance } from "./DesktopBackendPool.ts";
import * as DesktopY3Connect from "./DesktopY3Connect.ts";

const openConnector = vi.hoisted(() => vi.fn());
vi.mock("@t3tools/shared/y3ConnectConnector", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/shared/y3ConnectConnector")>()),
  openConnector,
}));

class TestSocket extends NodeEvents.EventEmitter {
  readonly OPEN = 1;
  readonly CLOSED = 3;
  readyState = 0;

  constructor() {
    super();
    queueMicrotask(() => {
      if (this.readyState === this.CLOSED) return;
      this.readyState = this.OPEN;
      this.emit("open");
    });
  }

  terminate() {
    this.readyState = this.CLOSED;
    this.emit("close");
  }
}

const environmentId = EnvironmentId.make("primary");
const serverOrigin = "https://gateway.example.com";
const bind = { action: "bind", serverOrigin, bindingCode: "a".repeat(32) } as const;

const setup = (scoped = false) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stateDir = yield* fs.makeTempDirectoryScoped();
    const sockets: TestSocket[] = [];
    const routeId = "work";
    const publicBaseUrl = scoped ? `${serverOrigin}/e/${routeId}` : serverOrigin;
    const proxySecret = "c".repeat(64);
    openConnector.mockClear();
    openConnector.mockImplementation(() => {
      const socket = new TestSocket();
      sockets.push(socket);
      return socket;
    });
    const requests: string[] = [];
    const gateway = { environmentId, beforeVerify: Effect.void };
    const storage = { available: true };
    const http = HttpClient.make((request) =>
      (request.url === `${publicBaseUrl}/.well-known/t3/environment`
        ? Effect.suspend(() => gateway.beforeVerify)
        : Effect.void
      ).pipe(
        Effect.andThen(
          Effect.sync(() => {
            requests.push(request.url);
            const url = new URL(request.url);
            const id = url.origin === serverOrigin ? gateway.environmentId : environmentId;
            const data =
              url.pathname === Y3_CONNECT_PATHS.descriptor
                ? { service: "y3-connect", version: 1 }
                : url.pathname === Y3_CONNECT_PATHS.bind
                  ? { environmentId, ...(scoped ? { routeId, publicBaseUrl } : {}) }
                  : {
                      environmentId: id,
                      label: "Local",
                      platform: { os: "darwin", arch: "arm64" },
                      serverVersion: "1.0.0",
                      capabilities: {},
                    };
            return HttpClientResponse.fromWeb(request, Response.json(data));
          }),
        ),
      ),
    );
    const config = {
      executablePath: process.execPath,
      args: [],
      entryPath: "server/bin.mjs",
      cwd: stateDir,
      env: { T3CODE_Y3_CONNECT_PROXY_SECRET: proxySecret },
      bootstrap: {
        mode: "desktop",
        noBrowser: true,
        port: 3773,
        t3Home: stateDir,
        host: "127.0.0.1",
        desktopBootstrapToken: "token",
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      },
      bootstrapDelivery: "fd3",
      extendEnv: true,
      httpBaseUrl: new URL("http://127.0.0.1:3773"),
      captureOutput: false,
      preflightFailure: Option.none(),
    } satisfies DesktopBackendStartConfig;
    const dependencies = Layer.mergeAll(
      Layer.succeed(DesktopEnvironment, { stateDir } as DesktopEnvironment["Service"]),
      DesktopManagedPolicy.layerTest(),
      Layer.mock(DesktopBackendPool, {
        primary: Effect.succeed({
          currentConfig: Effect.succeedSome<DesktopBackendStartConfig>(config),
        } as DesktopBackendInstance),
      }),
      Layer.succeed(ElectronSafeStorage, {
        isEncryptionAvailable: Effect.sync(() => storage.available),
        selectedStorageBackend: Effect.succeedNone,
        encryptString: (value) => Effect.succeed(Buffer.from(value).reverse()),
        decryptString: (value) => Effect.succeed(Buffer.from(value).reverse().toString()),
      }),
      Layer.succeed(HttpClient.HttpClient, http),
    );
    const layer = DesktopY3Connect.layer.pipe(Layer.provide(dependencies));
    return { sockets, requests, gateway, storage, layer, publicBaseUrl, routeId, proxySecret };
  });

it.effect(
  "binds and verifies the routed environment, then disables and re-enables without another code",
  () =>
    Effect.gen(function* () {
      const { layer, sockets, requests, storage, publicBaseUrl, routeId, proxySecret } =
        yield* setup(true);
      const program = Effect.gen(function* () {
        const service = yield* DesktopY3Connect.DesktopY3Connect;
        assert.deepInclude(yield* service.getState, { enabled: false, serverOrigin: null });
        const result = yield* service.change(bind);
        assert.isTrue(result.ok, JSON.stringify(result));
        assert.deepInclude(yield* service.getState, {
          enabled: true,
          online: true,
          serverOrigin,
          publicBaseUrl,
          routeId,
        });
        assert.include(requests, `${publicBaseUrl}/.well-known/t3/environment`);
        assert.deepInclude(openConnector.mock.calls[0]?.[0], {
          proxySecret,
          expectedPublicBaseUrl: publicBaseUrl,
        });
        storage.available = false;
        assert.deepEqual(yield* service.change({ action: "disable" }), {
          ok: false,
          problem: "storage",
        });
        assert.equal(sockets[0]?.readyState, 3);
        storage.available = true;
        assert.isTrue((yield* service.change({ action: "enable" })).ok);
        assert.deepInclude(yield* service.getState, { enabled: true, online: true, problem: null });
        assert.isTrue((yield* service.change({ action: "enable" })).ok);
        assert.lengthOf(sockets, 2);
        assert.isTrue((yield* service.change({ action: "disable" })).ok);
        assert.deepInclude(yield* service.getState, {
          enabled: false,
          online: false,
          serverOrigin,
        });
        assert.equal(sockets[1]?.readyState, 3);
      });
      yield* program.pipe(Effect.provide(layer));
      yield* Effect.gen(function* () {
        const service = yield* DesktopY3Connect.DesktopY3Connect;
        yield* service.restore;
        assert.deepInclude(yield* service.getState, {
          enabled: false,
          online: false,
          serverOrigin,
          publicBaseUrl,
          routeId,
        });
        assert.isTrue((yield* service.change({ action: "enable" })).ok);
        assert.deepInclude(yield* service.getState, { enabled: true, online: true, serverOrigin });
        assert.lengthOf(sockets, 3);
        assert.lengthOf(
          requests.filter((url) => url.endsWith(Y3_CONNECT_PATHS.bind)),
          1,
        );
        yield* Effect.sync(() => sockets[2]?.terminate());
        yield* TestClock.adjust(0);
        assert.deepInclude(yield* service.getState, { enabled: true, online: false });
        yield* TestClock.adjust("5 seconds");
        assert.deepInclude(yield* service.getState, { enabled: true, online: true });
        assert.lengthOf(sockets, 4);
      }).pipe(Effect.provide(layer));
      assert.equal(sockets[3]?.readyState, 3);
    }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
);

it.effect("stops the connector when enable is interrupted before verification", () =>
  Effect.gen(function* () {
    const { layer, sockets, gateway } = yield* setup();
    const verifying = yield* Deferred.make<void>();
    gateway.beforeVerify = Deferred.succeed(verifying, undefined).pipe(
      Effect.andThen(Effect.never),
    );
    yield* Effect.gen(function* () {
      const service = yield* DesktopY3Connect.DesktopY3Connect;
      const enabling = yield* Effect.forkChild(service.change(bind));
      yield* Deferred.await(verifying);
      yield* Fiber.interrupt(enabling);
      assert.equal(sockets[0]?.readyState, 3);
      assert.deepInclude(yield* service.getState, { enabled: false, online: false, serverOrigin });
      yield* TestClock.adjust("5 seconds");
      assert.lengthOf(sockets, 1);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
);

it.effect("rejects an unverified route and keeps the binding for a later retry", () =>
  Effect.gen(function* () {
    const { layer, sockets, gateway } = yield* setup();
    yield* Effect.gen(function* () {
      const service = yield* DesktopY3Connect.DesktopY3Connect;
      const insecure = yield* service.change({ ...bind, serverOrigin: "http://localhost:17890" });
      assert.deepEqual(insecure, { ok: false, problem: "origin" });
      assert.isEmpty(sockets);
      gateway.environmentId = EnvironmentId.make("different-host");
      const result = yield* service.change(bind);
      assert.deepEqual(result, { ok: false, problem: "environment" });
      assert.equal(sockets[0]?.readyState, 3);
      assert.deepInclude(yield* service.getState, { enabled: false, online: false, serverOrigin });
      gateway.environmentId = environmentId;
      assert.isTrue((yield* service.change({ action: "enable" })).ok);
      assert.deepInclude(yield* service.getState, { publicBaseUrl: serverOrigin });
      assert.notProperty(yield* service.getState, "routeId");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
);
