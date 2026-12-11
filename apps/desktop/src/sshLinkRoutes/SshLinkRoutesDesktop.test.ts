import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import type {
  DesktopSshEnvironmentBootstrap,
  DesktopSshEnvironmentTarget,
  SshLinkRoutesState,
} from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import { targetConnectionKey } from "@t3tools/ssh/command";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientError } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import type * as Electron from "electron";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";
import * as DesktopSshPasswordPrompts from "../ssh/DesktopSshPasswordPrompts.ts";
import { SSH_LINK_ROUTES_STATE_CHANNEL } from "./ipc.ts";
import * as SshLinkRoutes from "./SshLinkRoutes.ts";
import * as SshLinkRoutesDesktop from "./SshLinkRoutesDesktop.ts";

const TARGET: DesktopSshEnvironmentTarget = {
  alias: "devbox",
  hostname: "devbox.internal",
  username: "julius",
  port: null,
};

const BOOTSTRAP: DesktopSshEnvironmentBootstrap = {
  target: TARGET,
  httpBaseUrl: "http://127.0.0.1:41773/",
  wsBaseUrl: "ws://127.0.0.1:41773/",
  pairingToken: null,
  remotePort: 3773,
};

const PASSWORD_PROMPTS = DesktopSshPasswordPrompts.DesktopSshPasswordPrompts.of({
  request: () => Effect.succeed("from-the-inner-layer"),
  resolve: () => Effect.void,
});

const makeHarness = Effect.fn("makeHarness")(function* () {
  const spawns = yield* Queue.unbounded<Deferred.Deferred<void>>();
  const pushes = yield* Queue.unbounded<SshLinkRoutesState>();
  let spawned = 0;

  const spawner = ChildProcessSpawner.make(() =>
    Effect.gen(function* () {
      spawned += 1;
      const killed = yield* Deferred.make<void>();
      const exitCode = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      yield* Queue.offer(spawns, killed);
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1_000 + spawned),
        stdout: Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        exitCode: Deferred.await(exitCode),
        exitStatus: Effect.map(Deferred.await(exitCode), (code) => ({ _tag: "Exited", code })),
        isRunning: Deferred.isDone(exitCode).pipe(Effect.map((done) => !done)),
        kill: () =>
          Deferred.succeed(killed, undefined).pipe(
            Effect.andThen(Deferred.succeed(exitCode, ChildProcessSpawner.ExitCode(143))),
            Effect.asVoid,
          ),
        stdin: Sink.drain,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );

  const mainWindow = {
    webContents: {
      send: (channel: string, state: SshLinkRoutesState) => {
        if (channel === SSH_LINK_ROUTES_STATE_CHANNEL) Queue.offerUnsafe(pushes, state);
      },
    },
  } as unknown as Electron.BrowserWindow;

  const inner = Layer.mergeAll(
    Layer.mock(DesktopSshEnvironment.DesktopSshEnvironment, {
      ensureEnvironment: () => Effect.succeed(BOOTSTRAP),
      disconnectEnvironment: () => Effect.void,
      closeAllTunnels: Effect.void,
      revalidateTunnels: Effect.void,
    }),
    Layer.succeed(DesktopSshPasswordPrompts.DesktopSshPasswordPrompts, PASSWORD_PROMPTS),
  );

  const dependencies = Layer.mergeAll(
    FileSystem.layerNoop({
      writeFileString: () => Effect.void,
      rename: () => Effect.void,
      makeDirectory: () => Effect.void,
      makeTempDirectoryScoped: () => Effect.succeed("/tmp/t3-ssh-test"),
      remove: () => Effect.void,
    }),
    Path.layer,
    NodeCrypto.layer,
    Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, description: "refused" }),
          }),
        ),
      ),
    ),
    Layer.succeed(
      NetService.NetService,
      NetService.NetService.of({
        canListenOnHost: () => Effect.succeed(true),
        probeListenOnHost: () => Effect.succeed(true),
        isPortAvailableOnLoopback: () => Effect.succeed(true),
        hasListenerOnHost: () => Effect.succeed(false),
        reserveLoopbackPort: () => Effect.succeed(41_773),
        findAvailablePort: (preferred) => Effect.succeed(preferred),
      }),
    ),
    DesktopAppSettings.layerTest(),
    Layer.mock(DesktopServerExposure.DesktopServerExposure, {
      backendConfig: Effect.succeed({
        port: 13_773,
        bindHost: "127.0.0.1",
        httpBaseUrl: new URL("http://127.0.0.1:13773"),
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      }),
    }),
    Layer.mock(ElectronWindow.ElectronWindow, {
      main: Effect.succeedSome(mainWindow),
    }),
    DesktopEnvironment.layer({
      dirname: "/repo/apps/desktop/src",
      homeDirectory: "/home/julius",
      platform: "darwin",
      processArch: "arm64",
      appVersion: "1.2.3",
      appPath: "/repo",
      isPackaged: true,
      resourcesPath: "/missing/resources",
      runningUnderArm64Translation: false,
    }).pipe(
      Layer.provide(
        Layer.mergeAll(Path.layer, DesktopConfig.layerTest({ T3CODE_HOME: "/rucode-home" })),
      ),
    ),
  );

  return {
    layer: SshLinkRoutesDesktop.layer(inner).pipe(Layer.provide(dependencies)),
    spawns,
    pushes,
  };
});

describe("SshLinkRoutesDesktop.layer", () => {
  it.effect(
    "routes through the decorated environment into the one service the publisher pushes",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* Effect.gen(function* () {
          const ssh = yield* DesktopSshEnvironment.DesktopSshEnvironment;
          const routes = yield* SshLinkRoutes.SshLinkRoutes;

          yield* ssh.ensureEnvironment(TARGET);
          const killed = yield* Queue.take(harness.spawns);
          assert.isFalse(yield* Deferred.isDone(killed));

          const key = targetConnectionKey(TARGET);
          assert.equal(
            (yield* routes.state).routes.find((route) => route.key === key)?.status,
            "starting",
          );
          const pushed = yield* Stream.fromQueue(harness.pushes).pipe(
            Stream.filter((state) => state.routes.some((route) => route.key === key)),
            Stream.runHead,
          );
          assert.isTrue(Option.isSome(pushed));
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("keeps the inner layer's other services available", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const prompts = yield* DesktopSshPasswordPrompts.DesktopSshPasswordPrompts.pipe(
        Effect.provide(harness.layer),
      );
      assert.strictEqual(prompts, PASSWORD_PROMPTS);
    }),
  );
});
