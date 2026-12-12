import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ServerConfig from "../config.ts";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { SourceControlProviderKind } from "@t3tools/contracts";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import { fakeSourceControlDriverInstance } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { FetchHttpClient } from "effect/http";

import {
  probeSourceControlProvider,
  refineUnknownRemoteProvider,
} from "@t3tools/source-control-core/server/discovery";
import { SourceControlHost } from "@t3tools/source-control-core/server/SourceControlHost";
import * as BuiltInDrivers from "./builtInDrivers.ts";
import { sourceControlDefinitions } from "./sourceControlDefinitions.ts";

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
  const registration = (name: string) => ({
    kind: kind(name),
    load: async () => ({
      driver: {
        kind: kind(name),
        definition: { ...sourceControlDefinitions.get(kind("github")), kind: kind(name) },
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
      },
    }),
  });
  return { built, closed, failing, registration };
}

it.effect(
  "loads selected drivers once, retries failed loads, and exposes loaded instances in order",
  () => {
    const { built, closed, failing, registration } = setup();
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
      const example = registration("example");
      const registrations = [example, registration("gitlab")];
      const drivers = yield* BuiltInDrivers.makeFromRegistrations(registrations).pipe(
        Effect.provideService(Scope.Scope, scope),
      );
      assert.deepStrictEqual(drivers.kinds, [kind("example"), kind("gitlab")]);
      assert.deepStrictEqual(drivers.loaded(), []);
      assert.isTrue(
        Exit.hasDies(
          yield* Effect.exit(
            BuiltInDrivers.makeFromRegistrations([example, example]).pipe(
              Effect.provideService(Scope.Scope, scope),
            ),
          ),
        ),
      );
      const mismatch = yield* BuiltInDrivers.makeFromRegistrations([
        { ...example, kind: kind("other") },
      ]).pipe(Effect.provideService(Scope.Scope, scope));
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

it.effect("discovers an installed adapter and reads a review through its subprocess protocol", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const directory = path.join(home, "plugins", "source-control", "example");
    yield* fs.makeDirectory(directory, { recursive: true });
    yield* fs.writeFileString(
      path.join(directory, "plugin.json"),
      '{"apiVersion":1,"id":"example","label":"Example reviews","hosts":["git.example.test"]}',
    );
    yield* fs.writeFileString(
      path.join(directory, "index.mjs"),
      `
      import { json } from "node:stream/consumers";
      const input = await json(process.stdin);
      if (input.apiVersion !== 1 || input.operation !== "lookupReview" || input.commit !== "abc123" || input.branch !== "topic" || input.repository !== "team/repo") process.exit(1);
      console.log(JSON.stringify({number:7,title:"Example review",url:"https://git.example.test/reviews/7",baseBranch:"main",state:"open"}));
    `,
    );
    const drivers = yield* BuiltInDrivers.make.pipe(
      Effect.provide(ServerConfig.layerTest(home, home)),
    );
    const plugin = yield* drivers.get(kind("example"));
    assert.ok(plugin);
    const { process } = yield* SourceControlHost;
    const item = yield* probeSourceControlProvider({ spec: plugin.discovery, cwd: home, process });
    assert.strictEqual(item.reviewLookupOnly, true);
    const remoteUrl = "git@git.example.test:team/repo.git";
    const context = {
      remoteName: "origin",
      remoteUrl,
      provider: {
        kind: kind("unknown"),
        name: "git.example.test",
        baseUrl: "https://git.example.test",
      },
    };
    const { provider: info } = yield* refineUnknownRemoteProvider({
      specs: [plugin.discovery],
      cwd: home,
      context,
      process,
    });
    assert.strictEqual(info?.kind, "example");
    assert.deepStrictEqual(
      (yield* plugin.sourceControl.listChangeRequests({
        cwd: home,
        context,
        headSelector: "topic",
        state: "open",
      })).map(({ number, title, url }) => ({ number, title, url })),
      [{ number: 7, title: "Example review", url: "https://git.example.test/reviews/7" }],
    );
  }).pipe(
    Effect.provide(
      Layer.merge(
        sharedTestLayers,
        TestSourceControlHost.layerWithRealGit({
          git: { resolveCommit: () => Effect.succeed({ commitSha: "abc123" }) },
        }),
      ),
    ),
  ),
);
