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

import * as BuiltInDrivers from "./builtInDrivers.ts";
import { sourceControlDefinitions } from "./sourceControlDefinitions.ts";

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
      const builtIns = yield* BuiltInDrivers.make.pipe(Effect.provideService(Scope.Scope, scope));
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
