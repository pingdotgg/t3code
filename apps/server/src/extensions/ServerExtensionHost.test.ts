import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  installedAddon,
  installedExtension,
  isExtensionAvailable,
} from "@t3tools/contracts/extension";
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
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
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
 * `pass(d)` moves the clock past the next wait of `d` once it has begun; `beginsAfter(d)` gives
 * what waits for one that begins from then on; `drive(fiber)` passes each as it begins until
 * `fiber` ends. A deadline passes only once something waits on it.
 */
const withDeadlines = <A, E, R>(
  durations: ReadonlyArray<Duration.Input>,
  body: (
    pass: (duration: Duration.Input) => Effect.Effect<void>,
    beginsAfter: (duration: Duration.Input) => Effect.Effect<Effect.Effect<void>>,
    drive: (fiber: Fiber.Fiber<unknown, unknown>) => Effect.Effect<void>,
  ) => Effect.Effect<A, E, R>,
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
    const beginsAfter = (duration: Duration.Input) =>
      Queue.clear(started).pipe(
        Effect.as(
          Effect.gen(function* () {
            while ((yield* Queue.take(started)) !== millis(duration)) {
              // Another deadline began; keep waiting for this one.
            }
          }),
        ),
      );
    // It never moves the clock before a wait has begun, as one jump of an hour would: a switch
    // still registering (it reads the settings file for real) has no deadline jumped past it
    // before it starts waiting on it.
    const drive = (fiber: Fiber.Fiber<unknown, unknown>) =>
      Effect.gen(function* () {
        while (true) {
          const next = yield* Effect.raceFirst(
            Queue.take(started).pipe(Effect.asSome),
            Fiber.await(fiber).pipe(Effect.as(Option.none<number>())),
          );
          if (Option.isNone(next)) return;
          yield* TestClock.adjust(Duration.millis(next.value));
        }
      });
    return yield* body(pass, beginsAfter, drive).pipe(Effect.provideService(Clock.Clock, clock));
  });

/**
 * A registration that starts a worker and waits for it to run, then leaves a finalizer that never
 * ends until `release` (a finalizer runs uninterruptibly). Added after the worker, so a scope closed in order runs it
 * first, and the worker is stopped only if the host stops it apart from the finalizers.
 */
const hangingCleanup = Effect.gen(function* () {
  const started = yield* Queue.unbounded<void>();
  const interrupted = yield* Queue.unbounded<void>();
  const cleaning = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  const leave = Effect.forkScoped(
    Queue.offer(started, undefined).pipe(
      Effect.andThen(Effect.never),
      Effect.onInterrupt(() => Queue.offer(interrupted, undefined)),
    ),
  ).pipe(
    Effect.andThen(Queue.take(started)),
    Effect.andThen(
      Effect.addFinalizer(() =>
        Deferred.succeed(cleaning, undefined).pipe(Effect.andThen(Deferred.await(release))),
      ),
    ),
  );
  return { interrupted, cleaning, release, leave };
});

/**
 * The services with an in-memory secret store whose reads and writes first run `pause.current`
 * (by default nothing), so a test can hold them where it likes.
 */
const pausingSecrets = (pause: { current: Effect.Effect<void> }) => {
  const values = new Map<string, Uint8Array>();
  const paused = <A>(compute: () => A) =>
    Effect.suspend(() => pause.current).pipe(Effect.andThen(Effect.sync(compute)));
  return Layer.mergeAll(
    Layer.succeed(SignedHttpClient.SignedHttpClient, {
      baseUrl: Effect.succeedNone,
    } as unknown as SignedHttpClient.SignedHttpClient["Service"]),
    Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-extension")),
    } as unknown as ServerEnvironment.ServerEnvironment["Service"]),
    Layer.succeed(ServerSecretStore.ServerSecretStore, {
      get: (name: string) =>
        paused(() => {
          const value = values.get(name);
          return value === undefined ? Option.none<Uint8Array>() : Option.some(value);
        }),
      set: (name: string, value: Uint8Array) => paused(() => void values.set(name, value)),
      remove: (name: string) => paused(() => void values.delete(name)),
    } as unknown as ServerSecretStore.ServerSecretStore["Service"]),
  ).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-extension-test-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};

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

  it.effect(
    "registers the add-on again past a worker that never stops, which reaches nothing after",
    () =>
      withDeadlines(["1 second"], (pass) =>
        Effect.gen(function* () {
          const extensionHost = yield* ServerExtensionHost.makeHost(null, noExtension, {
            cleanupDeadline: "1 second",
          });
          const started = yield* Queue.unbounded<number>();
          const stopping = yield* Deferred.make<void>();
          const tryStores = yield* Deferred.make<void>();
          const tried = yield* Deferred.make<ReadonlyArray<Exit.Exit<unknown, unknown>>>();
          let registrations = 0;
          // The first registration's worker never stops once interrupted. Told to, it then tries
          // the stores its registration was given.
          const register: RegisterServerExtension = (ctx) => {
            const mine = ++registrations;
            return Effect.forkScoped(
              Queue.offer(started, mine).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() =>
                  mine === 1
                    ? Deferred.succeed(stopping, undefined).pipe(
                        Effect.andThen(Deferred.await(tryStores)),
                        Effect.andThen(
                          Effect.all([
                            Effect.exit(
                              Effect.suspend(() => ctx.settings.set("leak", Schema.String, "old")),
                            ),
                            Effect.exit(
                              Effect.suspend(() =>
                                ctx.secrets.set("leak", new TextEncoder().encode("old")),
                              ),
                            ),
                            Effect.exit(
                              Effect.suspend(() =>
                                ctx.http.execute({ method: "GET", path: "/leak" } as never),
                              ),
                            ),
                          ]),
                        ),
                        Effect.flatMap((exits) => Deferred.succeed(tried, exits)),
                        Effect.andThen(Effect.never),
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

          // Access back while the old worker still runs: it is waited for until the deadline, then
          // left behind, and the add-on registers afresh.
          const on = yield* Effect.forkChild(extensionHost.setAvailable(true));
          yield* pass("1 second");
          assert.isTrue(yield* Fiber.join(on));
          assert.strictEqual(registrations, 2);
          assert.strictEqual(yield* Queue.take(started), 2);
          assert.isTrue(isExtensionAvailable());

          // The old worker reaches none of its registration's services any more.
          yield* Deferred.succeed(tryStores, undefined);
          const exits = yield* Deferred.await(tried);
          assert.lengthOf(exits, 3);
          for (const exit of exits) assert.isTrue(Exit.isFailure(exit));
          // What sockets and agent sessions hold reaches the new registration.
          const tool = (yield* extensionHost.current).tools[0]!;
          assert.deepStrictEqual(yield* tool.handle({ name: "Lin" }), { greeting: "Hello, Lin" });
        }),
      ).pipe(
        Effect.scoped,
        Effect.provide(services),
        Effect.ensuring(Effect.sync(resetInstalledExtensionForTest)),
      ),
  );

  it.effect(
    "a registration that fails stops its workers, and its cleanup that never ends holds nothing",
    () =>
      withDeadlines(["1 second"], (_pass, _beginsAfter, drive) =>
        Effect.gen(function* () {
          const extensionHost = yield* ServerExtensionHost.makeHost(null, noExtension, {
            cleanupDeadline: "1 second",
          });
          const hang = yield* hangingCleanup;
          let registrations = 0;
          // The second registration starts a worker, leaves a cleanup that hangs, then fails.
          const register: RegisterServerExtension = (ctx) =>
            ++registrations === 2
              ? hang.leave.pipe(Effect.andThen(Effect.fail("boom")))
              : // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the example's registration, typed as any extension's
                example(ctx);
          assert.isTrue(yield* extensionHost.install(contracts, register, ADDON));
          assert.isFalse(yield* extensionHost.setAvailable(false));

          // Detached, so a switch that hangs is not waited for when the test ends. Each wait of the
          // cleanup deadline is passed once it has begun, so the cleanup that never ends holds it
          // only that long.
          const on = yield* Effect.forkDetach(extensionHost.setAvailable(true));
          yield* drive(on);
          assert.isTrue(Option.isSome(yield* Deferred.poll(hang.cleaning)));
          assert.isFalse(yield* Fiber.join(on));
          // Its worker stopped, though its cleanup is still blocked.
          assert.isTrue(Option.isSome(yield* Queue.poll(hang.interrupted)));
          assert.isFalse(isExtensionAvailable());

          // The next switch is not held by that cleanup: it registers afresh.
          const again = yield* Effect.forkDetach(extensionHost.setAvailable(true));
          yield* drive(again);
          assert.isTrue(yield* Fiber.join(again));
          assert.strictEqual(registrations, 3);
          assert.isTrue(isExtensionAvailable());
          assert.isTrue(Option.isNone(yield* Deferred.poll(hang.release)));
        }),
      ).pipe(
        Effect.scoped,
        Effect.provide(services),
        Effect.ensuring(Effect.sync(resetInstalledExtensionForTest)),
      ),
  );

  it.effect("the server stops though the running add-on's cleanup never ends", () =>
    withDeadlines(["1 second"], (_pass, _beginsAfter, drive) =>
      Effect.gen(function* () {
        const hostScope = yield* Scope.make();
        const extensionHost = yield* ServerExtensionHost.makeHost(null, noExtension, {
          cleanupDeadline: "1 second",
        }).pipe(Scope.provide(hostScope));
        const hang = yield* hangingCleanup;
        const register: RegisterServerExtension = (ctx) =>
          // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the example's registration, typed as any extension's
          hang.leave.pipe(Effect.andThen(example(ctx)));
        assert.isTrue(yield* extensionHost.install(contracts, register, ADDON));

        // Shutdown while the add-on runs, never switched off: its worker stops, and the server
        // stops, its cleanup still blocked.
        const stopping = yield* Effect.forkDetach(Scope.close(hostScope, Exit.void));
        yield* drive(stopping);
        assert.isTrue(Option.isSome(yield* Deferred.poll(hang.cleaning)));
        assert.isTrue(Option.isSome(yield* Queue.poll(hang.interrupted)));
        assert.isTrue(Option.isNone(yield* Deferred.poll(hang.release)));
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

  it.effect(
    "a secret read that settles after the add-on registered again never reaches the old worker",
    () => {
      const pause = { current: Effect.void as Effect.Effect<void> };
      return Effect.gen(function* () {
        const reading = yield* Queue.unbounded<void>();
        const release = yield* Deferred.make<void>();
        const got = yield* Deferred.make<Exit.Exit<unknown, unknown>>();
        return yield* withDeadlines(["1 second"], (pass) =>
          Effect.gen(function* () {
            const extensionHost = yield* ServerExtensionHost.makeHost(null, noExtension, {
              cleanupDeadline: "1 second",
            });
            let registrations = 0;
            // The first registration's worker reads a secret in a step nothing can cut short.
            const register: RegisterServerExtension = (ctx) =>
              (++registrations === 1
                ? Effect.forkScoped(
                    Effect.uninterruptible(
                      ctx.secrets.get("token").pipe(
                        Effect.exit,
                        Effect.flatMap((exit) => Deferred.succeed(got, exit)),
                      ),
                    ),
                  )
                : Effect.void
              ).pipe(
                // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the example's registration, typed as any extension's
                Effect.andThen(example(ctx)),
              );
            pause.current = Queue.offer(reading, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
            );
            assert.isTrue(yield* extensionHost.install(contracts, register, ADDON));
            yield* Queue.take(reading);
            pause.current = Effect.void;

            // Access lost, then back; the old worker never stops, so both wait their deadline.
            const off = yield* Effect.forkChild(extensionHost.setAvailable(false));
            yield* pass("1 second");
            assert.isFalse(yield* Fiber.join(off));
            const on = yield* Effect.forkChild(extensionHost.setAvailable(true));
            yield* pass("1 second");
            assert.isTrue(yield* Fiber.join(on));
            assert.strictEqual(registrations, 2);

            // The read settles now: the old worker gets a refusal, not the secret.
            yield* Deferred.succeed(release, undefined);
            assert.isTrue(Exit.isFailure(yield* Deferred.await(got)));
          }),
        ).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      }).pipe(
        Effect.scoped,
        Effect.provide(pausingSecrets(pause)),
        Effect.ensuring(Effect.sync(resetInstalledExtensionForTest)),
      );
    },
  );

  it.effect(
    "a write a released registration began settles before the add-on registers again",
    () => {
      const pause = { current: Effect.void as Effect.Effect<void> };
      return Effect.gen(function* () {
        const writing = yield* Queue.unbounded<void>();
        const release = yield* Deferred.make<void>();
        return yield* withDeadlines(["1 second"], (pass) =>
          Effect.gen(function* () {
            const extensionHost = yield* ServerExtensionHost.makeHost(null, noExtension, {
              cleanupDeadline: "1 second",
            });
            let registrations = 0;
            // The first registration's worker writes a secret in a step nothing can cut short.
            const register: RegisterServerExtension = (ctx) =>
              (++registrations === 1
                ? Effect.forkScoped(
                    Effect.uninterruptible(
                      Effect.exit(ctx.secrets.set("token", new TextEncoder().encode("old"))),
                    ),
                  )
                : Effect.void
              ).pipe(
                // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the example's registration, typed as any extension's
                Effect.andThen(example(ctx)),
              );
            pause.current = Queue.offer(writing, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
            );
            assert.isTrue(yield* extensionHost.install(contracts, register, ADDON));
            yield* Queue.take(writing);
            pause.current = Effect.void;

            const off = yield* Effect.forkChild(extensionHost.setAvailable(false));
            yield* pass("1 second");
            assert.isFalse(yield* Fiber.join(off));
            // While the old write is still pending it could land in a fresh registration's
            // stores: the add-on stays off.
            const on = yield* Effect.forkChild(extensionHost.setAvailable(true));
            yield* pass("1 second");
            assert.isFalse(yield* Fiber.join(on));
            assert.strictEqual(registrations, 1);
            assert.isFalse(isExtensionAvailable());

            // Once it has settled, the add-on registers again.
            yield* Deferred.succeed(release, undefined);
            assert.isTrue(yield* extensionHost.setAvailable(true));
            assert.strictEqual(registrations, 2);
          }),
        ).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      }).pipe(
        Effect.scoped,
        Effect.provide(pausingSecrets(pause)),
        Effect.ensuring(Effect.sync(resetInstalledExtensionForTest)),
      );
    },
  );
  it.effect("a switch on cancelled while it waits strands no store permit", () => {
    const pause = { current: Effect.void as Effect.Effect<void> };
    return Effect.gen(function* () {
      const writing = yield* Queue.unbounded<void>();
      const release = yield* Deferred.make<void>();
      return yield* withDeadlines(["1 second"], (pass, beginsAfter) =>
        Effect.gen(function* () {
          const extensionHost = yield* ServerExtensionHost.makeHost(null, noExtension, {
            cleanupDeadline: "1 second",
          });
          let registrations = 0;
          // The first registration's worker writes a secret in a step nothing can cut short.
          const register: RegisterServerExtension = (ctx) =>
            (++registrations === 1
              ? Effect.forkScoped(
                  Effect.uninterruptible(
                    Effect.exit(ctx.secrets.set("token", new TextEncoder().encode("old"))),
                  ),
                )
              : Effect.void
            ).pipe(
              // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the example's registration, typed as any extension's
              Effect.andThen(example(ctx)),
            );
          pause.current = Queue.offer(writing, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
          );
          assert.isTrue(yield* extensionHost.install(contracts, register, ADDON));
          yield* Queue.take(writing);
          pause.current = Effect.void;

          const off = yield* Effect.forkChild(extensionHost.setAvailable(false));
          yield* pass("1 second");
          assert.isFalse(yield* Fiber.join(off));
          // A switch on waits for the old write, and is cancelled while it waits: once its wait
          // (bounded by the cleanup deadline) has begun, not after a guess at the scheduling.
          const waits = yield* beginsAfter("1 second");
          const on = yield* Effect.forkChild(extensionHost.setAvailable(true));
          yield* waits;
          yield* Fiber.interrupt(on);

          // The old write settles. The next switch on finds the store free, with no time moved:
          // its registration reads the settings file for real, and a deadline moved past during
          // that read would fail it falsely. A stranded permit would leave it waiting for good.
          yield* Deferred.succeed(release, undefined);
          assert.isTrue(yield* extensionHost.setAvailable(true));
          assert.strictEqual(registrations, 2);
        }),
      ).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
    }).pipe(
      Effect.scoped,
      Effect.provide(pausingSecrets(pause)),
      Effect.ensuring(Effect.sync(resetInstalledExtensionForTest)),
    );
  });
});
