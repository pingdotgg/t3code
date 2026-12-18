import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  installedAddon,
  installedExtension,
  isExtensionAvailable,
} from "@t3tools/contracts";
import { resetInstalledExtensionForTest } from "../../../../packages/contracts/src/testing/extension.ts";
import { registerServerExtension as noExtension } from "@t3tools/extension/server";
import type { ExtensionContracts, ExtensionError } from "@t3tools/extension-api";
import type { RegisterServerExtension } from "@t3tools/extension-api/server";
import * as Deferred from "effect/Deferred";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import { extensionContracts } from "../../../../packages/extension-api/fixtures/example/contracts.ts";
import { registerServerExtension } from "../../../../packages/extension-api/fixtures/example/server.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SignedHttpClient from "../signedHttp/SignedHttpClient.ts";
import * as ServerExtensionHost from "./ServerExtensionHost.ts";

const example = registerServerExtension as unknown as RegisterServerExtension;

const services = Layer.mergeAll(
  Layer.succeed(SignedHttpClient.SignedHttpClient, {
    baseUrl: Effect.succeedNone,
  } as unknown as SignedHttpClient.SignedHttpClient["Service"]),
  Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-extension")),
  } as unknown as ServerEnvironment.ServerEnvironment["Service"]),
  ServerSecretStore.layer,
).pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-extension-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const contracts = extensionContracts as unknown as ExtensionContracts;

const host = (register: RegisterServerExtension) =>
  ServerExtensionHost.make(contracts, register).pipe(Effect.scoped, Effect.provide(services));

const call = (
  handlers: Readonly<Record<string, unknown>>,
  tag: string,
  payload: unknown,
): Effect.Effect<unknown, ExtensionError> =>
  (handlers[tag] as (payload: unknown, options: unknown) => Effect.Effect<unknown, ExtensionError>)(
    payload,
    {},
  );

it.effect("without an extension, nothing is registered", () =>
  Effect.gen(function* () {
    const running = yield* ServerExtensionHost.make(null, noExtension).pipe(
      Effect.provide(services),
    );
    assert.isTrue(Option.isNone(running.activeId));
    assert.deepStrictEqual(Object.keys(running.rpcHandlers), []);
    assert.lengthOf(running.tools, 0);
  }),
);

it.effect("runs the example extension: its RPCs, settings and agent tool", () =>
  Effect.gen(function* () {
    const running = yield* host(example);
    assert.deepStrictEqual(running.activeId, Option.some("example"));
    assert.deepStrictEqual(yield* call(running.rpcHandlers, "ext.example.ping", { name: "Ada" }), {
      greeting: "Hello, Ada",
      environmentId: "environment-extension",
    });
    assert.deepStrictEqual(
      yield* call(running.rpcHandlers, "ext.example.rename", { name: "Grace" }),
      { name: "Grace" },
    );
    const refused = yield* call(running.rpcHandlers, "ext.example.rename", { name: " " }).pipe(
      Effect.match({ onFailure: (error) => error.code, onSuccess: () => "succeeded" }),
    );
    assert.strictEqual(refused, "invalid_request");
    assert.deepStrictEqual(
      running.tools.map((tool) => [tool.name, tool.access]),
      [["ext_example_greet", "read"]],
    );
    assert.deepStrictEqual(yield* running.tools[0]!.handle({ name: "Lin" }), {
      greeting: "Hello, Lin",
    });
  }),
);

it.effect("disables an extension whose registration is incomplete, and keeps going", () =>
  Effect.gen(function* () {
    const failing: RegisterServerExtension = () => Effect.fail("boom");
    const partial: RegisterServerExtension = (ctx) =>
      ctx.handle({ "ext.example.ping": () => Effect.succeed({}) } as never);
    const badTool: RegisterServerExtension = (ctx) =>
      Effect.andThen(
        ctx.handle({
          "ext.example.ping": () => Effect.succeed({}),
          "ext.example.rename": () => Effect.succeed({}),
        } as never),
        ctx.addAgentTool({
          name: "greet",
          description: "",
          parameters: undefined as never,
          success: undefined as never,
          access: "read",
          handle: () => Effect.succeed({}),
        }),
      );
    for (const register of [failing, partial, badTool]) {
      const running = yield* host(register);
      assert.isTrue(Option.isNone(running.activeId));
      assert.lengthOf(running.tools, 0);
      const exit = yield* Effect.exit(call(running.rpcHandlers, "ext.example.ping", { name: "x" }));
      assert.isTrue(Exit.hasDies(exit));
    }
  }),
);

const ADDON = { manifestSha256: "a".repeat(64), truhubVersion: "0.0.0-test" };

/**
 * Runs `body` on the test clock, which reports each wait of one of `durations` as it begins.
 * `pass(d)` waits for a wait of `d` to begin, then moves the clock past it: a deadline passes only
 * once something is waiting on it, and no real time goes by.
 */
const withDeadlines = <A, E, R>(
  durations: ReadonlyArray<Duration.Input>,
  body: (pass: (duration: Duration.Input) => Effect.Effect<void>) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const testClock = yield* TestClock.testClockWith(Effect.succeed);
    const millis = (duration: Duration.Input) =>
      Duration.toMillis(Duration.fromInputUnsafe(duration));
    const watched = new Set(durations.map(millis));
    const started = yield* Queue.unbounded<number>();
    const clock: Clock.Clock = {
      ...testClock,
      sleep: (duration) =>
        Effect.suspend(() =>
          watched.has(Duration.toMillis(duration))
            ? Queue.offer(started, Duration.toMillis(duration))
            : Effect.void,
        ).pipe(Effect.andThen(testClock.sleep(duration))),
    };
    const pass = (duration: Duration.Input) =>
      Effect.gen(function* () {
        assert.strictEqual(yield* Queue.take(started), millis(duration));
        yield* TestClock.adjust(duration);
      });
    return yield* body(pass).pipe(Effect.provideService(Clock.Clock, clock));
  });

describe.runIf(installedExtension() === null)("a runtime add-on in the host", () => {
  it.effect("closes what a failed registration started, and keeps nothing of it", () =>
    Effect.gen(function* () {
      const extensionHost = yield* ServerExtensionHost.makeHost(null, noExtension);
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const leaky: RegisterServerExtension = () =>
        Effect.forkScoped(
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          ),
        ).pipe(Effect.andThen(Deferred.await(started)), Effect.andThen(Effect.fail("boom")));
      assert.isFalse(yield* extensionHost.install(contracts, leaky, ADDON));
      yield* Deferred.await(interrupted);
      assert.isNull(installedExtension());
      assert.isTrue(Option.isNone((yield* extensionHost.current).activeId));
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.effect(
    "stops what the add-on started when access is lost, and registers it afresh after",
    () =>
      Effect.gen(function* () {
        const extensionHost = yield* ServerExtensionHost.makeHost(null, noExtension);
        let registrations = 0;
        const started = yield* Queue.unbounded<number>();
        const interrupted = yield* Queue.unbounded<number>();
        const background: RegisterServerExtension = (ctx) => {
          registrations += 1;
          const mine = registrations;
          return Effect.forkScoped(
            Queue.offer(started, mine).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Queue.offer(interrupted, mine)),
            ),
          ).pipe(
            // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the example's registration, typed as any extension's
            Effect.andThen(example(ctx)),
          );
        };
        assert.isTrue(yield* extensionHost.install(contracts, background, ADDON));
        assert.strictEqual(yield* Queue.take(started), 1);

        assert.isFalse(yield* extensionHost.setAvailable(false));
        assert.strictEqual(yield* Queue.take(interrupted), 1);

        assert.isTrue(yield* extensionHost.setAvailable(true));
        assert.strictEqual(registrations, 2);
        assert.strictEqual(yield* Queue.take(started), 2);
        // What sockets and agent sessions already hold reaches the new registration.
        const tool = (yield* extensionHost.current).tools[0]!;
        assert.deepStrictEqual(yield* tool.handle({ name: "Lin" }), { greeting: "Hello, Lin" });
      }).pipe(
        Effect.scoped,
        Effect.provide(services),
        Effect.ensuring(Effect.sync(resetInstalledExtensionForTest)),
      ),
  );

  it.effect("turns the add-on off even when its own cleanup throws", () =>
    Effect.gen(function* () {
      const extensionHost = yield* ServerExtensionHost.makeHost(null, noExtension);
      const throwsOnCleanup: RegisterServerExtension = (ctx) =>
        Effect.addFinalizer(() => Effect.die(new Error("the add-on's cleanup threw"))).pipe(
          // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the example's registration, typed as any extension's
          Effect.andThen(example(ctx)),
        );
      assert.isTrue(yield* extensionHost.install(contracts, throwsOnCleanup, ADDON));

      assert.isFalse(yield* extensionHost.setAvailable(false));
      assert.isFalse(isExtensionAvailable());
      assert.isTrue(Option.isNone((yield* extensionHost.current).activeId));
    }).pipe(
      Effect.scoped,
      Effect.provide(services),
      Effect.ensuring(Effect.sync(resetInstalledExtensionForTest)),
    ),
  );

  it.effect("turns the add-on off without waiting on a cleanup that never ends, and back on", () =>
    withDeadlines(["100 millis"], (pass) =>
      Effect.gen(function* () {
        const extensionHost = yield* ServerExtensionHost.makeHost(null, noExtension, {
          cleanupDeadline: "100 millis",
        });
        const cleaning = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let registrations = 0;
        // The first registration's cleanup waits until released; a finalizer cannot be interrupted.
        const hangsOnCleanup: RegisterServerExtension = (ctx) =>
          (++registrations === 1
            ? Effect.addFinalizer(() =>
                Deferred.succeed(cleaning, undefined).pipe(Effect.andThen(Deferred.await(release))),
              )
            : Effect.void
          ).pipe(
            // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the example's registration, typed as any extension's
            Effect.andThen(example(ctx)),
          );
        assert.isTrue(yield* extensionHost.install(contracts, hangsOnCleanup, ADDON));

        const off = yield* Effect.forkChild(extensionHost.setAvailable(false));
        yield* Deferred.await(cleaning);
        yield* pass("100 millis");
        assert.isFalse(yield* Fiber.join(off));
        assert.isFalse(isExtensionAvailable());
        assert.isTrue(Option.isNone((yield* extensionHost.current).activeId));
        // The cleanup holds nothing: access comes back while it still runs.
        assert.isTrue(yield* extensionHost.setAvailable(true));
        assert.strictEqual(registrations, 2);
        assert.isTrue(Option.isNone(yield* Deferred.poll(release)));
        yield* Deferred.succeed(release, undefined);
      }),
    ).pipe(
      Effect.scoped,
      Effect.provide(services),
      Effect.ensuring(Effect.sync(resetInstalledExtensionForTest)),
    ),
  );

  it.effect("holds no lock while it waits for the add-on's cleanup", () =>
    withDeadlines(["10 seconds"], (pass) =>
      Effect.gen(function* () {
        const extensionHost = yield* ServerExtensionHost.makeHost(null, noExtension, {
          cleanupDeadline: "10 seconds",
        });
        const cleaning = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let registrations = 0;
        const hangsOnCleanup: RegisterServerExtension = (ctx) =>
          (++registrations === 1
            ? Effect.addFinalizer(() =>
                Deferred.succeed(cleaning, undefined).pipe(Effect.andThen(Deferred.await(release))),
              )
            : Effect.void
          ).pipe(
            // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the example's registration, typed as any extension's
            Effect.andThen(example(ctx)),
          );
        assert.isTrue(yield* extensionHost.install(contracts, hangsOnCleanup, ADDON));

        const off = yield* Effect.forkChild(extensionHost.setAvailable(false));
        yield* Deferred.await(cleaning);
        // The switch off still waits for the cleanup (no time has passed), yet the next switch
        // goes ahead at once: the wait holds no lock.
        assert.isTrue(yield* extensionHost.setAvailable(true));
        assert.strictEqual(registrations, 2);
        assert.isUndefined(off.pollUnsafe());
        yield* pass("10 seconds");
        assert.isFalse(yield* Fiber.join(off));
        assert.isTrue(Option.isNone(yield* Deferred.poll(release)));
        yield* Deferred.succeed(release, undefined);
      }),
    ).pipe(
      Effect.scoped,
      Effect.provide(services),
      Effect.ensuring(Effect.sync(resetInstalledExtensionForTest)),
    ),
  );

  it.effect(
    "stops the add-on's background work even when a cleanup that runs before it never ends",
    () =>
      withDeadlines(["1 second"], (pass) =>
        Effect.gen(function* () {
          const extensionHost = yield* ServerExtensionHost.makeHost(null, noExtension, {
            cleanupDeadline: "1 second",
          });
          const started = yield* Queue.unbounded<number>();
          const interrupted = yield* Queue.unbounded<number>();
          const cleaning = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          let registrations = 0;
          const register: RegisterServerExtension = (ctx) => {
            const mine = ++registrations;
            return Effect.forkScoped(
              Queue.offer(started, mine).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() => Queue.offer(interrupted, mine)),
              ),
            ).pipe(
              // Added after the worker, so a scope closed in order runs it before stopping the worker.
              Effect.andThen(
                mine === 1
                  ? Effect.addFinalizer(() =>
                      Deferred.succeed(cleaning, undefined).pipe(
                        Effect.andThen(Deferred.await(release)),
                      ),
                    )
                  : Effect.void,
              ),
              // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the example's registration, typed as any extension's
              Effect.andThen(example(ctx)),
            );
          };
          assert.isTrue(yield* extensionHost.install(contracts, register, ADDON));
          assert.strictEqual(yield* Queue.take(started), 1);

          const off = yield* Effect.forkChild(extensionHost.setAvailable(false));
          yield* Deferred.await(cleaning);
          // The worker stops while the cleanup is still blocked.
          assert.strictEqual(yield* Queue.take(interrupted), 1);
          yield* pass("1 second");
          assert.isFalse(yield* Fiber.join(off));

          // A fresh registration runs alone: the old worker is gone, the cleanup still blocked.
          assert.isTrue(yield* extensionHost.setAvailable(true));
          assert.strictEqual(yield* Queue.take(started), 2);
          assert.strictEqual(yield* Queue.size(interrupted), 0);
          assert.isTrue(Option.isNone(yield* Deferred.poll(release)));
          yield* Deferred.succeed(release, undefined);
        }),
      ).pipe(
        Effect.scoped,
        Effect.provide(services),
        Effect.ensuring(Effect.sync(resetInstalledExtensionForTest)),
      ),
  );

  it.effect("registers the add-on again only once its old background work has stopped", () =>
    withDeadlines(["1 second"], (pass) =>
      Effect.gen(function* () {
        const extensionHost = yield* ServerExtensionHost.makeHost(null, noExtension, {
          cleanupDeadline: "1 second",
        });
        const started = yield* Queue.unbounded<number>();
        const stopping = yield* Deferred.make<void>();
        const letGo = yield* Deferred.make<void>();
        let registrations = 0;
        // The first registration's worker takes its time to stop once interrupted.
        const register: RegisterServerExtension = (ctx) => {
          const mine = ++registrations;
          return Effect.forkScoped(
            Queue.offer(started, mine).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() =>
                mine === 1
                  ? Deferred.succeed(stopping, undefined).pipe(
                      Effect.andThen(Deferred.await(letGo)),
                    )
                  : Effect.void,
              ),
            ),
          ).pipe(
            // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the example's registration, typed as any extension's
            Effect.andThen(example(ctx)),
          );
        };
        assert.isTrue(yield* extensionHost.install(contracts, register, ADDON));
        assert.strictEqual(yield* Queue.take(started), 1);

        const off = yield* Effect.forkChild(extensionHost.setAvailable(false));
        yield* Deferred.await(stopping);
        yield* pass("1 second");
        assert.isFalse(yield* Fiber.join(off));

        // Access back while the old worker still runs: not registered again, and it stays off.
        const on = yield* Effect.forkChild(extensionHost.setAvailable(true));
        yield* pass("1 second");
        assert.isFalse(yield* Fiber.join(on));
        assert.strictEqual(registrations, 1);
        assert.isFalse(isExtensionAvailable());
        assert.isTrue(Option.isNone((yield* extensionHost.current).activeId));

        // Once it has stopped, access comes back.
        yield* Deferred.succeed(letGo, undefined);
        assert.isTrue(yield* extensionHost.setAvailable(true));
        assert.strictEqual(yield* Queue.take(started), 2);
        assert.isTrue(isExtensionAvailable());
      }),
    ).pipe(
      Effect.scoped,
      Effect.provide(services),
      Effect.ensuring(Effect.sync(resetInstalledExtensionForTest)),
    ),
  );

  it.effect("tells sockets opened before an install or an access change to reconnect", () =>
    Effect.gen(function* () {
      const extensionHost = yield* ServerExtensionHost.makeHost(null, noExtension);
      const before = yield* extensionHost.snapshot;
      assert.isTrue(Option.isNone(before.running.activeId));
      assert.isTrue(yield* extensionHost.install(contracts, example, ADDON));
      // Already completed when awaited: a socket that opened just before still reconnects.
      yield* before.changed;
      assert.deepStrictEqual(installedAddon(), ADDON);

      const installed = yield* extensionHost.snapshot;
      assert.deepStrictEqual(installed.running.activeId, Option.some("example"));
      const ping = installed.running.rpcHandlers;
      const tool = installed.running.tools[0]!;
      assert.deepStrictEqual(yield* tool.handle({ name: "Lin" }), { greeting: "Hello, Lin" });

      // Access lost: what an open socket or agent session holds refuses, and sockets reconnect.
      yield* extensionHost.setAvailable(false);
      yield* installed.changed;
      assert.isFalse(isExtensionAvailable());
      assert.isTrue(
        Exit.hasDies(yield* Effect.exit(call(ping, "ext.example.ping", { name: "x" }))),
      );
      assert.strictEqual(
        yield* tool
          .handle({ name: "Lin" })
          .pipe(Effect.match({ onFailure: (error) => error.code, onSuccess: () => "succeeded" })),
        "capability_denied",
      );
      const off = yield* extensionHost.snapshot;
      assert.isTrue(Option.isNone(off.running.activeId));
      assert.lengthOf(off.running.tools, 0);

      yield* extensionHost.setAvailable(true);
      yield* off.changed;
      assert.isTrue(isExtensionAvailable());
      assert.deepStrictEqual(yield* call(ping, "ext.example.ping", { name: "Ada" }), {
        greeting: "Hello, Ada",
        environmentId: "environment-extension",
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(services),
      Effect.ensuring(Effect.sync(resetInstalledExtensionForTest)),
    ),
  );
});
