import { SourceControlProviderKind, type VcsError, VcsProcessSpawnError } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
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

const makeLayerDiscovery = (processRun: typeof run) =>
  Layer.effect(
    SourceControlProviderRegistry.SourceControlProviderRegistry,
    SourceControlProviderRegistry.makeWithProviders(
      defaultDiscoveries.map((discovery) => ({
        kind: discovery.kind,
        provider: fakeSourceControlProvider(discovery.kind),
        discovery,
      })),
    ),
  ).pipe(
    Layer.provideMerge(TestSourceControlHost.layer({ process: { run: processRun } })),
    Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
    Layer.provideMerge(VcsDriverRegistry.layer),
    Layer.provideMerge(
      Layer.succeed(VcsProcess.VcsProcess, VcsProcess.VcsProcess.of({ run: processRun })),
    ),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-source-control-discovery-" }),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const layerDiscovery = makeLayerDiscovery(run);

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
  "coalesces concurrent discovery, caches it for two minutes, and refreshes on demand",
  () =>
    Effect.gen(function* () {
      const runs = yield* Ref.make(0);
      const countingRun: typeof run = (input) =>
        Ref.update(runs, (count) => count + 1).pipe(Effect.andThen(run(input)));
      yield* Effect.gen(function* () {
        const discovery = yield* SourceControlDiscovery.SourceControlDiscovery;

        const [first, second] = yield* Effect.all([discovery.discover, discovery.discover], {
          concurrency: "unbounded",
        });
        assert.deepStrictEqual(first, second);
        const initialRuns = yield* Ref.get(runs);
        assert.isAbove(initialRuns, 0);

        yield* discovery.discover;
        assert.equal(yield* Ref.get(runs), initialRuns);

        yield* TestClock.adjust("2 minutes");
        yield* discovery.discover;
        const afterTtl = yield* Ref.get(runs);
        assert.isAbove(afterTtl, initialRuns);

        yield* discovery.refresh;
        assert.isAbove(yield* Ref.get(runs), afterTtl);
      }).pipe(
        Effect.provide(
          SourceControlDiscovery.layer.pipe(Layer.provide(makeLayerDiscovery(countingRun))),
        ),
        Effect.provideService(SpawnExecutableResolution, onPath),
      );
    }),
);

it.effect(
  "keeps the discovery cache across unrelated settings changes and invalidates on discovery settings changes",
  () =>
    Effect.gen(function* () {
      const runs = yield* Ref.make(0);
      const processed = yield* Queue.unbounded<void>();
      const countingRun: typeof run = (input) =>
        Ref.update(runs, (count) => count + 1).pipe(Effect.andThen(run(input)));
      const baseLayer = makeLayerDiscovery(countingRun);
      const wrappedSettingsLayer = Layer.effect(
        ServerSettings.ServerSettingsService,
        Effect.gen(function* () {
          const base = yield* ServerSettings.ServerSettingsService;
          return {
            ...base,
            subscribeChanges: base.subscribeChanges.pipe(
              Effect.map((stream) =>
                stream.pipe(
                  Stream.flatMap((next) =>
                    Stream.concat(
                      Stream.make(next),
                      Stream.fromEffectDrain(Queue.offer(processed, undefined)),
                    ),
                  ),
                ),
              ),
            ),
          };
        }),
      ).pipe(Layer.provide(baseLayer));
      const serviceLayer = Layer.merge(baseLayer, wrappedSettingsLayer);

      yield* Effect.gen(function* () {
        const discovery = yield* SourceControlDiscovery.SourceControlDiscovery;
        const settings = yield* ServerSettings.ServerSettingsService;

        yield* discovery.discover;
        const initialRuns = yield* Ref.get(runs);
        assert.isAbove(initialRuns, 0);

        yield* settings.updateSettings({ autoDeleteMergedBranches: true });
        yield* Queue.take(processed);
        yield* discovery.discover;
        assert.equal(yield* Ref.get(runs), initialRuns);

        yield* settings.updateSettings({
          sourceControlHosts: { github: { hosts: { "github.com": { enabled: false } } } },
        });
        yield* Queue.take(processed);
        yield* discovery.discover;
        assert.isAbove(yield* Ref.get(runs), initialRuns);
      }).pipe(
        Effect.provide(
          Layer.merge(SourceControlDiscovery.layer.pipe(Layer.provide(serviceLayer)), serviceLayer),
        ),
        Effect.provideService(SpawnExecutableResolution, onPath),
      );
    }),
);
