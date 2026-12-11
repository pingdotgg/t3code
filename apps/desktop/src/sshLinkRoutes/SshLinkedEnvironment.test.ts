import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  type DesktopSshEnvironmentBootstrap,
  type DesktopSshEnvironmentEnsureOptions,
  type DesktopSshEnvironmentTarget,
} from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import { SshCommandError } from "@t3tools/ssh/errors";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientError } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";
import * as SshLinkedEnvironment from "./SshLinkedEnvironment.ts";
import * as SshLinkRoutes from "./SshLinkRoutes.ts";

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

const sshFailure = new SshCommandError({
  message: "ssh exited",
  command: ["ssh"],
  exitCode: 255,
  stderr: "",
});

interface InnerBehaviour {
  readonly ensure?: "succeeds" | "fails";
  readonly disconnect?: "succeeds" | "fails";
  readonly closeAll?: "succeeds" | "dies";
}

const makeHarness = Effect.fn("makeHarness")(function* (behaviour: InnerBehaviour = {}) {
  const spawns = yield* Queue.unbounded<Deferred.Deferred<void>>();
  let spawned = 0;
  const ensureOptions: Array<DesktopSshEnvironmentEnsureOptions | undefined> = [];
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

  const inner = Layer.mock(DesktopSshEnvironment.DesktopSshEnvironment, {
    ensureEnvironment: (_target, options) => {
      ensureOptions.push(options);
      return behaviour.ensure === "fails" ? Effect.fail(sshFailure) : Effect.succeed(BOOTSTRAP);
    },
    disconnectEnvironment: () =>
      behaviour.disconnect === "fails" ? Effect.fail(sshFailure) : Effect.void,
    closeAllTunnels:
      behaviour.closeAll === "dies" ? Effect.die("tunnel teardown crashed") : Effect.void,
    revalidateTunnels: Effect.void,
  });

  const routeDependencies = Layer.mergeAll(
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
    layer: SshLinkedEnvironment.layerDecorated.pipe(
      Layer.provide(Layer.mergeAll(inner, routeDependencies)),
    ),
    spawns,
    ensureOptions,
    spawnedCount: () => spawned,
  };
});

const withDecorated = <A, E>(
  behaviour: InnerBehaviour,
  use: (input: {
    readonly ssh: DesktopSshEnvironment.DesktopSshEnvironment["Service"];
    readonly routes: SshLinkRoutes.SshLinkRoutes["Service"];
    readonly harness: Effect.Success<ReturnType<typeof makeHarness>>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const harness = yield* makeHarness(behaviour);
    return yield* Effect.gen(function* () {
      const ssh = yield* DesktopSshEnvironment.DesktopSshEnvironment;
      const routes = yield* SshLinkRoutes.SshLinkRoutes;
      return yield* use({ ssh, routes, harness });
    }).pipe(Effect.provide(harness.layer));
  });

describe("SshLinkedEnvironment", () => {
  it.effect("starts a route after a successful ensureEnvironment", () =>
    withDecorated({}, ({ ssh, harness }) =>
      Effect.gen(function* () {
        assert.deepEqual(yield* ssh.ensureEnvironment(TARGET), BOOTSTRAP);
        const killed = yield* Queue.take(harness.spawns);
        assert.isFalse(yield* Deferred.isDone(killed));
      }),
    ),
  );

  it.effect("passes the expected environment id on to the tunnel service", () =>
    withDecorated({}, ({ ssh, harness }) =>
      Effect.gen(function* () {
        yield* ssh.ensureEnvironment(TARGET, {
          expectedEnvironmentId: EnvironmentId.make("environment-of-this-home"),
        });
        assert.deepEqual(harness.ensureOptions, [
          { expectedEnvironmentId: EnvironmentId.make("environment-of-this-home") },
        ]);
      }),
    ),
  );

  it.effect("wants no route after a failed ensureEnvironment", () =>
    withDecorated({ ensure: "fails" }, ({ ssh, routes, harness }) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(ssh.ensureEnvironment(TARGET));
        assert.equal(error, sshFailure);
        // Disabling lists every wanted target, so an empty list proves none was recorded.
        const state = yield* routes.setEnabled(false);
        assert.deepEqual(state.routes, []);
        assert.equal(harness.spawnedCount(), 0);
      }),
    ),
  );

  it.effect.each(["succeeds", "fails"] as const)(
    "stops the route when disconnectEnvironment %s",
    (disconnect) =>
      withDecorated({ disconnect }, ({ ssh, routes, harness }) =>
        Effect.gen(function* () {
          yield* ssh.ensureEnvironment(TARGET);
          const killed = yield* Queue.take(harness.spawns);
          const exit = yield* Effect.exit(ssh.disconnectEnvironment(TARGET));
          assert.equal(Exit.isFailure(exit), disconnect === "fails");
          assert.isTrue(yield* Deferred.isDone(killed));
          assert.deepEqual((yield* routes.state).routes, []);
        }),
      ),
  );

  it.effect.each(["succeeds", "dies"] as const)(
    "stops every route when closeAllTunnels %s",
    (closeAll) =>
      withDecorated({ closeAll }, ({ ssh, routes, harness }) =>
        Effect.gen(function* () {
          yield* ssh.ensureEnvironment(TARGET);
          const killed = yield* Queue.take(harness.spawns);
          const exit = yield* Effect.exit(ssh.closeAllTunnels);
          assert.equal(Exit.isFailure(exit), closeAll === "dies");
          assert.isTrue(yield* Deferred.isDone(killed));
          assert.deepEqual((yield* routes.state).routes, []);
        }),
      ),
  );
});
