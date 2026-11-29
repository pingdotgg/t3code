import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { SourceControlProviderKind } from "@t3tools/contracts";
import type { SourceControlDriverInstance } from "@t3tools/source-control-core/server/driver";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import { fakeSourceControlDriverInstance } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { FetchHttpClient } from "effect/http";

import * as SourceControlSignIn from "./SourceControlSignIn.ts";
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
vi.mock("@t3tools/source-control-github/server/driver", async () => {
  const Effect = await import("effect/Effect");
  return { driver: { make: Effect.suspend(() => mock.make!("github")) } };
});
vi.mock("@t3tools/source-control-gitlab/server/driver", async () => {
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
  mock.make = (name) =>
    Effect.gen(function* () {
      const flags = yield* FeatureFlags.FeatureFlags;
      assert.isFalse(flags.tanstackSource);
      built.push(name);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          closed.push(name);
        }),
      );
      return fakeSourceControlDriverInstance(name);
    });
  return { built, closed };
}

it.effect("loads selected drivers once and exposes loaded instances in definition order", () => {
  const { built, closed } = setup();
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
});

it.effect(
  "keeps pending initialization in the server scope after its first caller is interrupted",
  () => {
    const { built, closed } = setup();
    return Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const original = mock.make!;
      mock.make = (name) =>
        Effect.gen(function* () {
          const instance = yield* original(name);
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
          return instance;
        });
      const scope = yield* Scope.make();
      const drivers = yield* BuiltInDrivers.make.pipe(Effect.provideService(Scope.Scope, scope));
      const first = yield* drivers
        .get(kind("github"))
        .pipe(Effect.provide(FeatureFlags.layerTest({ tanstackSource: true })), Effect.forkChild);
      yield* Deferred.await(started);
      yield* Fiber.interrupt(first);
      assert.deepStrictEqual(closed, []);
      yield* Deferred.succeed(release, undefined);
      const instance = yield* drivers.get(kind("github"));
      assert.ok(instance);
      assert.deepStrictEqual(drivers.loaded(), [instance]);
      assert.deepStrictEqual(built, ["github"]);
      yield* Scope.close(scope, Exit.void);
      assert.deepStrictEqual(closed, ["github"]);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect("closes a failed attempt and retries construction", () => {
  const { built, closed } = setup();
  const original = mock.make!;
  mock.make = (name) =>
    original(name).pipe(
      Effect.filterOrElse(
        () => built.length !== 1,
        () => Effect.die("failed construction"),
      ),
    );
  return Effect.gen(function* () {
    const scope = yield* Scope.make();
    const drivers = yield* BuiltInDrivers.make.pipe(Effect.provideService(Scope.Scope, scope));
    assert.isTrue(Exit.isFailure(yield* Effect.exit(drivers.get(kind("github")))));
    assert.deepStrictEqual(closed, ["github"]);
    assert.deepStrictEqual(drivers.loaded(), []);
    const instance = yield* drivers.get(kind("github"));
    assert.ok(instance);
    assert.deepStrictEqual(drivers.loaded(), [instance]);
    assert.deepStrictEqual(built, ["github", "github"]);
    yield* Scope.close(scope, Exit.void);
    assert.deepStrictEqual(closed, ["github", "github"]);
  }).pipe(Effect.provide(layerTest));
});

it.effect("shares sign-in, access and stars through the selected driver's instance", () => {
  const { built } = setup();
  const calls: string[] = [];
  const original = mock.make!;
  mock.make = (name) =>
    Effect.gen(function* () {
      const instance = yield* original(name);
      let started = false;
      return {
        ...instance,
        signIn: {
          start: (host) =>
            Effect.sync(() => {
              calls.push(`start ${host}`);
              started = true;
              return {
                userCode: "code",
                verificationUri: "https://github.com/login",
                expiresAt: 10,
              };
            }),
          wait: (host) =>
            Effect.sync(() => {
              calls.push(`wait ${host}`);
              assert.isTrue(started);
              return { account: "grey" };
            }),
          cancel: (host) =>
            Effect.sync(() => {
              calls.push(`cancel ${host}`);
              assert.isTrue(started);
              started = false;
            }),
          access: () => Effect.succeed("covered" as const),
        },
        isRepositoryStarred: () => Effect.succeed(true),
        starRepository: () => Effect.succeed(true),
      };
    });
  return Effect.gen(function* () {
    const drivers = yield* BuiltInDrivers.make;
    const signIn = yield* SourceControlSignIn.SourceControlSignIn.pipe(
      Effect.provide(
        SourceControlSignIn.layer.pipe(
          Layer.provide(Layer.succeed(BuiltInDrivers.SourceControlDrivers, drivers)),
        ),
      ),
    );
    const input = { provider: kind("github"), host: "github.com" };
    yield* signIn.start(input);
    assert.deepStrictEqual(yield* signIn.wait(input), { account: "grey" });
    assert.deepStrictEqual(yield* signIn.access({ ...input, repository: "grey/t3code" }), {
      status: "covered",
    });
    assert.isTrue(yield* signIn.starred({ ...input, repository: "grey/t3code" }));
    assert.isTrue(yield* signIn.star({ ...input, repository: "grey/t3code" }));
    yield* signIn.cancel(input);
    assert.deepStrictEqual(built, ["github"]);
    assert.deepStrictEqual(calls, ["start github.com", "wait github.com", "cancel github.com"]);
    assert.isTrue(
      Exit.isFailure(
        yield* Effect.exit(
          signIn.start({ provider: kind("tanstack-source"), host: "source.tanstack.com" }),
        ),
      ),
    );
  }).pipe(Effect.provide(layerTest));
});
