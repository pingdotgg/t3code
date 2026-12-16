import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";

import type { PublicAccessSettings, ServerPublicAccess } from "@t3tools/contracts";
import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PublicAccess from "./PublicAccess.ts";
import { funnelOffArgs } from "./tunnelProviders.ts";

const local = { host: "127.0.0.1", port: 3773 };

const handle = (input: {
  readonly output?: string;
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
}) => {
  const exitCode = input.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(0));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode,
    exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
    isRunning: Effect.succeed(true),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.encodeText(Stream.make(input.output ?? "")),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
};

const layerFor = (
  publicAccess: PublicAccessSettings,
  options: {
    readonly policy?: Parameters<typeof ManagedPolicy.layerTest>[0];
    readonly spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"];
  } = {},
) =>
  PublicAccess.layer.pipe(
    Layer.provide(ServerSettings.ServerSettingsService.layerTest({ publicAccess })),
    Layer.provide(ManagedPolicy.layerTest(options.policy)),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-public-access-test-" })),
    Layer.provide(
      options.spawner === undefined
        ? Layer.empty
        : Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, options.spawner),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

const firstStatus = (predicate: (status: ServerPublicAccess) => boolean) =>
  Effect.flatMap(PublicAccess.PublicAccess, (publicAccess) =>
    publicAccess.changes.pipe(Stream.filter(predicate), Stream.runHead),
  );

it.effect("uses the manual URL as the effective URL", () =>
  Effect.gen(function* () {
    const publicAccess = yield* PublicAccess.PublicAccess;
    assert.deepEqual(yield* publicAccess.resolveUrl, Option.some("https://hooks.example.com"));
    assert.deepEqual((yield* publicAccess.status).tunnel, { state: "off" });
  }).pipe(Effect.provide(layerFor({ url: "https://hooks.example.com/" }))),
);

it.effect("has no URL when none is set or the stored one is invalid", () =>
  Effect.gen(function* () {
    const publicAccess = yield* PublicAccess.PublicAccess;
    assert.isTrue(Option.isNone(yield* publicAccess.resolveUrl));
  }).pipe(Effect.provide(layerFor({ url: "https://hooks.example.com/path" }))),
);

it.effect("has no URL while a configured tunnel is not running", () =>
  Effect.gen(function* () {
    const publicAccess = yield* PublicAccess.PublicAccess;
    assert.isTrue(Option.isNone(yield* publicAccess.resolveUrl));
  }).pipe(
    Effect.provide(layerFor({ url: "https://hooks.example.com", tunnel: { provider: "zrok" } })),
  ),
);

it.effect("refuses a public URL when the managed policy turns public access off", () =>
  Effect.gen(function* () {
    const publicAccess = yield* PublicAccess.PublicAccess;
    const status = yield* publicAccess.status;
    assert.equal(status.refusedBy, "Acme");
    assert.isUndefined(status.effectiveUrl);
    const refused = yield* publicAccess.set({ url: "https://hooks.example.com" }).pipe(Effect.flip);
    assert.equal(refused._tag, "ManagedPolicyRefusedError");
  }).pipe(
    Effect.provide(
      layerFor(
        { url: "https://hooks.example.com" },
        { policy: { schemaVersion: 1, organization: "Acme", limits: { connect: false } } },
      ),
    ),
  ),
);

it.effect("uses a running tunnel's URL over the manual URL", () =>
  Effect.gen(function* () {
    const publicAccess = yield* PublicAccess.PublicAccess;
    yield* publicAccess.supervise(local);
    yield* firstStatus((status) => status.tunnel.state === "running");
    assert.deepEqual(
      yield* publicAccess.resolveUrl,
      Option.some("https://senators-declared-hartford-few.trycloudflare.com"),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      layerFor(
        { url: "https://hooks.example.com", tunnel: { provider: "cloudflared" } },
        {
          spawner: ChildProcessSpawner.make(() =>
            Effect.succeed(
              handle({
                output:
                  "2026-12-16T11:46:54Z INF |  https://senators-declared-hartford-few.trycloudflare.com   |\n",
                exitCode: Effect.never,
              }),
            ),
          ),
        },
      ),
    ),
  ),
);

it.effect("fails when the tunnel never reports a URL", () =>
  Effect.gen(function* () {
    const waiting = yield* Deferred.make<void>();
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        handle({
          exitCode: Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never)),
        }),
      ),
    );
    yield* Effect.gen(function* () {
      const publicAccess = yield* PublicAccess.PublicAccess;
      yield* publicAccess.supervise(local);
      // The URL wait starts in the same step that first awaits the exit code.
      yield* Deferred.await(waiting);
      yield* TestClock.adjust("45 seconds");
      const failed = yield* firstStatus((status) => status.tunnel.state === "failed");
      assert.deepEqual(
        Option.map(failed, (status) => status.tunnel),
        Option.some({
          state: "failed" as const,
          provider: "ngrok" as const,
          error: "Did not report a public URL within 45 seconds.",
        }),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(layerFor({ tunnel: { provider: "ngrok" } }, { spawner })),
    );
  }),
);

it.effect("reports a tunnel CLI that is not installed", () =>
  Effect.gen(function* () {
    const publicAccess = yield* PublicAccess.PublicAccess;
    yield* publicAccess.supervise(local);
    const missing = yield* firstStatus((status) => status.tunnel.state === "cli-missing");
    assert.isTrue(Option.isSome(missing));
  }).pipe(
    Effect.scoped,
    Effect.provide(
      layerFor(
        { tunnel: { provider: "zrok" } },
        {
          spawner: ChildProcessSpawner.make(() =>
            Effect.fail(
              PlatformError.systemError({
                _tag: "NotFound",
                module: "ChildProcess",
                method: "spawn",
              }),
            ),
          ),
        },
      ),
    ),
  ),
);

it.effect("keeps the tunnel off under a refusing policy and turns off a Funnel left on", () =>
  Effect.gen(function* () {
    const firstArgs = yield* Deferred.make<ReadonlyArray<string>>();
    const spawner = ChildProcessSpawner.make((command) =>
      Deferred.succeed(
        firstArgs,
        command._tag === "StandardCommand" ? command.args.map(String) : [],
      ).pipe(Effect.as(handle({}))),
    );
    yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fileSystem.makeDirectory(config.stateDir, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(config.stateDir, PublicAccess.FUNNEL_MARKER_FILE),
        "8443",
      );
      yield* (yield* PublicAccess.PublicAccess).supervise(local);
      // Allowed, the same Funnel would stay on and the first command would turn it on again.
      assert.deepEqual(yield* Deferred.await(firstArgs), funnelOffArgs(8443));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerFor(
          { tunnel: { provider: "tailscale-funnel" } },
          {
            policy: { schemaVersion: 1, organization: "Acme", limits: { connect: false } },
            spawner,
          },
        ),
      ),
    );
  }),
);
