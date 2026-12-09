import type { EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { RelayConnectionRegistration } from "../connection/catalog.ts";
import * as Connectivity from "../connection/connectivity.ts";
import { mapManagedRelayError } from "../connection/errors.ts";
import {
  ConnectionTransientError,
  RelayConnectionTarget,
  type ConnectionAttemptError,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import { translatableDetail } from "../errors/translatable.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as ManagedRelay from "./managedRelay.ts";

export type SandboxEnsureState =
  | { readonly _tag: "idle" }
  | { readonly _tag: "provisioning"; readonly environmentId?: EnvironmentId }
  | { readonly _tag: "registered"; readonly environmentId: EnvironmentId }
  | { readonly _tag: "unavailable" }
  | { readonly _tag: "failed"; readonly error: ConnectionAttemptError };

export const IDLE_SANDBOX_ENSURE_STATE: SandboxEnsureState = { _tag: "idle" };

export class SandboxEnsure extends Context.Service<
  SandboxEnsure,
  {
    readonly state: SubscriptionRef.SubscriptionRef<SandboxEnsureState>;
    readonly ensure: Effect.Effect<void>;
    readonly retry: Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/relay/sandboxEnsure") {}

const MAX_SANDBOX_STARTING_POLLS = 15;
const SANDBOX_ENSURE_DEADLINE = "3 minutes";

/** @public */
export const make = Effect.fn("SandboxEnsure.make")(function* () {
  const relay = yield* ManagedRelay.ManagedRelayClient;
  const session = yield* ClientCapabilities.CloudSession;
  const connectivity = yield* Connectivity.Connectivity;
  const wakeups = yield* ConnectionWakeups.ConnectionWakeups;
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const scope = yield* Effect.scope;

  const state = yield* SubscriptionRef.make<SandboxEnsureState>(IDLE_SANDBOX_ENSURE_STATE);
  const ensureLock = yield* Semaphore.make(1);
  const hasEnsured = yield* Ref.make(false);
  const accountGeneration = yield* Ref.make(0);
  const activeRun = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);

  const isCurrentGeneration = (generation: number) =>
    Ref.get(accountGeneration).pipe(Effect.map((current) => current === generation));

  const setStateIfCurrent = Effect.fn("SandboxEnsure.setStateIfCurrent")(function* (
    generation: number,
    next: SandboxEnsureState,
  ) {
    if (!(yield* isCurrentGeneration(generation))) return false;
    yield* SubscriptionRef.set(state, next);
    return true;
  });

  const waitWhileOffline = Effect.gen(function* () {
    if ((yield* connectivity.status) !== "offline") return;
    yield* connectivity.changes.pipe(
      Stream.filter((status) => status === "online"),
      Stream.runHead,
      Effect.asVoid,
    );
  });

  const ensureOnce = Effect.fn("SandboxEnsure.ensureOnce")(function* (generation: number) {
    yield* waitWhileOffline;
    if (!(yield* isCurrentGeneration(generation))) {
      return null;
    }
    const clerkToken = yield* session.clerkToken;
    if (!(yield* isCurrentGeneration(generation))) {
      return null;
    }
    return yield* relay.ensureSandbox({ clerkToken }).pipe(Effect.mapError(mapManagedRelayError));
  });

  const registerSandbox = Effect.fn("SandboxEnsure.registerSandbox")(function* (
    environmentId: EnvironmentId,
    relayGeneration: number,
    forceRegister: boolean,
  ) {
    const existing = yield* SubscriptionRef.get(registry.entries);
    if (existing.has(environmentId)) return;
    yield* registry
      .register(
        new RelayConnectionRegistration({
          target: new RelayConnectionTarget({ environmentId, label: environmentId }),
        }),
        forceRegister ? undefined : { adopt: relayGeneration },
      )
      .pipe(
        Effect.mapError(
          () =>
            new ConnectionTransientError({
              reason: "sandbox-waking",
              hop: "relay",
              ...translatableDetail(msg("Could not register your workspace.")),
            }),
        ),
      );
  });

  const runEnsure = (force: boolean) =>
    ensureLock.withPermits(1)(
      Effect.gen(function* () {
        yield* Ref.set(hasEnsured, true);
        if (!force) {
          const current = yield* SubscriptionRef.get(state);
          if (current._tag === "registered" || current._tag === "unavailable") {
            return;
          }
        }

        const generation = yield* Ref.get(accountGeneration);
        const executeBody = Effect.gen(function* () {
          yield* waitWhileOffline;
          if (!(yield* isCurrentGeneration(generation))) return;

          // Sign-out / unauthenticated state is benign and settles back to idle without error.
          const tokenCheck = yield* Effect.result(session.clerkToken);
          if (tokenCheck._tag === "Failure") {
            const failure = tokenCheck.failure;
            if (failure._tag === "ConnectionBlockedError" && failure.reason === "authentication") {
              yield* setStateIfCurrent(generation, IDLE_SANDBOX_ENSURE_STATE);
              return;
            }
            return yield* failure;
          }

          const relayGeneration = yield* registry.relayGeneration;
          if (!(yield* setStateIfCurrent(generation, { _tag: "provisioning" }))) return;

          let result = yield* ensureOnce(generation).pipe(
            Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 2 }),
          );
          if (result === null || !(yield* isCurrentGeneration(generation))) return;

          let polls = 0;
          while (result.status === "starting") {
            if (
              !(yield* setStateIfCurrent(generation, {
                _tag: "provisioning",
                environmentId: result.environmentId,
              }))
            ) {
              return;
            }
            if (polls >= MAX_SANDBOX_STARTING_POLLS) {
              return yield* new ConnectionTransientError({
                reason: "sandbox-waking",
                hop: "relay",
                ...translatableDetail(msg("Workspace took too long to start.")),
              });
            }
            polls += 1;
            yield* Effect.sleep(`${Math.min(4 * polls, 12)} seconds`);
            result = yield* ensureOnce(generation).pipe(
              Effect.retry({
                schedule: Schedule.exponential("4 seconds", 1.5),
                times: 3,
              }),
            );
            if (result === null || !(yield* isCurrentGeneration(generation))) return;
          }

          if (result.status === "unavailable") {
            yield* setStateIfCurrent(generation, { _tag: "unavailable" });
            return;
          }

          if (!(yield* isCurrentGeneration(generation))) return;
          yield* registerSandbox(result.environmentId, relayGeneration, force);
          yield* setStateIfCurrent(generation, {
            _tag: "registered",
            environmentId: result.environmentId,
          });
        });

        const execute = executeBody.pipe(
          Effect.timeoutOption(SANDBOX_ENSURE_DEADLINE),
          Effect.flatMap((completed) =>
            Option.isSome(completed)
              ? Effect.void
              : Effect.fail(
                  new ConnectionTransientError({
                    reason: "sandbox-waking",
                    hop: "relay",
                    ...translatableDetail(msg("Workspace took too long to start.")),
                  }),
                ),
          ),
          Effect.catch((error) =>
            Effect.gen(function* () {
              if (error._tag === "ConnectionBlockedError" && error.reason === "authentication") {
                yield* setStateIfCurrent(generation, IDLE_SANDBOX_ENSURE_STATE);
                return;
              }
              yield* setStateIfCurrent(generation, { _tag: "failed", error });
            }),
          ),
        );

        const fiber = yield* Effect.forkIn(execute, scope);
        yield* Ref.set(activeRun, fiber);
        yield* Fiber.await(fiber).pipe(
          Effect.onInterrupt(() => Fiber.interrupt(fiber)),
          Effect.ensuring(Ref.update(activeRun, (current) => (current === fiber ? null : current))),
        );
      }),
    );

  const ensure = runEnsure(false);
  const retry = runEnsure(true);

  yield* wakeups.changes.pipe(
    Stream.runForEach((reason) =>
      reason === "credentials-changed"
        ? Effect.gen(function* () {
            yield* Ref.update(accountGeneration, (current) => current + 1);
            const running = yield* Ref.getAndSet(activeRun, null);
            if (running !== null) {
              yield* Fiber.interrupt(running);
            }
            yield* SubscriptionRef.set(state, IDLE_SANDBOX_ENSURE_STATE);
            if (yield* Ref.get(hasEnsured)) {
              yield* ensure.pipe(Effect.forkIn(scope));
            }
          })
        : Effect.void,
    ),
    Effect.forkScoped,
  );

  return SandboxEnsure.of({ state, ensure, retry });
});

export const layer = Layer.effect(SandboxEnsure, make());
