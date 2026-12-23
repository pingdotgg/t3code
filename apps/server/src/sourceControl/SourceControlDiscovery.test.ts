import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { type VcsError, VcsProcessSpawnError } from "@t3tools/contracts/vcs";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { providerAuth } from "@t3tools/source-control-core/server/discovery";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import {
  fakeDiscovery,
  fakeSourceControlProvider,
} from "@t3tools/source-control-testing/fakeSourceControlDriver";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as SourceControlDiscovery from "./SourceControlDiscovery.ts";
import * as SourceControlProviderRegistry from "./SourceControlProviderRegistry.ts";

const kind = SourceControlProviderKind.make;

// Serves both the host's runs and the server's own VCS probes, whose inputs share these fields.
const run = (
  input: Pick<
    SourceControlHost.SourceControlProcessInput,
    "operation" | "command" | "args" | "cwd"
  >,
): Effect.Effect<SourceControlHost.SourceControlProcessOutput, VcsError> => {
  if (input.args[0] === "--version") {
    return input.command === "missing-cli"
      ? Effect.fail(
          new VcsProcessSpawnError({
            operation: input.operation,
            command: input.command,
            cwd: input.cwd,
            cause: new Error(`${input.command} not found`),
          }),
        )
      : Effect.succeed(TestSourceControlHost.processOutput(`${input.command} version test\n`));
  }
  return Effect.succeed(
    TestSourceControlHost.processOutput(`signed in as ${input.command}-user\n`),
  );
};

const cliDiscovery = (name: string, executable = `${name}-cli`) => ({
  type: "cli" as const,
  kind: kind(name),
  label: name,
  installHint: `Install ${name}.`,
  executable,
  versionArgs: ["--version"],
  authArgs: ["auth", "status"],
  parseAuth: ({ stdout }: { readonly stdout: string }) =>
    providerAuth({ status: "authenticated", account: /as (\S+)/.exec(stdout)?.[1] }),
});

const defaultDiscoveries = [
  cliDiscovery("alpha"),
  cliDiscovery("beta", "missing-cli"),
  fakeDiscovery("gamma", {
    probeAuth: Effect.succeed(providerAuth({ status: "authenticated", account: "api-user" })),
  }),
];

const onPath = (command: string) => `/usr/local/bin/${command}`;

const layerDiscovery = Layer.effect(
  SourceControlProviderRegistry.SourceControlProviderRegistry,
  SourceControlProviderRegistry.makeWithProviders(
    defaultDiscoveries.map((discovery) => ({
      kind: discovery.kind,
      provider: fakeSourceControlProvider(discovery.kind),
      discovery,
    })),
  ),
).pipe(
  Layer.provideMerge(TestSourceControlHost.layer({ process: { run } })),
  Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
  Layer.provideMerge(VcsDriverRegistry.layer),
  Layer.provideMerge(Layer.succeed(VcsProcess.VcsProcess, VcsProcess.VcsProcess.of({ run }))),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-source-control-discovery-" }),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("reports every hosting integration in registry order with its sign-in", () =>
  Effect.gen(function* () {
    const discovery = yield* SourceControlDiscovery.SourceControlDiscovery;
    const result = yield* discovery.discover;

    assert.deepStrictEqual(
      result.sourceControlProviders.map((item) => ({
        kind: item.kind,
        status: item.status,
        version: item.version,
        auth: item.auth.status,
        account: item.auth.account,
      })),
      [
        {
          kind: kind("alpha"),
          status: "available",
          version: Option.some("alpha-cli version test"),
          auth: "authenticated",
          account: Option.some("alpha-cli-user"),
        },
        {
          kind: kind("beta"),
          status: "missing",
          version: Option.none(),
          auth: "unknown",
          account: Option.none(),
        },
        {
          kind: kind("gamma"),
          status: "available",
          version: Option.none(),
          auth: "authenticated",
          account: Option.some("api-user"),
        },
      ],
    );
    assert.deepStrictEqual(
      result.versionControlSystems.map((item) => [item.kind, item.status]),
      [
        ["git", "available"],
        ["jj", "available"],
      ],
    );
  }).pipe(
    Effect.provide(SourceControlDiscovery.layer.pipe(Layer.provide(layerDiscovery))),
    Effect.provideService(SpawnExecutableResolution, onPath),
  ),
);

it.effect(
  "reuses cached login-shell PATH on routine discover and refreshes on discoverWithFreshPath",
  () =>
    Effect.gen(function* () {
      let shellProbeCount = 0;
      let shellPath = "/opt/initial/bin";
      const env: NodeJS.ProcessEnv = { SHELL: "/bin/sh", PATH: "/usr/bin" };
      const spawner = ChildProcessSpawner.make(() =>
        Effect.sync(() => {
          shellProbeCount += 1;
          const output = `__T3CODE_ENV_PATH_START__\n${shellPath}\n__T3CODE_ENV_PATH_END__\n`;
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.make(new TextEncoder().encode(output)),
            stderr: Stream.empty,
            all: Stream.make(new TextEncoder().encode(output)),
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      );

      const discoveryLayer = SourceControlDiscovery.layer.pipe(
        Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
        Layer.provide(layerDiscovery),
        Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
        Layer.provide(Layer.succeed(HostProcess.Environment, env)),
      );

      yield* Effect.gen(function* () {
        const discovery = yield* SourceControlDiscovery.SourceControlDiscovery;
        yield* discovery.discover;
        assert.equal(shellProbeCount, 1);
        assert.equal(env.PATH, "/opt/initial/bin:/usr/bin");

        // Routine discovery within the 10s TTL reuses the cached login-shell PATH refresh.
        shellPath = "/opt/newly-installed/bin";
        yield* discovery.discover;
        assert.equal(shellProbeCount, 1);
        assert.equal(env.PATH, "/opt/initial/bin:/usr/bin");

        // Fresh discovery (used on a newly connected socket's first discovery) invalidates and re-reads PATH.
        yield* discovery.discoverWithFreshPath;
        assert.equal(shellProbeCount, 2);
        assert.equal(env.PATH, "/opt/newly-installed/bin:/opt/initial/bin:/usr/bin");

        // Subsequent routine discovery reuses the refreshed cache.
        yield* discovery.discover;
        assert.equal(shellProbeCount, 2);
      }).pipe(
        Effect.provide(discoveryLayer),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, env),
        Effect.provideService(SpawnExecutableResolution, onPath),
      );
    }),
);

it.effect("does not cache failed or empty login-shell PATH refreshes and retries immediately", () =>
  Effect.gen(function* () {
    let shellProbeCount = 0;
    let shellOutput = "";
    const env: NodeJS.ProcessEnv = { SHELL: "/bin/sh", PATH: "/usr/bin" };
    const spawner = ChildProcessSpawner.make(() =>
      Effect.sync(() => {
        shellProbeCount += 1;
        const output = shellOutput;
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.make(new TextEncoder().encode(output)),
          stderr: Stream.empty,
          all: Stream.make(new TextEncoder().encode(output)),
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    );

    const discoveryLayer = SourceControlDiscovery.layer.pipe(
      Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
      Layer.provide(layerDiscovery),
      Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
      Layer.provide(Layer.succeed(HostProcess.Environment, env)),
    );

    yield* Effect.gen(function* () {
      const discovery = yield* SourceControlDiscovery.SourceControlDiscovery;

      // First probe returns no PATH: discovery still succeeds using existing PATH.
      const first = yield* discovery.discover;
      assert.equal(shellProbeCount, 1);
      assert.equal(env.PATH, "/usr/bin");
      assert.equal(first.versionControlSystems.length, 2);

      // Because the previous refresh applied no PATH, an immediate routine discover retries.
      shellOutput = "__T3CODE_ENV_PATH_START__\n/opt/recovered/bin\n__T3CODE_ENV_PATH_END__\n";
      yield* discovery.discover;
      assert.equal(shellProbeCount, 2);
      assert.equal(env.PATH, "/opt/recovered/bin:/usr/bin");

      // Once a PATH was applied, subsequent routine discovery within the TTL reuses the cache.
      yield* discovery.discover;
      assert.equal(shellProbeCount, 2);
    }).pipe(
      Effect.provide(discoveryLayer),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(SpawnExecutableResolution, onPath),
    );
  }),
);
