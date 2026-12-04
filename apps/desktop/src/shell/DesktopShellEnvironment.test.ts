// @effect-diagnostics nodeBuiltinImport:off -- The process fixture runs real shell commands with isolated config files.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as NodeOS from "node:os";
import { vi } from "vite-plus/test";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopShellEnvironment from "./DesktopShellEnvironment.ts";

vi.mock("node:os", { spy: true });

const textEncoder = new TextEncoder();
const cacheCodec = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Number,
    key: Schema.String,
    environment: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  }),
);
const encodeCache = Schema.encodeSync(cacheCodec);
const decodeCache = Schema.decodeUnknownEffect(cacheCodec);

function envOutput(values: Readonly<Record<string, string>>): string {
  return Object.entries(values)
    .flatMap(([name, value]) => [
      `__T3CODE_ENV_${name}_START__`,
      value,
      `__T3CODE_ENV_${name}_END__`,
    ])
    .join("\n");
}

function makeProcess(output: string, exitCode = 0): ChildProcessSpawner.ChildProcessHandle {
  const stdout = output.length === 0 ? Stream.empty : Stream.make(textEncoder.encode(output));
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
}

function makeSlowProcess(
  output: string,
  delay: Duration.Input,
): ChildProcessSpawner.ChildProcessHandle {
  const stdout = Stream.fromEffect(Effect.as(Effect.sleep(delay), textEncoder.encode(output)));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(125),
    stdout,
    stderr: Stream.empty,
    all: stdout,
    exitCode: Effect.as(Effect.sleep(delay), ChildProcessSpawner.ExitCode(0)),
    exitStatus: Effect.as(Effect.sleep(delay), {
      _tag: "Exited",
      code: ChildProcessSpawner.ExitCode(0),
    }),
    isRunning: Effect.succeed(true),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
}

function makeHungProcess(): ChildProcessSpawner.ChildProcessHandle {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(124),
    stdout: Stream.never,
    stderr: Stream.never,
    all: Stream.never,
    exitCode: Effect.never,
    exitStatus: Effect.never,
    isRunning: Effect.succeed(true),
    kill: () => Effect.never,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
}

function withProcessEnv<A, E, R>(
  env: NodeJS.ProcessEnv,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = process.env;
      process.env = env;
      return previous;
    }),
    () => effect,
    (previous) =>
      Effect.sync(() => {
        process.env = previous;
      }),
  );
}

function runShellEnvironment(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly userShell?: string;
  readonly stateDir?: string;
  readonly use?: (
    service: DesktopShellEnvironment.DesktopShellEnvironment["Service"],
  ) => Effect.Effect<boolean, never, import("effect/Scope").Scope>;
  readonly handler: (
    command: ChildProcess.Command,
  ) => string | { output: string; exitCode: number };
  readonly failure?: PlatformError.PlatformError;
  readonly processSpawner?: ChildProcessSpawner.ChildProcessSpawner["Service"];
}) {
  const layerEnvironment = Layer.effect(
    DesktopEnvironment.DesktopEnvironment,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = input.stateDir ?? (yield* fs.makeTempDirectoryScoped());
      return DesktopEnvironment.DesktopEnvironment.of({
        platform: input.platform,
        stateDir,
        homeDirectory: "/test-home",
      } as DesktopEnvironment.DesktopEnvironment["Service"]);
    }),
  ).pipe(Layer.provide(NodeServices.layer));
  const layerSpawner = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      if (input.processSpawner) return input.processSpawner.spawn(command);
      if (input.failure !== undefined) return Effect.fail(input.failure);
      const result = input.handler(command);
      return Effect.succeed(
        typeof result === "string"
          ? makeProcess(result)
          : makeProcess(result.output, result.exitCode),
      );
    }),
  );

  const program = Effect.gen(function* () {
    const shellEnvironment = yield* DesktopShellEnvironment.DesktopShellEnvironment;
    if (input.use) return yield* input.use(shellEnvironment);
    const prepared = yield* shellEnvironment.awaitDiscovery;
    assert.equal(yield* shellEnvironment.awaitDiscovery, prepared);
    return prepared;
  }).pipe(
    Effect.provide(
      DesktopShellEnvironment.layer.pipe(
        Layer.provide(Layer.mergeAll(layerEnvironment, NodeServices.layer, layerSpawner)),
      ),
    ),
  );

  return Effect.acquireUseRelease(
    Effect.sync(() =>
      vi.spyOn(NodeOS, "userInfo").mockReturnValue({
        ...NodeOS.userInfo(),
        shell: input.userShell ?? null,
      }),
    ),
    () => withProcessEnv(input.env, program),
    (spy) => Effect.sync(() => spy.mockRestore()),
  );
}

describe("DesktopShellEnvironment", () => {
  it.effect.each([
    { platform: "linux" as const, runtime: { APPDIR: "/opt/t3.AppDir/" }, scrub: true },
    { platform: "linux" as const, runtime: { APPIMAGE: "/opt/T3.AppImage" }, scrub: true },
    { platform: "linux" as const, runtime: {}, scrub: false },
    { platform: "darwin" as const, runtime: { APPDIR: "/opt/t3.AppDir/" }, scrub: false },
  ])(
    "keeps AppImage mounts out of cached and discovered PATH: %j",
    ({ platform, runtime, scrub }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const cachePath = `${stateDir}/shell-environment-cache.json`;
        const inheritedPath =
          "/tmp/.mount_T3-Codold123/usr/bin:/launcher/bin:/opt/t3.AppDir/usr/bin";
        const cachedPath = "/cached/bin:/tmp/.mount_T3-Codcache1/usr/bin";
        const discoveredPath = "/fresh/bin:/tmp/.mount_T3-Codprobe1/usr/bin";
        const retainedPath = "/tmp/tools:/tmp/.mount_Other123/usr/bin:/opt/t3.AppDir-backup/bin";
        const cleanInherited = scrub
          ? `/launcher/bin${runtime.APPDIR ? "" : ":/opt/t3.AppDir/usr/bin"}`
          : inheritedPath;
        const cleanCached = scrub ? "/cached/bin" : cachedPath;
        const cleanDiscovered = scrub ? "/fresh/bin" : discoveredPath;
        const env: NodeJS.ProcessEnv = {
          ...runtime,
          SHELL: "/bin/bash",
          PATH: `${inheritedPath}:${retainedPath}`,
        };
        yield* fs.writeFileString(
          cachePath,
          encodeCache({
            version: 1,
            key: JSON.stringify([platform, "/test-home", "/bin/bash", ""]),
            environment: { PATH: cachedPath, __MISE_DIFF: "cached-mise" },
          }),
        );
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const probePath = yield* Deferred.make<string | undefined>();
        yield* runShellEnvironment({
          env,
          platform,
          stateDir,
          handler: () => "",
          processSpawner: ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              const value =
                command._tag === "StandardCommand" ? command.options.env?.PATH : undefined;
              const path = typeof value === "string" ? value : undefined;
              yield* Deferred.succeed(probePath, path);
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
              return makeProcess(
                envOutput({ PATH: `${discoveredPath}:${path}`, __MISE_DIFF: "fresh-mise" }),
              );
            }),
          ),
          use: (service) =>
            Effect.gen(function* () {
              yield* service.installIntoProcess;
              const expectedCached = `${cleanCached}:${cleanInherited}:${retainedPath}`;
              assert.equal(env.PATH, expectedCached);
              assert.equal(env.__MISE_DIFF, "cached-mise");
              const cached = yield* Stream.runHead(service.updates);
              assert.equal(Option.getOrThrow(cached).environment.PATH, expectedCached);
              yield* Deferred.await(started);
              assert.equal(yield* Deferred.await(probePath), `${cleanInherited}:${retainedPath}`);
              yield* Deferred.succeed(release, undefined);
              yield* service.awaitDiscovery;
              const expectedFresh = `${cleanDiscovered}:${cleanInherited}:${retainedPath}`;
              assert.equal(env.PATH, expectedFresh);
              assert.equal(env.__MISE_DIFF, "fresh-mise");
              const fresh = yield* Stream.runHead(service.updates);
              assert.equal(Option.getOrThrow(fresh).environment.PATH, expectedFresh);
              return true;
            }),
        });
        const cached = yield* fs.readFileString(cachePath).pipe(Effect.flatMap(decodeCache));
        assert.equal(cached.environment.PATH, env.PATH);
        assert.equal(cached.environment.__MISE_DIFF, "fresh-mise");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { platform: "darwin" as const, env: { PATH: "/usr/bin" }, expectedPath: "/usr/bin" },
    {
      platform: "linux" as const,
      env: { APPDIR: "/tmp/.mount_T3-Codnew123", PATH: ":/tmp/.mount_T3-Codold123/bin::/usr/bin:" },
      expectedPath: "::/usr/bin:",
    },
    {
      platform: "linux" as const,
      env: { APPDIR: "/tmp/.mount_T3-Codnew123", PATH: "/tmp/.mount_T3-Codnew123/bin" },
      expectedPath: undefined,
    },
  ])(
    "does not wait for discovery when the cache is missing: %j",
    ({ platform, env: initial, expectedPath }) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const env: NodeJS.ProcessEnv = { SHELL: "/test-shell", ...initial };
        let probePath: string | undefined;
        yield* runShellEnvironment({
          env,
          platform,
          handler: () => "",
          processSpawner: ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              const value =
                command._tag === "StandardCommand" ? command.options.env?.PATH : undefined;
              probePath = typeof value === "string" ? value : undefined;
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
              return makeProcess(envOutput({ PATH: "/fresh/bin" }));
            }),
          ),
          use: (service) =>
            Effect.gen(function* () {
              const startup = yield* service.installIntoProcess.pipe(Effect.forkChild);
              yield* Deferred.await(started);
              assert.isDefined(startup.pollUnsafe());
              assert.equal(env.PATH, expectedPath);
              assert.equal(probePath, expectedPath);
              yield* Deferred.succeed(release, undefined);
              return yield* service.awaitDiscovery;
            }),
        });
      }),
  );

  it.effect(
    "reuses cached paths immediately and streams fresh discovery without keeping removed paths",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner.pipe(
          Effect.provide(NodeServices.layer),
        );
        const executable = yield* HostProcess.ExecutablePath;
        const first = { SHELL: "/bin/zsh", PATH: "/usr/bin" };
        yield* runShellEnvironment({
          env: first,
          stateDir,
          platform: "darwin",
          handler: () =>
            envOutput({
              PATH: "/old/bin:/usr/bin",
              __MISE_DIFF: "old-mise",
              SSH_AUTH_SOCK: "/old-session.sock",
              JAVA_HOME: "/old/java",
              PNPM_HOME: "/old/pnpm",
              SSL_CERT_FILE: "/old/cert.pem",
            }),
        });
        const cachePath = `${stateDir}/shell-environment-cache.json`;
        const cached = yield* fs.readFileString(cachePath).pipe(Effect.flatMap(decodeCache));
        assert.equal(cached.environment.PATH, "/old/bin:/usr/bin");
        assert.equal(cached.environment.PNPM_HOME, "/old/pnpm");
        assert.notProperty(cached.environment, "SSH_AUTH_SOCK");
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const env: NodeJS.ProcessEnv = {
          SHELL: "/bin/zsh",
          PATH: "/launcher/bin",
          SSH_AUTH_SOCK: "/current-session.sock",
        };
        const source = [
          "const values = { PATH: '/fresh/bin:' + process.env.PATH, __MISE_DIFF: 'fresh-mise', JAVA_HOME: process.env.JAVA_HOME, SSL_CERT_FILE: process.env.SSL_CERT_FILE };",
          "for (const [name, value] of Object.entries(values)) {",
          "  if (value !== undefined) process.stdout.write('__T3CODE_ENV_' + name + '_START__\\n' + value + '\\n__T3CODE_ENV_' + name + '_END__\\n');",
          "}",
        ].join("\n");
        let calls = 0;
        yield* runShellEnvironment({
          env,
          stateDir,
          platform: "darwin",
          handler: () => "",
          processSpawner: ChildProcessSpawner.make((command) => {
            calls++;
            return Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(
                command._tag === "StandardCommand"
                  ? spawner.spawn(ChildProcess.make(executable, ["-e", source], command.options))
                  : Effect.succeed(makeProcess("")),
              ),
            );
          }),
          use: (service) =>
            Effect.gen(function* () {
              yield* service.installIntoProcess;
              yield* service.installIntoProcess;
              assert.equal(env.PATH, "/old/bin:/usr/bin:/launcher/bin");
              assert.equal(env.SSH_AUTH_SOCK, "/current-session.sock");
              const replay = yield* Stream.runHead(service.updates);
              assert.isTrue(Option.isSome(replay));
              if (Option.isSome(replay))
                assert.equal(replay.value.environment.__MISE_DIFF, "old-mise");
              yield* Deferred.await(started);
              assert.equal(calls, 1);
              yield* Deferred.succeed(release, undefined);
              yield* service.awaitDiscovery;
              assert.equal(env.PATH, "/fresh/bin:/launcher/bin");
              assert.equal(env.__MISE_DIFF, "fresh-mise");
              assert.isUndefined(env.JAVA_HOME);
              assert.isUndefined(env.PNPM_HOME);
              assert.isUndefined(env.SSL_CERT_FILE);
              const fresh = yield* Stream.runHead(service.updates);
              assert.isTrue(Option.isSome(fresh));
              if (Option.isSome(fresh)) {
                assert.equal(fresh.value.environment.PATH, env.PATH);
                assert.isTrue(fresh.value.discovered);
              }
              return true;
            }),
        });
        const refreshed = yield* fs.readFileString(cachePath).pipe(Effect.flatMap(decodeCache));
        assert.equal(refreshed.environment.PATH, "/fresh/bin:/launcher/bin");
        assert.notProperty(refreshed.environment, "JAVA_HOME");
        assert.notProperty(refreshed.environment, "PNPM_HOME");
        assert.notProperty(refreshed.environment, "SSL_CERT_FILE");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    "not json",
    '{"version":2,"key":"old","environment":{"PATH":"/bad/bin"}}',
    '{"version":1,"key":"other-shell","environment":{"PATH":"/bad/bin"}}',
  ])("ignores an unusable cache and still starts before discovery: %s", (contents) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(`${stateDir}/shell-environment-cache.json`, contents);
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const env: NodeJS.ProcessEnv = { SHELL: "/bin/zsh", PATH: "/usr/bin" };
      yield* runShellEnvironment({
        env,
        stateDir,
        platform: "darwin",
        handler: () => "",
        processSpawner: ChildProcessSpawner.make(() =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(makeProcess(envOutput({ PATH: "/fresh/bin" }))),
          ),
        ),
        use: (service) =>
          Effect.gen(function* () {
            const startup = yield* service.installIntoProcess.pipe(Effect.forkChild);
            yield* Deferred.await(started);
            assert.isDefined(startup.pollUnsafe());
            assert.equal(env.PATH, "/usr/bin");
            yield* Deferred.succeed(release, undefined);
            return yield* service.awaitDiscovery;
          }),
      });
      assert.equal(env.PATH, "/fresh/bin:/usr/bin");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([false, true])(
    "retains the last successful cache when the user shell fails (fallback answered: %s)",
    (fallbackAnswered) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const contents = encodeCache({
          version: 1,
          key: '["darwin","/test-home","/opt/homebrew/bin/fish",""]',
          environment: {
            PATH: "/cached/bin",
            __MISE_DIFF: "cached-mise",
            JAVA_HOME: "/cached/java",
            PNPM_HOME: "/cached/pnpm",
            NODE_EXTRA_CA_CERTS: "/cached/ca.pem",
            SSL_CERT_FILE: "/cached/cert.pem",
            SSL_CERT_DIR: "/cached/certs",
            T3CODE_TELEMETRY_ENABLED: "false",
            SSH_AUTH_SOCK: "/stale.sock",
            NODE_OPTIONS: "--bad",
          },
        });
        const cachePath = `${stateDir}/shell-environment-cache.json`;
        yield* fs.writeFileString(cachePath, contents);
        const env: NodeJS.ProcessEnv = {
          SHELL: "/opt/homebrew/bin/fish",
          PATH: "/usr/bin",
          __MISE_DIFF: "launcher-mise",
          JAVA_HOME: "/launcher/java",
          NODE_EXTRA_CA_CERTS: "/launcher/ca.pem",
          SSL_CERT_FILE: "",
          SSH_AUTH_SOCK: "/current.sock",
        };
        const prepared = yield* runShellEnvironment({
          env,
          stateDir,
          platform: "darwin",
          handler: (command) =>
            fallbackAnswered && command._tag === "StandardCommand" && command.command === "/bin/zsh"
              ? envOutput({ PATH: "/fallback/bin", DO_NOT_TRACK: "1" })
              : { output: "", exitCode: 7 },
          use: (service) =>
            Effect.gen(function* () {
              yield* service.installIntoProcess;
              const replay = yield* Stream.runHead(service.updates);
              assert.isTrue(Option.isSome(replay));
              if (Option.isSome(replay)) {
                assert.equal(replay.value.environment.JAVA_HOME, "/launcher/java");
                assert.equal(replay.value.environment.NODE_EXTRA_CA_CERTS, "/launcher/ca.pem");
              }
              return yield* service.awaitDiscovery;
            }),
        });
        assert.equal(prepared, fallbackAnswered);
        // A fallback adds its folders and an opt-out the cache lacks, without hiding the cache.
        assert.equal(
          env.PATH,
          fallbackAnswered ? "/cached/bin:/usr/bin:/fallback/bin" : "/cached/bin:/usr/bin",
        );
        assert.equal(env.DO_NOT_TRACK, fallbackAnswered ? "1" : undefined);
        assert.equal(env.__MISE_DIFF, "cached-mise");
        assert.equal(env.JAVA_HOME, "/launcher/java");
        assert.equal(env.PNPM_HOME, "/cached/pnpm");
        assert.equal(env.NODE_EXTRA_CA_CERTS, "/launcher/ca.pem");
        assert.equal(env.SSL_CERT_FILE, "");
        assert.equal(env.SSL_CERT_DIR, "/cached/certs");
        assert.equal(env.T3CODE_TELEMETRY_ENABLED, "false");
        assert.equal(env.SSH_AUTH_SOCK, "/current.sock");
        assert.isUndefined(env.NODE_OPTIONS);
        assert.equal(yield* fs.readFileString(cachePath), contents);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("lets a later fallback answer replace a cache that only a fallback wrote", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const cachePath = `${stateDir}/shell-environment-cache.json`;
      const launch = (fallbackPath: string) => {
        const env: NodeJS.ProcessEnv = { SHELL: "/usr/bin/fish", PATH: "/usr/bin" };
        return runShellEnvironment({
          env,
          stateDir,
          platform: "linux",
          handler: (command) =>
            command._tag === "StandardCommand" && command.command === "/bin/bash"
              ? envOutput({ PATH: fallbackPath })
              : { output: "", exitCode: 7 },
        }).pipe(Effect.as(env), Effect.provide(Logger.layer([])));
      };
      const cachedPath = fs.readFileString(cachePath).pipe(
        Effect.flatMap(decodeCache),
        Effect.map((cache) => cache.environment.PATH),
      );

      yield* launch("/bash/bin");
      assert.equal(yield* cachedPath, "/bash/bin:/usr/bin");
      const env = yield* launch("/bash2/bin");
      assert.equal(env.PATH, "/bash2/bin:/usr/bin");
      assert.equal(yield* cachedPath, "/bash2/bin:/usr/bin");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("cancels background discovery when the application scope closes", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      yield* runShellEnvironment({
        env: { SHELL: "/bin/zsh", PATH: "/usr/bin" },
        platform: "darwin",
        handler: () => "",
        processSpawner: ChildProcessSpawner.make(() =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(Deferred.succeed(stopped, undefined)),
          ),
        ),
        use: (service) =>
          Effect.gen(function* () {
            yield* service.installIntoProcess;
            yield* Deferred.await(started);
            return true;
          }),
      });
      yield* Deferred.await(stopped);
    }),
  );

  it.effect(
    "captures the login-shell PATH when startup writes more than a pipe buffer to stderr",
    () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner.pipe(
          Effect.provide(NodeServices.layer),
        );
        const executable = yield* HostProcess.ExecutablePath;
        const env: NodeJS.ProcessEnv = { SHELL: "/test-shell", PATH: "/usr/bin" };
        const commands: string[] = [];
        const source = [
          "setTimeout(() => process.exit(99), 3000).unref();",
          "process.stderr.write(Buffer.alloc(2 * 1024 * 1024, 120), () => {",
          `process.stdout.write(${JSON.stringify(envOutput({ PATH: "/shell-only/bin:/usr/bin" }))});`,
          "});",
        ].join("\n");

        yield* runShellEnvironment({
          env,
          platform: "linux",
          handler: () => "",
          processSpawner: ChildProcessSpawner.make((command) => {
            if (command._tag !== "StandardCommand") return Effect.succeed(makeProcess(""));
            commands.push(command.command);
            return command.command === "/test-shell"
              ? spawner.spawn(ChildProcess.make(executable, ["-e", source], command.options))
              : Effect.succeed(makeProcess(""));
          }),
        }).pipe(Effect.provide(Logger.layer([])));

        assert.equal(env.PATH, "/shell-only/bin:/usr/bin");
        assert.deepEqual(commands, ["/test-shell"]);
      }),
  );

  it.effect("rejects PATH output from a failed shell and tries the next candidate", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { SHELL: "/bin/failing", PATH: "/usr/bin" };
      const commands: string[] = [];

      const discovery = (service: DesktopShellEnvironment.DesktopShellEnvironment["Service"]) =>
        Effect.all([service.awaitDiscovery, service.awaitUserShellDiscovery]);
      const answered = yield* runShellEnvironment({
        env,
        platform: "linux",
        userShell: "/usr/local/bin/fish",
        use: (service) => discovery(service).pipe(Effect.map(([, fromUserShell]) => fromUserShell)),
        handler: (command) => {
          if (command._tag !== "StandardCommand") return "";
          commands.push(command.command);
          return command.command === "/bin/failing"
            ? { output: envOutput({ PATH: "/failed/bin" }), exitCode: 7 }
            : envOutput({ PATH: "/home/test/.local/bin:/usr/bin" });
        },
      }).pipe(Effect.provide(Logger.layer([])));

      assert.deepEqual(commands, ["/bin/failing", "/usr/local/bin/fish"]);
      assert.equal(env.PATH, "/home/test/.local/bin:/usr/bin");
      // The account's own login shell answered.
      assert.isTrue(answered);

      // Only the platform fallback answered: its PATH can miss folders the user's shell adds.
      const fallbackOnly = yield* runShellEnvironment({
        env: { SHELL: "/usr/bin/fish", PATH: "/usr/bin" },
        platform: "linux",
        use: (service) =>
          discovery(service).pipe(
            Effect.map(([prepared, fromUserShell]) => prepared && !fromUserShell),
          ),
        handler: (command) =>
          command._tag === "StandardCommand" && command.command === "/usr/bin/fish"
            ? { output: "", exitCode: 7 }
            : envOutput({ PATH: "/usr/bin" }),
      }).pipe(Effect.provide(Logger.layer([])));
      assert.isTrue(fallbackOnly);
    }),
  );

  it.effect("hydrates PATH, SSH_AUTH_SOCK, and DO_NOT_TRACK from the login shell on macOS", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = {
        SHELL: "/bin/zsh",
        PATH: " /Users/test/.local/bin:/usr/bin",
      };
      const commands: ChildProcess.Command[] = [];

      const prepared = yield* runShellEnvironment({
        env,
        platform: "darwin",
        handler: (command) => {
          commands.push(command);
          return envOutput({
            PATH: "/opt/homebrew/bin:/usr/bin:/opt/bin ",
            SSH_AUTH_SOCK: "/tmp/secretive.sock",
            HOMEBREW_PREFIX: "/opt/homebrew",
            DO_NOT_TRACK: "1",
          });
        },
      });

      assert.equal(commands.length, 1);
      assert.equal(commands[0]?._tag === "StandardCommand" ? commands[0].command : "", "/bin/zsh");
      assert.equal(env.PATH, "/opt/homebrew/bin:/usr/bin:/opt/bin : /Users/test/.local/bin");
      assert.equal(env.SSH_AUTH_SOCK, "/tmp/secretive.sock");
      assert.equal(env.HOMEBREW_PREFIX, "/opt/homebrew");
      assert.equal(env.DO_NOT_TRACK, "1");
      assert.isTrue(prepared);
    }),
  );

  it.effect("keeps login-shell PATH entries that contain the capture end marker", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { SHELL: "/bin/zsh", PATH: "/usr/bin" };

      yield* runShellEnvironment({
        env,
        platform: "darwin",
        handler: () => envOutput({ PATH: "/opt/__T3CODE_ENV_PATH_END__/bin:/usr/bin" }),
      });

      assert.equal(env.PATH, "/opt/__T3CODE_ENV_PATH_END__/bin:/usr/bin");
    }),
  );

  it.effect("does not mix login-shell locale categories into an inherited locale", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = {
        SHELL: "/bin/zsh",
        PATH: "/usr/bin",
        LANG: "en_US.UTF-8",
      };

      yield* runShellEnvironment({
        env,
        platform: "darwin",
        handler: () =>
          envOutput({
            PATH: "/opt/homebrew/bin:/usr/bin",
            LC_ALL: "de_DE.UTF-8",
          }),
      });

      assert.equal(env.LANG, "en_US.UTF-8");
      assert.equal(env.LC_ALL, undefined);
    }),
  );

  it.effect("falls back to a UTF-8 LC_CTYPE when no locale is available on macOS", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = {
        SHELL: "/bin/zsh",
        PATH: "/usr/bin",
      };

      yield* runShellEnvironment({
        env,
        platform: "darwin",
        handler: () => envOutput({ PATH: "/opt/homebrew/bin:/usr/bin" }),
      });

      assert.equal(env.LANG, undefined);
      assert.equal(env.LC_ALL, undefined);
      assert.equal(env.LC_CTYPE, "en_US.UTF-8");
    }),
  );

  it.effect("hydrates missing CA trust variables from the login shell", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = {
        SHELL: "/bin/zsh",
        PATH: "/usr/bin",
        SSL_CERT_DIR: "/etc/ssl/certs",
      };

      yield* runShellEnvironment({
        env,
        platform: "darwin",
        handler: () =>
          envOutput({
            PATH: "/opt/zerobrew/bin:/usr/bin",
            SSL_CERT_FILE: "/opt/zerobrew/etc/ca-certificates/cacert.pem",
            SSL_CERT_DIR: "/opt/zerobrew/etc/ca-certificates",
            NODE_EXTRA_CA_CERTS: "/Users/me/corp-root.pem",
          }),
      });

      assert.equal(env.SSL_CERT_FILE, "/opt/zerobrew/etc/ca-certificates/cacert.pem");
      assert.equal(env.SSL_CERT_DIR, "/etc/ssl/certs");
      assert.equal(env.NODE_EXTRA_CA_CERTS, "/Users/me/corp-root.pem");
    }),
  );

  it.effect("hydrates a missing Azure CLI config directory from the login shell", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { SHELL: "/bin/zsh", PATH: "/usr/bin" };

      yield* runShellEnvironment({
        env,
        platform: "darwin",
        handler: () =>
          envOutput({
            PATH: "/usr/bin",
            AZURE_CONFIG_DIR: "/Users/me/.local/share/azure",
          }),
      });

      assert.equal(env.AZURE_CONFIG_DIR, "/Users/me/.local/share/azure");
    }),
  );

  it.effect.each([
    {
      name: "hydrates both Android SDK names when neither is inherited",
      inherited: {},
      expected: { ANDROID_HOME: "/shell/android-home", ANDROID_SDK_ROOT: "/shell/android-root" },
    },
    {
      // The device host reads ANDROID_HOME before ANDROID_SDK_ROOT, so a shell
      // ANDROID_HOME next to an inherited ANDROID_SDK_ROOT would change the SDK.
      name: "keeps an inherited ANDROID_SDK_ROOT selected over a login-shell ANDROID_HOME",
      inherited: { ANDROID_SDK_ROOT: "/inherited/android-sdk" },
      expected: { ANDROID_HOME: undefined, ANDROID_SDK_ROOT: "/inherited/android-sdk" },
    },
  ])("$name", ({ inherited, expected }) =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { SHELL: "/bin/zsh", PATH: "/usr/bin", ...inherited };

      yield* runShellEnvironment({
        env,
        platform: "darwin",
        handler: () =>
          envOutput({
            PATH: "/usr/bin",
            ANDROID_HOME: "/shell/android-home",
            ANDROID_SDK_ROOT: "/shell/android-root",
          }),
      });

      assert.equal(env.ANDROID_HOME, expected.ANDROID_HOME);
      assert.equal(env.ANDROID_SDK_ROOT, expected.ANDROID_SDK_ROOT);
    }),
  );

  it.effect("keeps mise's PATH record with the login shell PATH", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = {
        SHELL: "/bin/bash",
        PATH: "/usr/bin",
      };

      yield* runShellEnvironment({
        env,
        platform: "linux",
        handler: () =>
          envOutput({
            PATH: "/home/me/.local/bin:/mise/installs/claude/latest:/mise/shims",
            __MISE_DIFF: "mise-diff",
          }),
      });

      assert.equal(env.__MISE_DIFF, "mise-diff");
    }),
  );

  it.effect.each([false, true])(
    "falls back to launchctl PATH on macOS when shell probing fails (cache restored: %s)",
    (restoreCache) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const env: NodeJS.ProcessEnv = {
          SHELL: "/opt/homebrew/bin/nu",
          PATH: "/usr/bin",
        };
        if (restoreCache) {
          yield* runShellEnvironment({
            env: { ...env },
            stateDir,
            platform: "darwin",
            handler: () => envOutput({ PATH: "/cached/bin" }),
          });
        }
        const commands: string[] = [];

        const prepared = yield* runShellEnvironment({
          env,
          stateDir,
          platform: "darwin",
          handler: (command) => {
            if (command._tag !== "StandardCommand") return "";
            if (!commands.includes("/bin/launchctl")) commands.push(command.command);
            if (command.command === "/bin/launchctl") return "/opt/homebrew/bin:/usr/bin";
            const retry = command.command === "/bin/zsh" && commands.includes("/bin/launchctl");
            return envOutput(retry ? { PATH: "/z/bin" } : { LANG: "fr_FR.UTF-8" });
          },
          use: (service) =>
            Effect.gen(function* () {
              yield* service.installIntoProcess;
              const restored = yield* Stream.runHead(service.updates);
              if (!restoreCache) return yield* service.awaitDiscovery;
              assert.equal(Option.getOrThrow(restored).environment.PATH, "/cached/bin:/usr/bin");
              assert.isFalse(yield* service.awaitDiscovery);
              assert.include((env.PATH ?? "").split(":"), "/opt/homebrew/bin");
              assert.isUndefined(env.LANG);
              yield* TestClock.adjust("30 seconds");
              assert.equal(env.PATH, "/cached/bin:/usr/bin:/opt/homebrew/bin:/z/bin");
              return false;
            }),
        });

        assert.deepEqual(commands, ["/opt/homebrew/bin/nu", "/bin/zsh", "/bin/launchctl"]);
        assert.include((env.PATH ?? "").split(":"), "/opt/homebrew/bin");
        if (!restoreCache) {
          assert.equal(env.PATH, "/opt/homebrew/bin:/usr/bin");
          assert.isFalse(prepared);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("leaves macOS preparation incomplete when no login shell returns a PATH", () =>
    Effect.gen(function* () {
      const prepared = yield* runShellEnvironment({
        env: { SHELL: "/bin/zsh", PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
        platform: "darwin",
        handler: () => "",
      });

      assert.isFalse(prepared);
    }),
  );

  it.effect("retries the user's shell when only the fallback shell answered", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { SHELL: "/usr/bin/fish", PATH: "/usr/bin" };
      const commands: string[] = [];
      let fishReady = false;
      yield* runShellEnvironment({
        env,
        platform: "linux",
        handler: (command) => {
          if (command._tag !== "StandardCommand") return "";
          commands.push(command.command);
          if (command.command !== "/usr/bin/fish") return envOutput({ PATH: "/usr/bin" });
          return fishReady
            ? envOutput({ PATH: "/fish/bin:/usr/bin" })
            : { output: "", exitCode: 7 };
        },
        use: (service) =>
          Effect.gen(function* () {
            assert.isTrue(yield* service.awaitDiscovery);
            assert.equal(env.PATH, "/usr/bin");
            // The user's shell may still opt out of telemetry, so discovery has not settled.
            assert.isFalse(yield* service.discoveryFinished);
            // The Linux probe checks the D-Bus socket on the real filesystem, which the clock does not await.
            const published = yield* service.updates.pipe(
              Stream.filter((snapshot) => snapshot.environment.PATH === "/fish/bin:/usr/bin"),
              Stream.runHead,
              Effect.forkChild({ startImmediately: true }),
            );

            fishReady = true;
            yield* TestClock.adjust("30 seconds");
            assert.isTrue(Option.isSome(yield* Fiber.join(published)));
            assert.equal(env.PATH, "/fish/bin:/usr/bin");
            return true;
          }),
      }).pipe(Effect.provide(Logger.layer([])));
      assert.deepEqual(commands, ["/usr/bin/fish", "/bin/bash", "/usr/bin/fish"]);

      // With no user shell to wait for, the fallback's answer is final.
      commands.length = 0;
      yield* runShellEnvironment({
        env: { PATH: "/usr/bin" },
        platform: "linux",
        handler: (command) => {
          if (command._tag === "StandardCommand") commands.push(command.command);
          return envOutput({ PATH: "/usr/bin" });
        },
        use: (service) =>
          Effect.gen(function* () {
            assert.isTrue(yield* service.awaitDiscovery);
            yield* TestClock.adjust("5 minutes");
            return true;
          }),
      }).pipe(Effect.provide(Logger.layer([])));
      assert.deepEqual(commands, ["/bin/bash"]);
    }),
  );

  it.effect("gives background retries time for a locked or slow shell, then publishes", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { SHELL: "/bin/zsh", PATH: "/usr/bin" };
      // Startup fails fast, the first retry meets a shell blocked on a lock, the second a slow one.
      const spawned = yield* Effect.forEach([0, 1, 2], () => Deferred.make<void>());
      const stopped = yield* Deferred.make<ChildProcess.KillOptions>();
      let attempts = 0;
      yield* runShellEnvironment({
        env,
        platform: "darwin",
        handler: () => "",
        processSpawner: ChildProcessSpawner.make((command) => {
          if (command._tag !== "StandardCommand" || command.command !== "/bin/zsh") {
            return Effect.succeed(makeProcess(""));
          }
          const attempt = attempts++;
          const spawn = Deferred.succeed(spawned[attempt]!, undefined);
          if (attempt === 0) return spawn.pipe(Effect.as(makeProcess("")));
          if (attempt === 1) {
            return spawn.pipe(
              Effect.andThen(
                Effect.acquireRelease(Effect.succeed(makeHungProcess()), () =>
                  Deferred.succeed(stopped, command.options),
                ),
              ),
            );
          }
          return spawn.pipe(
            Effect.as(makeSlowProcess(envOutput({ PATH: "/fresh/bin" }), "20 seconds")),
          );
        }),
        use: (service) =>
          Effect.gen(function* () {
            assert.isFalse(yield* service.awaitDiscovery);
            const published = yield* service.updates.pipe(
              Stream.drop(1),
              Stream.runHead,
              Effect.forkChild({ startImmediately: true }),
            );

            yield* TestClock.adjust("30 seconds");
            yield* Deferred.await(spawned[1]!);
            // pyenv waits up to 60 s on its rehash lock before the shell continues.
            yield* TestClock.adjust("1 minute");
            assert.isFalse(yield* Deferred.isDone(stopped));
            yield* TestClock.adjust("1 minute");
            const stop = yield* Deferred.await(stopped);
            // pyenv releases that lock in an EXIT trap, which SIGTERM runs and SIGKILL skips.
            assert.equal(stop.killSignal, "SIGTERM");
            assert.isAtLeast(Duration.toMillis(stop.forceKillAfter ?? 0), 5_000);

            yield* TestClock.adjust("30 seconds");
            yield* Deferred.await(spawned[2]!);
            yield* TestClock.adjust("20 seconds");
            const snapshot = yield* Fiber.join(published);
            assert.equal(env.PATH, "/fresh/bin:/usr/bin");
            assert.isTrue(Option.isSome(snapshot) && snapshot.value.discovered);
            assert.equal(
              Option.isSome(snapshot) ? snapshot.value.environment.PATH : undefined,
              "/fresh/bin:/usr/bin",
            );
            return true;
          }),
      });
    }),
  );

  it.effect("recovers the login-shell PATH when the first probe outlasts the timeout", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { SHELL: "/bin/zsh", PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
      const output = envOutput({ PATH: "/opt/homebrew/bin:/usr/bin" });
      let shellProbes = 0;
      yield* runShellEnvironment({
        env,
        platform: "darwin",
        handler: () => "",
        processSpawner: ChildProcessSpawner.make((command) => {
          if (command._tag !== "StandardCommand" || command.command !== "/bin/zsh") {
            return Effect.succeed(makeProcess(""));
          }
          shellProbes += 1;
          if (shellProbes > 1) return Effect.succeed(makeProcess(output));
          // A cold start: the first login shell answers, but only after 7s.
          const slow = Effect.sleep("7 seconds");
          const stdout = Stream.fromEffect(slow.pipe(Effect.as(textEncoder.encode(output))));
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(125),
              stdout,
              stderr: Stream.empty,
              all: stdout,
              exitCode: slow.pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
              exitStatus: slow.pipe(
                Effect.as({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
              ),
              isRunning: Effect.succeed(true),
              kill: () => Effect.void,
              stdin: Sink.drain,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
              unref: Effect.succeed(Effect.void),
            }),
          );
        }),
        use: (service) =>
          Effect.gen(function* () {
            yield* service.installIntoProcess;
            yield* TestClock.adjust("10 minutes");
            return true;
          }),
      }).pipe(Effect.provide(Logger.layer([])));

      assert.equal(env.PATH, "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin");
    }),
  );

  // The inherited PATH already holds the platform's absolute fallback dirs, so each
  // case only depends on whether the fixture HOME has ~/.local/bin, not on this host.
  it.effect.each([
    { platform: "linux", brewBin: "/home/linuxbrew/.linuxbrew/bin" },
    { platform: "darwin", brewBin: "/opt/homebrew/bin" },
  ] as const)(
    "falls back to existing CLI dirs when probes return no PATH on $platform",
    ({ platform, brewBin }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cases = [
          {
            localBin: true,
            inherited: (home: string) =>
              `${home}/.nvm/bin:/usr/local/bin:/usr/bin:${brewBin}:/usr/bin`,
            probe: "",
            expected: (home: string) =>
              `${home}/.nvm/bin:/usr/local/bin:/usr/bin:${brewBin}:${home}/.local/bin`,
          },
          {
            localBin: true,
            inherited: (home: string) => `${home}/.local/bin:/usr/local/bin:${brewBin}:/usr/bin`,
            probe: "",
            expected: (home: string) => `${home}/.local/bin:/usr/local/bin:${brewBin}:/usr/bin`,
          },
          {
            localBin: false,
            inherited: () => `/usr/local/bin:${brewBin}:/usr/bin`,
            probe: "",
            expected: () => `/usr/local/bin:${brewBin}:/usr/bin`,
          },
          {
            localBin: true,
            inherited: () => "/usr/bin",
            probe: envOutput({ PATH: "/opt/tools/bin:/usr/bin" }),
            expected: () => "/opt/tools/bin:/usr/bin",
          },
        ];

        for (const testCase of cases) {
          const home = yield* fileSystem.makeTempDirectoryScoped();
          if (testCase.localBin) {
            yield* fileSystem.makeDirectory(`${home}/.local/bin`, { recursive: true });
          }
          const env: NodeJS.ProcessEnv = {
            HOME: home,
            SHELL: "/bin/zsh",
            PATH: testCase.inherited(home),
          };

          yield* runShellEnvironment({ env, platform, handler: () => testCase.probe });

          assert.equal(env.PATH, testCase.expected(home));
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("loads PowerShell profile environment on Windows", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = {
        PATH: "C:\\Windows\\System32",
        APPDATA: "C:\\Users\\testuser\\AppData\\Roaming",
        LOCALAPPDATA: "C:\\Users\\testuser\\AppData\\Local",
        USERPROFILE: "C:\\Users\\testuser",
      };

      const scripts: Array<string> = [];
      const prepared = yield* runShellEnvironment({
        env,
        platform: "win32",
        handler: (command) => {
          if (command._tag !== "StandardCommand") return "";
          scripts.push(String(command.args.at(-1)));
          const loadProfile = !command.args.includes("-NoProfile");
          return loadProfile
            ? envOutput({
                PATH: "C:\\Profile\\Node;C:\\Windows\\System32",
                FNM_DIR: "C:\\Users\\testuser\\AppData\\Roaming\\fnm",
                FNM_MULTISHELL_PATH: "C:\\Users\\testuser\\AppData\\Local\\fnm_multishells\\123",
              })
            : envOutput({ PATH: 'C:\\Custom\\Bin;C:";C:\\Windows\\System32' });
        },
      });

      assert.isTrue(prepared);
      assert.equal(
        env.PATH,
        [
          "C:\\Profile\\Node",
          "C:\\Windows\\System32",
          "C:\\Users\\testuser\\AppData\\Roaming\\npm",
          "C:\\Users\\testuser\\AppData\\Local\\Programs\\nodejs",
          "C:\\Users\\testuser\\AppData\\Local\\Volta\\bin",
          "C:\\Users\\testuser\\AppData\\Local\\pnpm",
          "C:\\Users\\testuser\\.local\\bin",
          "C:\\Users\\testuser\\.bun\\bin",
          "C:\\Users\\testuser\\scoop\\shims",
          "C:\\Custom\\Bin",
          "C:",
        ].join(";"),
      );
      assert.equal(env.FNM_DIR, "C:\\Users\\testuser\\AppData\\Roaming\\fnm");
      assert.equal(
        env.FNM_MULTISHELL_PATH,
        "C:\\Users\\testuser\\AppData\\Local\\fnm_multishells\\123",
      );
      assert.isNotEmpty(scripts);
      for (const script of scripts) {
        assert.include(
          script,
          "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
        );
      }
    }),
  );

  it.effect.each([false, true])(
    "leaves Windows preparation incomplete when loadProfile=%s fails",
    (loadProfile) =>
      Effect.gen(function* () {
        const env: NodeJS.ProcessEnv = { PATH: "C:\\Windows\\System32" };
        let calls = 0;
        const prepared = yield* runShellEnvironment({
          env,
          platform: "win32",
          handler: (command) => {
            calls++;
            if (command._tag !== "StandardCommand") return "";
            return !command.args.includes("-NoProfile") === loadProfile
              ? { output: "", exitCode: 1 }
              : envOutput({ PATH: "C:\\Working" });
          },
        }).pipe(Effect.provide(Logger.layer([])));
        assert.isFalse(prepared);
        assert.equal(calls, 3);
        assert.include(env.PATH, "C:\\Working");
        assert.include(env.PATH, "C:\\Windows\\System32");
      }),
  );

  it.effect("asks pwsh again when it timed out and only Windows PowerShell answered", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { PATH: "C:\\Windows" };
      let pwshProbes = 0;
      yield* runShellEnvironment({
        env,
        platform: "win32",
        handler: () => "",
        processSpawner: ChildProcessSpawner.make((command) => {
          if (command._tag !== "StandardCommand") return Effect.succeed(makeProcess(""));
          if (command.command === "powershell.exe") {
            return Effect.succeed(makeProcess(envOutput({ PATH: "C:\\mise\\shims;C:\\Windows" })));
          }
          pwshProbes += 1;
          // Right after sign-in, both startup pwsh probes outlast the 5 s timeout.
          if (pwshProbes <= 2) return Effect.succeed(makeSlowProcess("", "1 hour"));
          return Effect.succeed(
            makeProcess(envOutput({ PATH: "C:\\mise\\installs\\node\\bin;C:\\Windows" })),
          );
        }),
        use: (service) =>
          Effect.gen(function* () {
            yield* service.installIntoProcess;
            yield* TestClock.adjust("10 minutes");
            return true;
          }),
      }).pipe(Effect.provide(Logger.layer([])));

      assert.isAbove(pwshProbes, 2);
      assert.include(env.PATH, "C:\\mise\\installs\\node\\bin");
    }),
  );

  it.effect.each(["timeout", "nonzero exit"] as const)(
    "recovers the PowerShell 7 profile PATH after a startup %s",
    (failure) =>
      Effect.gen(function* () {
        const env: NodeJS.ProcessEnv = { PATH: "C:\\Windows" };
        let pwshProbes = 0;
        let failedProfile = false;
        yield* runShellEnvironment({
          env,
          platform: "win32",
          handler: () => "",
          processSpawner: ChildProcessSpawner.make((command) => {
            if (command._tag !== "StandardCommand") return Effect.succeed(makeProcess(""));
            if (command.command === "powershell.exe") {
              return Effect.succeed(
                makeProcess(envOutput({ PATH: "C:\\mise\\shims;C:\\Windows" })),
              );
            }
            if (failure === "nonzero exit") {
              if (command.args.includes("-NoProfile")) {
                return Effect.succeed(makeProcess(envOutput({ PATH: "C:\\Windows" })));
              }
              if (!failedProfile) {
                failedProfile = true;
                return Effect.succeed(makeProcess("", 7));
              }
            }
            pwshProbes += 1;
            // Both startup probes and their slow retries outlast their timeouts.
            if (failure === "timeout" && pwshProbes <= 4)
              return Effect.succeed(makeSlowProcess("", "1 hour"));
            return Effect.succeed(
              makeProcess(envOutput({ PATH: "C:\\mise\\installs\\node\\bin;C:\\Windows" })),
            );
          }),
          use: (service) =>
            Effect.gen(function* () {
              yield* service.installIntoProcess;
              if (failure === "timeout") {
                yield* TestClock.adjust("25 seconds");
                assert.isFalse(yield* service.awaitUserShellDiscovery);
              }
              // Windows PowerShell's PATH serves until PowerShell 7 answers.
              assert.isTrue(yield* service.awaitDiscovery);
              assert.include(env.PATH, "C:\\mise\\shims");
              assert.notInclude(env.PATH, "C:\\mise\\installs\\node\\bin");
              yield* TestClock.adjust("10 minutes");
              return true;
            }),
        }).pipe(Effect.provide(Logger.layer([])));

        assert.include(env.PATH, "C:\\mise\\installs\\node\\bin");
      }),
  );

  it.effect("gives up on a Windows shell that survives the kill", () =>
    Effect.gen(function* () {
      const commands: Array<string> = [];
      // Both PowerShell probes spawn pwsh, time out, wait once longer for pwsh, then spawn
      // powershell. Each probe's timeout is armed before its spawn runs, so waiting for the spawns
      // keeps the clock in step.
      const spawned = yield* Effect.forEach([0, 1, 2, 3, 4, 5], () => Deferred.make<void>());
      const fiber = yield* runShellEnvironment({
        env: { PATH: "C:\\Windows", APPDATA: "C:\\Roaming" },
        platform: "win32",
        handler: () => "",
        processSpawner: ChildProcessSpawner.make((command) => {
          const spawn = spawned[commands.length];
          commands.push(command._tag === "StandardCommand" ? command.command : "");
          return (spawn ? Deferred.succeed(spawn, undefined) : Effect.void).pipe(
            Effect.andThen(
              Effect.acquireRelease(Effect.succeed(makeHungProcess()), () => Effect.never),
            ),
          );
        }),
      }).pipe(Effect.forkChild({ startImmediately: true }));

      yield* Effect.forEach(spawned.slice(0, 2), Deferred.await);
      yield* TestClock.adjust("5 seconds");
      yield* Effect.forEach(spawned.slice(2, 4), Deferred.await);
      yield* TestClock.adjust("20 seconds");
      yield* Effect.forEach(spawned.slice(4), Deferred.await);
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(fiber);
      assert.deepEqual([...new Set(commands)], ["pwsh.exe", "powershell.exe"]);
    }),
  );

  it.effect("applies saved Windows user telemetry opt-outs missing from the launcher", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { PATH: "C:\\Windows\\System32" };

      yield* runShellEnvironment({
        env,
        platform: "win32",
        handler: (command) =>
          command._tag === "StandardCommand" &&
          String(command.args.at(-1)).includes("T3CODE_TELEMETRY_ENABLED")
            ? envOutput({
                PATH: "C:\\Windows\\System32",
                T3CODE_TELEMETRY_ENABLED: "false",
                DO_NOT_TRACK: "1",
              })
            : envOutput({ PATH: "C:\\Windows\\System32" }),
      });

      assert.equal(env.T3CODE_TELEMETRY_ENABLED, "false");
      assert.equal(env.DO_NOT_TRACK, "1");
    }),
  );

  it.effect("replaces a Path-spelled Windows PATH instead of adding a second key", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { Path: "C:\\Windows\\System32" };

      yield* runShellEnvironment({
        env,
        platform: "win32",
        handler: (command) =>
          command._tag === "StandardCommand" && command.args.includes("-NoProfile")
            ? envOutput({ PATH: "C:\\Shell\\Bin" })
            : "",
      });

      assert.deepEqual(env, { PATH: "C:\\Shell\\Bin;C:\\Windows\\System32" });
    }),
  );

  it.effect("prefers login-shell desktop session hints over inherited values on linux", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = {
        SHELL: "/bin/zsh",
        PATH: "/usr/bin",
        XDG_CURRENT_DESKTOP: "wrong-launcher",
        XDG_SESSION_DESKTOP: "wrong-launcher",
      };

      yield* runShellEnvironment({
        env,
        platform: "linux",
        handler: () =>
          envOutput({
            PATH: "/home/linuxbrew/.linuxbrew/bin:/usr/bin",
            XDG_CURRENT_DESKTOP: "KDE",
            XDG_SESSION_DESKTOP: "KDE",
            XDG_SESSION_TYPE: "wayland",
          }),
      });

      assert.equal(env.XDG_CURRENT_DESKTOP, "KDE");
      assert.equal(env.XDG_SESSION_DESKTOP, "KDE");
      assert.equal(env.XDG_SESSION_TYPE, "wayland");
    }),
  );
});
