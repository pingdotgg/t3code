import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as NodeOS from "node:os";
import { vi } from "vite-plus/test";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopShellEnvironment from "./DesktopShellEnvironment.ts";

vi.mock("node:os", { spy: true });

const decodeCache = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ environment: Schema.Struct({ PATH: Schema.String }) })),
);

const makeProcess = (output: string, exitCode: number) => {
  const stdout = output ? Stream.make(new TextEncoder().encode(output)) : Stream.empty;
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout,
    stderr: Stream.empty,
    all: stdout,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(exitCode) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

// A Linux user whose fish login shell always fails while the /bin/bash fallback answers `fallbackPath`.
const launch = <A>(
  stateDir: string,
  fallbackPath: () => string | undefined,
  use: (service: DesktopShellEnvironment.DesktopShellEnvironment["Service"]) => Effect.Effect<A>,
) =>
  Effect.gen(function* () {
    const env: NodeJS.ProcessEnv = { SHELL: "/usr/bin/fish", PATH: "/usr/bin" };
    const previous = process.env;
    process.env = env;
    // Keep the account's real login shell, which may be /bin/bash, out of the candidates.
    const userInfo = vi
      .spyOn(NodeOS, "userInfo")
      .mockReturnValue({ ...NodeOS.userInfo(), shell: null });
    const spawner = ChildProcessSpawner.make((command) => {
      const isFallback = command._tag === "StandardCommand" && command.command === "/bin/bash";
      const value = isFallback ? fallbackPath() : undefined;
      return Effect.succeed(
        value === undefined
          ? makeProcess("", 7)
          : makeProcess(`__T3CODE_ENV_PATH_START__\n${value}\n__T3CODE_ENV_PATH_END__`, 0),
      );
    });
    const layer = DesktopShellEnvironment.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(
            DesktopEnvironment.DesktopEnvironment,
            DesktopEnvironment.DesktopEnvironment.of({
              platform: "linux",
              stateDir,
              homeDirectory: "/test-home",
            } as DesktopEnvironment.DesktopEnvironment["Service"]),
          ),
          NodeServices.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
    );
    yield* DesktopShellEnvironment.DesktopShellEnvironment.pipe(
      Effect.flatMap(use),
      Effect.provide(layer),
      Effect.ensuring(
        Effect.sync(() => {
          process.env = previous;
          userInfo.mockRestore();
        }),
      ),
      Effect.provide(Logger.layer([])),
    );
    return env;
  });

describe("DesktopShellEnvironment fallback answers", () => {
  it.effect("a fallback that answers only on retry still updates a launcher-only PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let fallbackPath: string | undefined;
      const env = yield* launch(
        yield* fs.makeTempDirectoryScoped(),
        () => fallbackPath,
        (service) =>
          Effect.gen(function* () {
            assert.isFalse(yield* service.awaitDiscovery);
            const published = yield* service.updates.pipe(
              Stream.filter((snapshot) => snapshot.environment.PATH === "/bash/bin:/usr/bin"),
              Stream.runHead,
              Effect.forkChild({ startImmediately: true }),
            );
            fallbackPath = "/bash/bin";
            yield* TestClock.adjust("30 seconds");
            assert.isTrue(Option.isSome(yield* Fiber.join(published)));
          }),
      );
      assert.equal(env.PATH, "/bash/bin:/usr/bin");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "caches a fallback answer when nothing trusted is cached, and lets the next replace it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const cachePath = `${stateDir}/shell-environment-cache.json`;
        const readCachedPath = fs.readFileString(cachePath).pipe(
          Effect.flatMap(decodeCache),
          Effect.map((cache) => cache.environment.PATH),
        );

        yield* launch(
          stateDir,
          () => "/bash/bin",
          (service) => service.awaitDiscovery,
        );
        assert.equal(yield* readCachedPath, "/bash/bin:/usr/bin");

        const env = yield* launch(
          stateDir,
          () => "/bash2/bin",
          (service) => service.awaitDiscovery,
        );
        assert.equal(env.PATH, "/bash2/bin:/usr/bin");
        assert.equal(yield* readCachedPath, "/bash2/bin:/usr/bin");
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
