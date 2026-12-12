import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ServerConfig from "../config.ts";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { SourceControlProviderKind } from "@t3tools/contracts";
import { probeSourceControlProvider } from "@t3tools/source-control-core/server/discovery";
import { SourceControlHost } from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import { fakeSourceControlDriverInstance } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { FetchHttpClient } from "effect/http";

import * as BuiltInDrivers from "./builtInDrivers.ts";
import { sourceControlPluginApi } from "./pluginApi.ts";
import {
  installedSourceControlClientDefinitions,
  sourceControlDefinitions,
  useInstalledSourceControlDefinitions,
} from "./sourceControlDefinitions.ts";

const kind = SourceControlProviderKind.make;
const sharedTestLayers = Layer.mergeAll(
  NodeServices.layer,
  FetchHttpClient.layer,
  NodeCrypto.layer,
  SourceControlRateLimit.layer,
  FeatureFlags.layerTest(),
);

const layerTest = Layer.merge(sharedTestLayers, TestSourceControlHost.layer());

function setup() {
  const built: string[] = [];
  const closed: string[] = [];
  const failing = new Set<string>();
  const plugin = (name: string, driverKind = name) => {
    const definition = { ...sourceControlDefinitions.get(kind("github")), kind: kind(name) };
    return {
      apiVersion: 1 as const,
      definition,
      loadDriver: async () => ({
        kind: kind(driverKind),
        definition,
        make: Effect.gen(function* () {
          const flags = yield* FeatureFlags.FeatureFlags;
          assert.isFalse(flags.tanstackSource);
          if (failing.delete(name)) return yield* Effect.die(new Error(`${name} failed to load`));
          built.push(name);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              closed.push(name);
            }),
          );
          return fakeSourceControlDriverInstance(name);
        }),
      }),
    };
  };
  return { built, closed, failing, plugin };
}

it.effect(
  "loads selected drivers once, retries failed loads, and exposes loaded instances in order",
  () => {
    const { built, closed, failing, plugin } = setup();
    return Effect.gen(function* () {
      const scope = yield* Scope.make();
      const builtIns = yield* BuiltInDrivers.make.pipe(
        Effect.provide(ServerConfig.layerTest("/tmp", { prefix: "driver-registry-" })),
        Effect.provideService(Scope.Scope, scope),
      );
      assert.deepStrictEqual(
        builtIns.kinds,
        sourceControlDefinitions.definitions
          .map(({ kind }) => kind)
          .filter((kind) => kind !== "tanstack-source"),
      );
      assert.strictEqual(yield* builtIns.get(kind("tanstack-source")), null);
      const example = plugin("example");
      const drivers = yield* BuiltInDrivers.makeFromPlugins([example, plugin("gitlab")]).pipe(
        Effect.provideService(Scope.Scope, scope),
      );
      assert.deepStrictEqual(drivers.kinds, [kind("example"), kind("gitlab")]);
      assert.deepStrictEqual(drivers.loaded(), []);
      assert.isTrue(
        Exit.hasDies(
          yield* Effect.exit(
            BuiltInDrivers.makeFromPlugins([example, example]).pipe(
              Effect.provideService(Scope.Scope, scope),
            ),
          ),
        ),
      );
      const mismatch = yield* BuiltInDrivers.makeFromPlugins([plugin("other", "example")]).pipe(
        Effect.provideService(Scope.Scope, scope),
      );
      assert.isTrue(Exit.hasDies(yield* Effect.exit(mismatch.get(kind("other")))));
      assert.strictEqual(yield* drivers.get(kind("missing")), null);
      assert.deepStrictEqual(built, []);
      failing.add("gitlab");
      assert.isTrue(Exit.hasDies(yield* Effect.exit(drivers.get(kind("gitlab")))));
      const gitlab = yield* drivers.get(kind("gitlab"));
      const [first, second] = yield* Effect.all(
        [drivers.get(kind("example")), drivers.get(kind("example"))],
        { concurrency: "unbounded" },
      );
      assert.ok(first);
      assert.ok(gitlab);
      assert.strictEqual(first, second);
      assert.deepStrictEqual(built, ["gitlab", "example"]);
      assert.deepStrictEqual(drivers.loaded(), [first, gitlab]);
      assert.deepStrictEqual(closed, []);
      yield* Scope.close(scope, Exit.void);
      assert.deepStrictEqual(closed.sort(), ["example", "gitlab"]);
    }).pipe(Effect.provide(layerTest));
  },
);

const EXAMPLE_PLUGIN = `
export default (t3) => {
  const { Effect } = t3;
  const kind = t3.SourceControlProviderKind.make("example");
  const label = "Example reviews";
  const definition = t3.Definition.defineSourceControl({
    ...t3.Definition.UNKNOWN_SOURCE_CONTROL_CLIENT,
    kind,
    label,
    pickerLabel: label,
    publicHost: "git.example.test",
    cliSignIn: { command: "example-cli login" },
    changeRequestUrlPatterns: [{ host: "git.example.test", path: "/reviews/{repository}/{number}" }],
    changeRequestUrlTemplate: "https://git.example.test/reviews/{repository}/{number}",
    recognizeRemote: (remote) =>
      remote.host === "git.example.test" ? { kind, name: label, baseUrl: "https://git.example.test" } : null,
  });
  return t3.defineSourceControlPlugin({
    apiVersion: 1,
    definition,
    loadDriver: async () =>
      t3.Driver.defineSourceControlDriver({
        kind,
        definition,
        make: Effect.gen(function* () {
          const { git } = yield* t3.SourceControlHost.SourceControlHost;
          return {
            sourceControl: {
              ...t3.unsupportedProvider(kind),
              listChangeRequests: (input) =>
                git.resolveCommit({ cwd: input.cwd, revision: input.headSelector }).pipe(
                  Effect.map(({ commitSha }) => [{
                    provider: kind,
                    number: 7,
                    title: "Example review",
                    url: "https://git.example.test/reviews/7",
                    baseRefName: "main",
                    headRefName: input.headSelector,
                    headSha: commitSha,
                    state: "open",
                    updatedAt: t3.Option.none(),
                  }]),
                  Effect.mapError((cause) => new t3.SourceControlProviderError({
                    provider: kind,
                    operation: "listChangeRequests",
                    cwd: input.cwd,
                    detail: "Cannot read the branch.",
                    cause,
                  })),
                ),
            },
            discovery: {
              type: "api",
              kind,
              label,
              installHint: label,
              probeAuth: Effect.succeed(t3.Discovery.providerAuth({ status: "authenticated" })),
            },
            pullRequests: null,
          };
        }),
      }),
  });
};
`;

it.effect("loads an installed plugin from the server home like a bundled one", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const install = Effect.fn(function* (name: string, source: string) {
      const directory = path.join(home, "plugins", "source-control", name);
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.writeFileString(path.join(directory, "plugin.mjs"), source);
    });
    yield* install("example", EXAMPLE_PLUGIN);
    yield* install("misnamed", EXAMPLE_PLUGIN);
    yield* install(
      "broken",
      `export default () => ({ apiVersion: 1, definition: { kind: "broken" }, loadDriver: async () => ({}) });`,
    );
    const drivers = yield* BuiltInDrivers.make.pipe(
      Effect.provide(ServerConfig.layerTest(home, home)),
    );
    assert.deepStrictEqual(drivers.kinds.slice(-2), [kind("azure-devops"), kind("example")]);
    const remoteUrl = "git@git.example.test:team/repo.git";
    assert.strictEqual(sourceControlDefinitions.recognizeRemote(remoteUrl)?.kind, "example");
    assert.deepStrictEqual(
      installedSourceControlClientDefinitions().map((entry) => ({
        kind: entry.kind,
        publicHost: entry.publicHost,
        cliSignIn: entry.cliSignIn,
        changeRequestUrlPatterns: entry.changeRequestUrlPatterns,
        changeRequestUrlTemplate: entry.changeRequestUrlTemplate,
      })),
      [
        {
          kind: kind("example"),
          publicHost: "git.example.test",
          cliSignIn: { command: "example-cli login" },
          changeRequestUrlPatterns: [
            { host: "git.example.test", path: "/reviews/{repository}/{number}" },
          ],
          changeRequestUrlTemplate: "https://git.example.test/reviews/{repository}/{number}",
        },
      ],
    );
    assert.ok(sourceControlPluginApi.PullRequestProvider);
    assert.ok(sourceControlPluginApi.PullRequestChecks);

    const plugin = yield* drivers.get(kind("example"));
    assert.ok(plugin);
    const { process } = yield* SourceControlHost;
    const item = yield* probeSourceControlProvider({ spec: plugin.discovery, cwd: home, process });
    assert.deepStrictEqual(
      [item.label, item.status, item.auth.status],
      ["Example reviews", "available", "authenticated"],
    );
    assert.deepStrictEqual(
      (yield* plugin.sourceControl.listChangeRequests({
        cwd: home,
        headSelector: "topic",
        state: "open",
      })).map(({ number, title, headSha }) => ({ number, title, headSha })),
      [{ number: 7, title: "Example review", headSha: "abc123" }],
    );
  }).pipe(
    Effect.ensuring(Effect.sync(() => useInstalledSourceControlDefinitions([]))),
    Effect.provide(
      Layer.merge(
        sharedTestLayers,
        TestSourceControlHost.layer({
          git: { resolveCommit: () => Effect.succeed({ commitSha: "abc123" }) },
        }),
      ),
    ),
  ),
);
