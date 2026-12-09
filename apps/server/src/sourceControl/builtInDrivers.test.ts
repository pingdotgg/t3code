import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { SourceControlProviderKind } from "@t2code/contracts/sourceControl";
import type { SourceControlDriverInstance } from "@t2code/source-control-core/server/driver";
import * as SourceControlRateLimit from "@t2code/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@t2code/source-control-testing/TestSourceControlHost";
import { fakeSourceControlDriverInstance } from "@t2code/source-control-testing/fakeSourceControlDriver";
import * as FeatureFlags from "@t2code/shared/FeatureFlags";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as BuiltInDrivers from "./builtInDrivers.ts";
import { sourceControlDefinitions } from "./sourceControlDefinitions.ts";

const mock = vi.hoisted(() => ({
  make: undefined as
    | ((
        kind: string,
      ) => Effect.Effect<
        SourceControlDriverInstance,
        never,
        Scope.Scope | FeatureFlags.FeatureFlags
      >)
    | undefined,
}));
vi.mock("@t2code/source-control-github/server/driver", async () => {
  const Effect = await import("effect/Effect");
  return { driver: { make: Effect.suspend(() => mock.make!("github")) } };
});
vi.mock("@t2code/source-control-gitlab/server/driver", async () => {
  const Effect = await import("effect/Effect");
  return { driver: { make: Effect.suspend(() => mock.make!("gitlab")) } };
});

const kind = SourceControlProviderKind.make;
const layerTest = Layer.mergeAll(
  NodeServices.layer,
  FetchHttpClient.layer,
  NodeCrypto.layer,
  TestSourceControlHost.layer(),
  SourceControlRateLimit.layer,
  FeatureFlags.layerTest(),
);

function setup() {
  const built: string[] = [];
  const closed: string[] = [];
  const failing = new Set<string>();
  mock.make = (name) =>
    Effect.gen(function* () {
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
    });
  return { built, closed, failing };
}

it.effect(
  "loads selected drivers once, retries failed loads, and exposes loaded instances in order",
  () => {
    const { built, closed, failing } = setup();
    return Effect.gen(function* () {
      const scope = yield* Scope.make();
      const drivers = yield* BuiltInDrivers.make.pipe(Effect.provideService(Scope.Scope, scope));
      assert.deepStrictEqual(
        drivers.kinds,
        sourceControlDefinitions.definitions
          .map(({ kind }) => kind)
          .filter((kind) => kind !== "tanstack-source"),
      );
      assert.deepStrictEqual(drivers.loaded(), []);
      assert.strictEqual(yield* drivers.get(kind("tanstack-source")), null);
      assert.strictEqual(yield* drivers.get(kind("missing")), null);
      assert.deepStrictEqual(built, []);
      failing.add("gitlab");
      assert.isTrue(Exit.hasDies(yield* Effect.exit(drivers.get(kind("gitlab")))));
      const gitlab = yield* drivers.get(kind("gitlab"));
      const [first, second] = yield* Effect.all(
        [drivers.get(kind("github")), drivers.get(kind("github"))],
        { concurrency: "unbounded" },
      );
      assert.ok(first);
      assert.ok(gitlab);
      assert.strictEqual(first, second);
      assert.deepStrictEqual(built, ["gitlab", "github"]);
      assert.deepStrictEqual(drivers.loaded(), [first, gitlab]);
      assert.deepStrictEqual(closed, []);
      yield* Scope.close(scope, Exit.void);
      assert.deepStrictEqual(closed.sort(), ["github", "gitlab"]);
    }).pipe(Effect.provide(layerTest));
  },
);
