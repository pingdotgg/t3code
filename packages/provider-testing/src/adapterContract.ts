import { assert, describe, it } from "@effect/vitest";
import { ProviderTurnId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2RuntimeRequest } from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type {
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
} from "@t3tools/contracts/providerPolicy";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as AdapterHarness from "./adapterHarness.ts";

const isProviderAdapterError = Schema.is(ProviderAdapter.ProviderAdapterError);
const isOpenSessionError = Schema.is(ProviderAdapter.ProviderAdapterOpenSessionError);

export interface ContractContext {
  /** Workspace directory for the test (a real temp dir, or a symlinked dir in the symlink test). */
  readonly cwd: string;
  readonly model: string;
}

export interface ContractFixture {
  readonly adapter: ProviderAdapter.ProviderAdapter["Service"];
  readonly openOptions?: AdapterHarness.OpenHarnessOptions;
  /** Optional prompt override (defaults to `"Hello"`). */
  readonly prompt?: string;
  /** Optional second prompt override for `multiTurn`. */
  readonly secondPrompt?: string;
  /** Optional post-turn assertion hook (e.g. verify script completeness or outbound wire calls). */
  readonly verify?: (harness: AdapterHarness.AdapterHarness) => Effect.Effect<void>;
}

export interface InterruptibleFixture extends ContractFixture {
  /** Resolves once the provider runtime has registered the active turn and is ready to be stopped. */
  readonly awaitTurnStarted?: Effect.Effect<void>;
  /** Optional hook called right after `turn.interrupt()` (e.g. if a scripted fake waits to emit cancelled). */
  readonly afterInterrupt?: Effect.Effect<void>;
}

export interface RuntimeRequestFixture extends ContractFixture {
  /** Response to send when the pending runtime request arrives. Defaults to `{ decision: "accept" }`. */
  readonly responseFor?: (request: OrchestrationV2RuntimeRequest) => {
    readonly decision?: ProviderApprovalDecision;
    readonly feedback?: string;
    readonly answers?: ProviderUserInputAnswers;
  };
  /** Optional assertion run after the turn settles to verify the provider received the exact response. */
  readonly assertResponse?: (request: OrchestrationV2RuntimeRequest) => Effect.Effect<void>;
}

export interface CrashFixture extends ContractFixture {
  /** Resolves once the turn is active and ready for the transport to fail. */
  readonly awaitTurnStarted?: Effect.Effect<void>;
  /** Triggers the mid-turn transport crash / EOF. */
  readonly triggerCrash: Effect.Effect<void>;
}

export interface HungOpenFixture {
  readonly adapter: ProviderAdapter.ProviderAdapter["Service"];
  readonly openOptions?: AdapterHarness.OpenHarnessOptions;
  /** Which lifecycle step triggers the handshake (defaults to `"openSession"`). */
  readonly phase?: "openSession" | "ensureThread";
  /** Resolves once the handshake is suspended inside the hung request. */
  readonly awaitHanging?: Effect.Effect<void>;
  /** Virtual clock duration to advance so the adapter's handshake timeout fires. */
  readonly timeoutAdvance: Duration.Input;
}

export interface SteerFixture extends ContractFixture {
  /** Resolves once the turn is active and ready to receive a steer. */
  readonly awaitTurnStarted?: Effect.Effect<void>;
  readonly steerText?: string;
  /** Optional hook invoked after `turn.steer(...)` to complete the turn if needed. */
  readonly afterSteer?: Effect.Effect<void>;
}

export type ContractScenario<Fixture, R, E = never> =
  | ((
      ctx: ContractContext,
    ) => Effect.Effect<Fixture, E, R | AdapterHarness.TestServices | Scope.Scope>)
  | { readonly unsupported: string };

const isUnsupported = <Fixture, R, E>(
  scenario: ContractScenario<Fixture, R, E> | undefined,
): scenario is { readonly unsupported: string } =>
  typeof scenario === "object" && scenario !== null && "unsupported" in scenario;

export interface AdapterContractDriver<R = never, E = never, LE = never> {
  readonly driver: ProviderDriverKind;
  readonly defaultModel: string;
  /**
   * Optional extra services required by this adapter beyond `AdapterHarness.testLayer()`
   * (automatically merged with `AdapterHarness.testLayer()`).
   */
  readonly layer?: Layer.Layer<R, LE, AdapterHarness.TestServices>;
  /** Use `it.live` instead of `it.effect` when the driver spawns real subprocesses needing wall clock. */
  readonly liveClock?: boolean;
  /** Run `basicTurn` against a symlinked workspace directory (default `true`). */
  readonly symlinkedWorkspace?: boolean;
  /** Open session + basic single-turn completion. */
  readonly basicTurn: (
    ctx: ContractContext,
  ) => Effect.Effect<ContractFixture, E, R | AdapterHarness.TestServices | Scope.Scope>;
  /** Two sequential turns on one thread. */
  readonly multiTurn: (
    ctx: ContractContext,
  ) => Effect.Effect<ContractFixture, E, R | AdapterHarness.TestServices | Scope.Scope>;
  /** Idle session used for capabilities, metadata, and unsupported-operation rejection checks. */
  readonly idle: (
    ctx: ContractContext,
  ) => Effect.Effect<ContractFixture, E, R | AdapterHarness.TestServices | Scope.Scope>;
  /** Active turn interrupted via `interruptTurn` (also exercises active-turn scope teardown). */
  readonly interruptTurn: ContractScenario<InterruptibleFixture, R, E>;
  /** Runtime approval / user-input request round-trip. */
  readonly runtimeRequest: ContractScenario<RuntimeRequestFixture, R, E>;
  /** Provider turn failure -> `turn.terminal` with `status: "failed"` and non-null `failure`. */
  readonly turnFailure: ContractScenario<ContractFixture, R, E>;
  /** Quota / rate-limit failure -> `turn.terminal` with `failure.class === "usage_limit"`. */
  readonly usageLimitFailure: ContractScenario<ContractFixture, R, E>;
  /** Underlying transport/process dies mid-turn -> settles cleanly without hanging. */
  readonly transportCrashMidTurn: ContractScenario<CrashFixture, R, E>;
  /** Hung handshake during `openSession` -> fails with `ProviderAdapterOpenSessionError` under `TestClock`. */
  readonly hungOpen: ContractScenario<HungOpenFixture, R, E>;
  /** Optional live steering test when the driver supports steering. */
  readonly steerTurn?: ContractScenario<SteerFixture, R, E>;
  /** Optional native thread fork test when the driver supports `canForkThread`. */
  readonly forkThread?: ContractScenario<ContractFixture, R, E>;
  /** Optional native thread rollback test when the driver supports `canRollbackThread`. */
  readonly rollbackThread?: ContractScenario<ContractFixture, R, E>;
}

const withTempWorkspace = <A, E, R>(prefix: string, use: (cwd: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix });
    return yield* use(cwd);
  });

const withSymlinkedWorkspace = <A, E, R>(
  prefix: string,
  use: (symlinkCwd: string) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* fs.makeTempDirectoryScoped({ prefix });
    const real = path.join(base, "real-workspace");
    const link = path.join(base, "linked-workspace");
    yield* fs.makeDirectory(real, { recursive: true });
    yield* fs.symlink(real, link);
    return yield* use(link);
  });

/**
 * Registers the shared `ProviderAdapter` contract conformance suite for an adapter driver.
 */
export function suite<R = never, E = never, LE = never>(
  name: string,
  driver: AdapterContractDriver<R, E, LE>,
): void {
  const baseLayer = AdapterHarness.testLayer();
  const testLayer: Layer.Layer<R | AdapterHarness.TestServices, LE> =
    driver.layer === undefined
      ? (baseLayer as Layer.Layer<R | AdapterHarness.TestServices, LE>)
      : (driver.layer.pipe(Layer.provideMerge(baseLayer)) as Layer.Layer<
          R | AdapterHarness.TestServices,
          LE
        >);
  const runCase = driver.liveClock ? it.live : it.effect;

  const provide = <A, E2>(
    effect: Effect.Effect<A, E2, R | AdapterHarness.TestServices | Scope.Scope>,
  ) => effect.pipe(Effect.scoped, Effect.provide(testLayer));

  describe(`${name} (ProviderAdapter contract)`, () => {
    runCase(
      "advertises consistent capabilities, session metadata, and honest unsupported ops",
      () =>
        provide(
          withTempWorkspace(`t3-contract-idle-${driver.driver}-`, (cwd) =>
            Effect.gen(function* () {
              const fixture = yield* driver.idle({ cwd, model: driver.defaultModel });
              assert.equal(fixture.adapter.driver, driver.driver);
              const capabilities = yield* fixture.adapter.getCapabilities();
              const harness = yield* AdapterHarness.open(fixture.adapter, {
                cwd,
                model: driver.defaultModel,
                ...fixture.openOptions,
              });

              assert.equal(harness.session.driver, driver.driver);
              assert.equal(harness.session.instanceId, fixture.adapter.instanceId);
              assert.equal(harness.session.providerSession.driver, driver.driver);
              assert.equal(
                harness.session.providerSession.providerInstanceId,
                fixture.adapter.instanceId,
              );

              const thread = yield* harness.ensureThread();
              assert.equal(thread.currentProviderThread().driver, driver.driver);
              assert.equal(
                thread.currentProviderThread().providerInstanceId,
                fixture.adapter.instanceId,
              );

              if (!capabilities.threads.canRollbackThread) {
                const exit = yield* Effect.exit(thread.rollback());
                assert.isTrue(
                  Exit.isFailure(exit),
                  "adapter with canRollbackThread=false must reject rollbackThread",
                );
                if (Exit.isFailure(exit)) {
                  assert.isTrue(
                    isProviderAdapterError(Cause.squash(exit.cause)),
                    "rollbackThread rejection must be a typed ProviderAdapterError",
                  );
                }
              }

              if (!capabilities.threads.canForkThread) {
                const exit = yield* Effect.exit(thread.fork());
                assert.isTrue(
                  Exit.isFailure(exit),
                  "adapter with canForkThread=false must reject forkThread",
                );
                if (Exit.isFailure(exit)) {
                  assert.isTrue(
                    isProviderAdapterError(Cause.squash(exit.cause)),
                    "forkThread rejection must be a typed ProviderAdapterError",
                  );
                }
              }

              if (!capabilities.turns.supportsActiveSteering) {
                const exit = yield* Effect.exit(
                  harness.session.steerTurn({
                    threadId: thread.threadId,
                    runId: RunId.make(`run:${thread.threadId}:1`),
                    providerThread: thread.currentProviderThread(),
                    providerTurnId: ProviderTurnId.make(
                      `provider-turn:${thread.currentProviderThread().id}:1`,
                    ),
                    message: AdapterHarness.turnMessage("steer"),
                  }),
                );
                assert.isTrue(
                  Exit.isFailure(exit),
                  "adapter with supportsActiveSteering=false must reject steerTurn",
                );
                if (Exit.isFailure(exit)) {
                  const error = Cause.squash(exit.cause);
                  assert.isTrue(
                    isProviderAdapterError(error),
                    "steerTurn rejection must be a typed ProviderAdapterError",
                  );
                  if (isProviderAdapterError(error)) {
                    assert.equal(
                      error._tag,
                      "ProviderAdapterSteerRunUnsupportedError",
                      "adapter with supportsActiveSteering=false must fail with ProviderAdapterSteerRunUnsupportedError",
                    );
                  }
                }
              }

              yield* harness.assertCanonicalInvariants();
              if (fixture.verify) yield* fixture.verify(harness);
            }),
          ),
        ),
    );

    runCase("completes a basic turn with canonical events and reusable disposition", () =>
      provide(
        withTempWorkspace(`t3-contract-basic-${driver.driver}-`, (cwd) =>
          Effect.gen(function* () {
            const fixture = yield* driver.basicTurn({ cwd, model: driver.defaultModel });
            const harness = yield* AdapterHarness.open(fixture.adapter, {
              cwd,
              model: driver.defaultModel,
              ...fixture.openOptions,
            });
            const thread = yield* harness.ensureThread();
            let offers = 0;
            const { turn, terminal } = yield* thread.turn(fixture.prompt ?? "Hello", {
              onPromptOffer: Effect.sync(() => {
                offers += 1;
              }),
            });
            assert.equal(offers, 1, "startTurn runs onPromptOffer before it sends the prompt");

            assert.equal(terminal.driver, driver.driver);
            assert.equal(terminal.status, "completed");
            assert.isNull(terminal.failure);
            assert.equal(terminal.runOrdinal, 1);
            assert.equal(terminal.threadDisposition, "reusable");
            assert.isAbove(
              harness.assistantText(turn).trim().length,
              0,
              `expected non-empty assistant output\n${harness.formatEventLog()}`,
            );
            yield* harness.assertCanonicalInvariants();
            if (fixture.verify) yield* fixture.verify(harness);
          }),
        ),
      ),
    );

    runCase("sends no prompt when its offer cannot be recorded", () =>
      provide(
        withTempWorkspace(`t3-contract-offer-${driver.driver}-`, (cwd) =>
          Effect.gen(function* () {
            const fixture = yield* driver.basicTurn({ cwd, model: driver.defaultModel });
            const harness = yield* AdapterHarness.open(fixture.adapter, {
              cwd,
              model: driver.defaultModel,
              ...fixture.openOptions,
            });
            const thread = yield* harness.ensureThread();
            const refused = yield* Effect.exit(
              thread.startTurn("Never sent", {
                onPromptOffer: Effect.fail(
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: driver.driver,
                    threadId: thread.threadId,
                    providerThreadId: thread.currentProviderThread().id,
                    runId: RunId.make("run:offer-not-recorded"),
                    refusedBeforePrompt: true,
                  }),
                ),
              }),
            );
            assert.isTrue(Exit.isFailure(refused));

            // The fixture scripts one prompt, and a turn left open would refuse this one.
            const { terminal } = yield* thread.turn(fixture.prompt ?? "Hello");
            assert.equal(terminal.status, "completed");
            assert.isNotEmpty(harness.assistantText().trim());
            assert.notInclude(harness.formatEventLog(), "Never sent");
          }),
        ),
      ),
    );

    runCase("runs multiple sequential turns on one thread with distinct turn identities", () =>
      provide(
        withTempWorkspace(`t3-contract-multi-${driver.driver}-`, (cwd) =>
          Effect.gen(function* () {
            const fixture = yield* driver.multiTurn({ cwd, model: driver.defaultModel });
            const harness = yield* AdapterHarness.open(fixture.adapter, {
              cwd,
              model: driver.defaultModel,
              ...fixture.openOptions,
            });
            const thread = yield* harness.ensureThread();
            const first = yield* thread.turn(fixture.prompt ?? "First turn");
            const second = yield* thread.turn(fixture.secondPrompt ?? "Second turn");

            assert.equal(first.terminal.status, "completed");
            assert.equal(second.terminal.status, "completed");
            assert.equal(first.terminal.runOrdinal, 1);
            assert.equal(second.terminal.runOrdinal, 2);
            assert.notEqual(first.terminal.providerTurnId, second.terminal.providerTurnId);
            yield* harness.assertCanonicalInvariants();
            if (fixture.verify) yield* fixture.verify(harness);
          }),
        ),
      ),
    );

    if (driver.symlinkedWorkspace !== false) {
      runCase("runs a turn in a symlinked workspace cwd without path mismatch", () =>
        provide(
          withSymlinkedWorkspace(`t3-contract-symlink-${driver.driver}-`, (symlinkCwd) =>
            Effect.gen(function* () {
              const fixture = yield* driver.basicTurn({
                cwd: symlinkCwd,
                model: driver.defaultModel,
              });
              const harness = yield* AdapterHarness.open(fixture.adapter, {
                cwd: symlinkCwd,
                model: driver.defaultModel,
                ...fixture.openOptions,
              });
              const thread = yield* harness.ensureThread();
              const { terminal } = yield* thread.turn(fixture.prompt ?? "Hello from symlink");
              assert.equal(terminal.status, "completed");
              assert.isNull(terminal.failure);
              yield* harness.assertCanonicalInvariants();
              if (fixture.verify) yield* fixture.verify(harness);
            }),
          ),
        ),
      );
    }

    if (!isUnsupported(driver.interruptTurn)) {
      const makeInterruptible = driver.interruptTurn;

      runCase("settles an active turn cleanly when interrupted", () =>
        provide(
          withTempWorkspace(`t3-contract-interrupt-${driver.driver}-`, (cwd) =>
            Effect.gen(function* () {
              const fixture = yield* makeInterruptible({ cwd, model: driver.defaultModel });
              const harness = yield* AdapterHarness.open(fixture.adapter, {
                cwd,
                model: driver.defaultModel,
                ...fixture.openOptions,
              });
              const thread = yield* harness.ensureThread();
              const turn = yield* thread.startTurn(fixture.prompt ?? "Long running task");
              if (fixture.awaitTurnStarted) yield* fixture.awaitTurnStarted;
              yield* turn.interrupt();
              if (fixture.afterInterrupt) yield* fixture.afterInterrupt;
              const terminal = yield* turn.awaitTerminal();

              assert.include(["interrupted", "cancelled"], terminal.status);
              assert.isNull(terminal.failure);
              yield* harness.assertCanonicalInvariants();
              if (fixture.verify) yield* fixture.verify(harness);
            }),
          ),
        ),
      );

      runCase("closes the session scope cleanly while a turn is active", () =>
        provide(
          withTempWorkspace(`t3-contract-close-active-${driver.driver}-`, (cwd) =>
            Effect.gen(function* () {
              const parentScope = yield* Effect.scope;
              const sessionScope = yield* Scope.fork(parentScope);
              const fixture = yield* makeInterruptible({ cwd, model: driver.defaultModel }).pipe(
                Scope.provide(sessionScope),
              );
              const harness = yield* AdapterHarness.open(fixture.adapter, {
                cwd,
                model: driver.defaultModel,
                ...fixture.openOptions,
              }).pipe(Scope.provide(sessionScope));
              const thread = yield* harness.ensureThread();
              yield* thread.startTurn(fixture.prompt ?? "Work interrupted by scope close");
              if (fixture.awaitTurnStarted) yield* fixture.awaitTurnStarted;
              yield* Scope.close(sessionScope, Exit.void);
            }),
          ),
        ),
      );
    }

    if (!isUnsupported(driver.runtimeRequest)) {
      const makeRuntimeRequest = driver.runtimeRequest;

      runCase("round-trips a runtime approval/input request and settles the turn", () =>
        provide(
          withTempWorkspace(`t3-contract-request-${driver.driver}-`, (cwd) =>
            Effect.gen(function* () {
              const fixture = yield* makeRuntimeRequest({ cwd, model: driver.defaultModel });
              const harness = yield* AdapterHarness.open(fixture.adapter, {
                cwd,
                model: driver.defaultModel,
                ...fixture.openOptions,
              });
              const thread = yield* harness.ensureThread();
              const turn = yield* thread.startTurn(fixture.prompt ?? "Request approval");
              const pending = yield* turn.awaitRequest();
              assert.equal(pending.status, "pending");
              // The server finds the run a request blocks through its node, once, when it arrives.
              const events = harness.events();
              const requestIndex = events.findIndex(
                (event) =>
                  event.type === "runtime_request.updated" &&
                  event.runtimeRequest.id === pending.id,
              );
              assert.isTrue(
                events
                  .slice(0, requestIndex)
                  .some(
                    (event) => event.type === "node.updated" && event.node.id === pending.nodeId,
                  ),
                "a request must follow its node",
              );

              const reply = fixture.responseFor?.(pending) ?? { decision: "accept" as const };
              yield* turn.respond({ requestId: pending.id, ...reply });
              const terminal = yield* turn.awaitTerminal();

              assert.equal(terminal.status, "completed");
              assert.isNull(terminal.failure);
              const duplicateExit = yield* Effect.exit(
                turn.respond({ requestId: pending.id, ...reply }),
              );
              assert.isTrue(
                Exit.isFailure(duplicateExit),
                "duplicate respondToRuntimeRequest after settlement must fail",
              );
              if (Exit.isFailure(duplicateExit)) {
                assert.isTrue(
                  isProviderAdapterError(Cause.squash(duplicateExit.cause)),
                  "duplicate respondToRuntimeRequest failure must be a typed ProviderAdapterError",
                );
              }
              yield* harness.assertCanonicalInvariants();
              if (fixture.assertResponse) yield* fixture.assertResponse(pending);
              if (fixture.verify) yield* fixture.verify(harness);
            }),
          ),
        ),
      );
    }

    if (!isUnsupported(driver.turnFailure)) {
      const makeFailure = driver.turnFailure;

      runCase(
        "emits a failed turn.terminal with structured failure details on provider error",
        () =>
          provide(
            withTempWorkspace(`t3-contract-failure-${driver.driver}-`, (cwd) =>
              Effect.gen(function* () {
                const fixture = yield* makeFailure({ cwd, model: driver.defaultModel });
                const harness = yield* AdapterHarness.open(fixture.adapter, {
                  cwd,
                  model: driver.defaultModel,
                  ...fixture.openOptions,
                });
                const thread = yield* harness.ensureThread();
                const { terminal } = yield* thread.turn(fixture.prompt ?? "Trigger failure");

                assert.equal(terminal.status, "failed");
                assert.isNotNull(terminal.failure);
                if (terminal.status === "failed") {
                  assert.isAbove(terminal.failure.message.trim().length, 0);
                }
                yield* harness.assertCanonicalInvariants();
                if (fixture.verify) yield* fixture.verify(harness);
              }),
            ),
          ),
      );
    }

    if (!isUnsupported(driver.usageLimitFailure)) {
      const makeUsageLimit = driver.usageLimitFailure;

      runCase("classifies quota / rate-limit errors as failure.class = usage_limit", () =>
        provide(
          withTempWorkspace(`t3-contract-usage-limit-${driver.driver}-`, (cwd) =>
            Effect.gen(function* () {
              const fixture = yield* makeUsageLimit({ cwd, model: driver.defaultModel });
              const harness = yield* AdapterHarness.open(fixture.adapter, {
                cwd,
                model: driver.defaultModel,
                ...fixture.openOptions,
              });
              const thread = yield* harness.ensureThread();
              const { terminal } = yield* thread.turn(fixture.prompt ?? "Hit usage limit");

              assert.equal(terminal.status, "failed");
              if (terminal.status === "failed") {
                assert.equal(
                  terminal.failure.class,
                  "usage_limit",
                  `expected usage_limit failure, got ${terminal.failure.class}: ${terminal.failure.message}`,
                );
              }
              yield* harness.assertCanonicalInvariants();
              if (fixture.verify) yield* fixture.verify(harness);
            }),
          ),
        ),
      );
    }

    if (!isUnsupported(driver.transportCrashMidTurn)) {
      const makeCrash = driver.transportCrashMidTurn;

      runCase(
        "settles or fails the event stream without hanging when transport dies mid-turn",
        () =>
          provide(
            withTempWorkspace(`t3-contract-crash-${driver.driver}-`, (cwd) =>
              Effect.gen(function* () {
                const fixture = yield* makeCrash({ cwd, model: driver.defaultModel });
                const harness = yield* AdapterHarness.open(fixture.adapter, {
                  cwd,
                  model: driver.defaultModel,
                  ...fixture.openOptions,
                });
                const thread = yield* harness.ensureThread();
                const turn = yield* thread.startTurn(fixture.prompt ?? "Crash mid-turn");
                if (fixture.awaitTurnStarted) yield* fixture.awaitTurnStarted;
                yield* fixture.triggerCrash;

                const outcome = yield* Effect.raceFirst(
                  turn.awaitTerminal().pipe(
                    Effect.map((terminal) => ({ kind: "terminal" as const, terminal })),
                    Effect.catchTags({
                      AdapterHarnessWaitError: () =>
                        harness
                          .awaitStreamExit()
                          .pipe(Effect.map((exit) => ({ kind: "stream" as const, exit }))),
                    }),
                  ),
                  harness
                    .awaitStreamExit()
                    .pipe(Effect.map((exit) => ({ kind: "stream" as const, exit }))),
                );

                if (outcome.kind === "terminal") {
                  assert.equal(outcome.terminal.status, "failed");
                  assert.isNotNull(outcome.terminal.failure);
                } else {
                  const completedTerminal = harness
                    .terminals()
                    .find(
                      (terminal) =>
                        terminal.providerThreadId === turn.providerThread.id &&
                        terminal.runOrdinal === turn.runOrdinal &&
                        terminal.status === "completed",
                    );
                  assert.isUndefined(
                    completedTerminal,
                    `transport crash must not record a completed terminal\n${harness.formatEventLog()}`,
                  );
                  const failedTerminal = harness
                    .terminals()
                    .find((terminal) => terminal.status === "failed");
                  if (failedTerminal === undefined) {
                    assert.isTrue(
                      Exit.isFailure(outcome.exit),
                      `transport crash ended stream cleanly with no failed terminal\n${harness.formatEventLog()}`,
                    );
                  }
                }
                if (fixture.verify) yield* fixture.verify(harness);
              }),
            ),
          ),
      );
    }

    if (!isUnsupported(driver.hungOpen)) {
      const makeHungOpen = driver.hungOpen;

      it.effect("fails handshake on timeout instead of hanging forever", () =>
        provide(
          withTempWorkspace(`t3-contract-hung-open-${driver.driver}-`, (cwd) =>
            Effect.gen(function* () {
              const fixture = yield* makeHungOpen({ cwd, model: driver.defaultModel });
              const phase = fixture.phase ?? "openSession";
              const handshake =
                phase === "ensureThread"
                  ? AdapterHarness.open(fixture.adapter, {
                      cwd,
                      model: driver.defaultModel,
                      ...fixture.openOptions,
                    }).pipe(
                      Effect.flatMap((harness) => harness.ensureThread()),
                      Effect.asVoid,
                    )
                  : AdapterHarness.open(fixture.adapter, {
                      cwd,
                      model: driver.defaultModel,
                      ...fixture.openOptions,
                    }).pipe(Effect.asVoid);
              const opening = yield* handshake.pipe(
                Effect.exit,
                Effect.forkChild({ startImmediately: true }),
              );

              if (fixture.awaitHanging) yield* fixture.awaitHanging;
              yield* TestClock.adjust(fixture.timeoutAdvance);
              const exit = yield* Fiber.join(opening);

              assert.isTrue(Exit.isFailure(exit), `expected hung ${phase} to fail`);
              if (Exit.isFailure(exit)) {
                const error = Cause.squash(exit.cause);
                assert.isTrue(
                  phase === "openSession"
                    ? isOpenSessionError(error)
                    : isProviderAdapterError(error),
                  `expected typed ProviderAdapterError for hung ${phase}, got ${String(error)}`,
                );
              }
            }),
          ),
        ),
      );
    }

    if (driver.steerTurn !== undefined && !isUnsupported(driver.steerTurn)) {
      const makeSteer = driver.steerTurn;

      runCase("delivers a live steer into an active turn", () =>
        provide(
          withTempWorkspace(`t3-contract-steer-${driver.driver}-`, (cwd) =>
            Effect.gen(function* () {
              const fixture = yield* makeSteer({ cwd, model: driver.defaultModel });
              const harness = yield* AdapterHarness.open(fixture.adapter, {
                cwd,
                model: driver.defaultModel,
                ...fixture.openOptions,
              });
              const thread = yield* harness.ensureThread();
              const turn = yield* thread.startTurn(fixture.prompt ?? "Initial prompt");
              if (fixture.awaitTurnStarted) yield* fixture.awaitTurnStarted;
              yield* turn.steer(fixture.steerText ?? "Follow-up steer");
              if (fixture.afterSteer) yield* fixture.afterSteer;
              const terminal = yield* turn.awaitTerminal();

              assert.equal(terminal.status, "completed");
              assert.isNull(terminal.failure);
              yield* harness.assertCanonicalInvariants();
              if (fixture.verify) yield* fixture.verify(harness);
            }),
          ),
        ),
      );
    }

    if (driver.forkThread !== undefined && !isUnsupported(driver.forkThread)) {
      const makeFork = driver.forkThread;

      runCase(
        "forks an existing thread into a distinct provider thread that runs turns cleanly",
        () =>
          provide(
            withTempWorkspace(`t3-contract-fork-${driver.driver}-`, (cwd) =>
              Effect.gen(function* () {
                const fixture = yield* makeFork({ cwd, model: driver.defaultModel });
                const harness = yield* AdapterHarness.open(fixture.adapter, {
                  cwd,
                  model: driver.defaultModel,
                  ...fixture.openOptions,
                });
                assert.isTrue(
                  harness.capabilities.threads.canForkThread,
                  "forkThread scenario requires capabilities.threads.canForkThread = true",
                );
                const source = yield* harness.ensureThread();
                const first = yield* source.turn(fixture.prompt ?? "Before fork");
                assert.equal(first.terminal.status, "completed");

                const forkedThreadId = ThreadId.make(`${source.threadId}:fork`);
                const forkedProviderThread = yield* source.fork({
                  targetThreadId: forkedThreadId,
                });
                assert.equal(forkedProviderThread.driver, driver.driver);
                assert.notEqual(forkedProviderThread.id, source.currentProviderThread().id);

                const forked = yield* harness.ensureThread({
                  threadId: forkedThreadId,
                  existingProviderThread: forkedProviderThread,
                });
                const second = yield* forked.turn(fixture.secondPrompt ?? "After fork");
                assert.equal(second.terminal.status, "completed");
                assert.equal(second.terminal.providerThreadId, forkedProviderThread.id);
                assert.isNull(second.terminal.failure);
                yield* harness.assertCanonicalInvariants();
                if (fixture.verify) yield* fixture.verify(harness);
              }),
            ),
          ),
      );
    }

    if (driver.rollbackThread !== undefined && !isUnsupported(driver.rollbackThread)) {
      const makeRollback = driver.rollbackThread;

      runCase("rolls back a thread and runs a follow-up turn cleanly", () =>
        provide(
          withTempWorkspace(`t3-contract-rollback-${driver.driver}-`, (cwd) =>
            Effect.gen(function* () {
              const fixture = yield* makeRollback({ cwd, model: driver.defaultModel });
              const harness = yield* AdapterHarness.open(fixture.adapter, {
                cwd,
                model: driver.defaultModel,
                ...fixture.openOptions,
              });
              assert.isTrue(
                harness.capabilities.threads.canRollbackThread,
                "rollbackThread scenario requires capabilities.threads.canRollbackThread = true",
              );
              const thread = yield* harness.ensureThread();
              const first = yield* thread.turn(fixture.prompt ?? "Turn before rollback");
              assert.equal(first.terminal.status, "completed");

              const snapshot = yield* thread.rollback();
              assert.equal(snapshot.providerThread.id, thread.currentProviderThread().id);
              assert.equal(
                snapshot.messages.length,
                0,
                "rollback to thread_start should discard prior turn messages",
              );

              const second = yield* thread.turn(fixture.secondPrompt ?? "Turn after rollback");
              assert.equal(second.terminal.status, "completed");
              assert.isNull(second.terminal.failure);
              yield* harness.assertCanonicalInvariants();
              if (fixture.verify) yield* fixture.verify(harness);
            }),
          ),
        ),
      );
    }
  });
}
