import {
  ProviderSetupError,
  type ProviderAuthInteraction,
  type ProviderAuthMethod,
  type ProviderAuthResponse,
  type ProviderAuthState,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type * as ProviderAuth from "./auth.ts";

export interface ProviderAuthFlowContext {
  readonly flowId: string;
  readonly expiresAt: number;
  readonly returnUrl?: string;
  readonly callbackMode?: "server" | "client";
  readonly setInteraction: (
    interaction: ProviderAuthInteraction,
    respond?: (response: ProviderAuthResponse) => Effect.Effect<void, ProviderSetupError>,
    complete?: (callbackUrl: string) => Effect.Effect<void, ProviderSetupError>,
  ) => Effect.Effect<boolean>;
  readonly verifying: Effect.Effect<void>;
  readonly markCredentialsChanged: Effect.Effect<void>;
}

const isSetupError = Schema.is(ProviderSetupError);

interface Flow {
  readonly id: string;
  readonly owner: string;
  readonly expiresAt: number;
  readonly stopSessions: Effect.Effect<void, ProviderSetupError>;
  stage: "starting" | "waiting" | "verifying";
  credentialsMutated: boolean;
  complete?: ((callbackUrl: string) => Effect.Effect<void, ProviderSetupError>) | undefined;
  fiber?: Fiber.Fiber<void>;
  responseFiber?: Fiber.Fiber<void, ProviderSetupError>;
  respond:
    | ((response: ProviderAuthResponse) => Effect.Effect<void, ProviderSetupError>)
    | undefined;
}

export const make = Effect.fn("ProviderAuthFlow.make")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly credentialBinding: NonNullable<ProviderAuth.ProviderAuthController["credentialBinding"]>;
  readonly methods: Effect.Effect<ReadonlyArray<ProviderAuthMethod>, ProviderSetupError>;
  readonly defaultMethodId?: string;
  readonly refreshMethodsAfterAuth?: boolean;
  /** Fail with ProviderSetupError containing safe text for the user, never native token data. */
  readonly authenticate: (
    methodId: string,
    context: ProviderAuthFlowContext,
  ) => Effect.Effect<void, ProviderSetupError, Scope.Scope>;
  readonly logout: Effect.Effect<void | string, ProviderSetupError>;
  readonly removeMethod?: (methodId: string) => Effect.Effect<void, ProviderSetupError>;
  /**
   * Text for the failed state when it needs more than the error's fixed detail, such as a bounded
   * diagnostic read from its cause. Same safety rule as `authenticate`.
   */
  readonly describeFailure?: (error: ProviderSetupError) => string;
  readonly timeoutMs?: number;
}) {
  const failureMessage = (cause: Cause.Cause<ProviderSetupError>) => {
    const error = Cause.findErrorOption(cause);
    return Option.isSome(error) && isSetupError(error.value)
      ? (options.describeFailure?.(error.value) ?? error.value.detail)
      : "Sign-in failed. Start again.";
  };
  const scope = yield* Scope.Scope;
  const random = yield* SecureRandom.SecureRandom;
  const lock = yield* Semaphore.make(1);
  const timeoutMs = options.timeoutMs ?? 300_000;
  const empty: ProviderAuthState = {
    instanceId: options.instanceId,
    phase: "idle",
    flowId: null,
    authorizationUrl: null,
    expiresAt: null,
    message: null,
    interaction: null,
    credentialOwner: options.credentialBinding.owner,
  };
  const snapshot = yield* SubscriptionRef.make({ owner: null as string | null, state: empty });
  const externalChanges = yield* PubSub.sliding<void>(1);
  let active: Flow | undefined;
  let operation: "idle" | "auth" | "stopping" | "closed" = "idle";
  // An outside account change seen while a sign-in here runs, published once it settles
  // unless that sign-in stopped the sessions itself.
  let externalChangePending = false;
  const sessions = new Set<Scope.Closeable>();
  // Admitted sessions whose startup has not returned yet; the caller cannot see them to stop.
  const startingSessions = new Set<Scope.Closeable>();
  const closeAll = (scopes: Set<Scope.Closeable>) =>
    Effect.suspend(() =>
      Effect.forEach(Array.from(scopes), (session) => Scope.close(session, Exit.void), {
        discard: true,
        concurrency: "unbounded",
      }),
    );
  const stopOwnedSessions = closeAll(sessions);
  // Bumped before any session is stopped for a credential change, so a session that becomes
  // visible to the caller after that stop can still tell it started on the old credentials.
  let credentialGeneration = 0;
  // A startup that began before the change may already hold the old credentials.
  const stopStartingSessions = Effect.suspend(() => {
    externalChangePending = false;
    credentialGeneration += 1;
    return closeAll(startingSessions);
  });
  const publishExternalChange = stopStartingSessions.pipe(
    Effect.andThen(PubSub.publish(externalChanges, undefined)),
    Effect.asVoid,
  );
  const settleToIdle = Effect.suspend(() => {
    if (operation !== "stopping") return Effect.void;
    operation = "idle";
    return externalChangePending ? publishExternalChange : Effect.void;
  });
  // Sign-in hands sessions to the caller's stopSessions, which lets running turns finish first;
  // closing admitted scopes here would kill them mid-turn.
  const stopSessionsForFlow = (flow: Flow) =>
    stopStartingSessions.pipe(
      Effect.andThen(flow.stopSessions),
      Effect.exit,
      Effect.tap((stopResult) =>
        Exit.isFailure(stopResult)
          ? Effect.logWarning("Could not stop existing provider sessions after sign-in changed.", {
              instanceId: options.instanceId,
              failureKind: Cause.hasDies(stopResult.cause) ? "defect" : "error",
            })
          : Effect.void,
      ),
    );
  const publish = (flow: Flow, patch: Partial<ProviderAuthState>) =>
    Effect.suspend(() =>
      active === flow
        ? SubscriptionRef.update(snapshot, (current) => ({
            owner: flow.owner,
            state: { ...current.state, ...patch },
          }))
        : Effect.void,
    );

  const requireFlow = Effect.fnUntraced(function* (
    owner: string,
    id: string,
    operationName: "respond" | "complete" | "cancel" = "respond",
  ) {
    if (
      operation !== "auth" ||
      !active ||
      active.owner !== owner ||
      active.id !== id ||
      (yield* Clock.currentTimeMillis) >= active.expiresAt
    ) {
      return yield* new ProviderSetupError({
        instanceId: options.instanceId,
        operation: operationName,
        detail: "This sign-in is no longer active in this client.",
      });
    }
    return active;
  });

  const runFlowCallback = (
    owner: string,
    flowId: string,
    operationName: "respond" | "complete",
    resolveTask: (
      flow: Flow,
    ) => Effect.Effect<Effect.Effect<void, ProviderSetupError>, ProviderSetupError>,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const { flow, fiber, ready } = yield* lock.withPermit(
          Effect.gen(function* () {
            const flow = yield* requireFlow(owner, flowId, operationName);
            const task = yield* resolveTask(flow);
            if (flow.responseFiber)
              return yield* new ProviderSetupError({
                instanceId: options.instanceId,
                operation: operationName,
                detail: "A sign-in response is already in progress.",
              });
            const ready = yield* Deferred.make<void>();
            const fiber = yield* Deferred.await(ready).pipe(
              Effect.andThen(Effect.suspend(() => task)),
              Effect.interruptible,
              Effect.forkIn(scope),
            );
            flow.responseFiber = fiber;
            return { flow, fiber, ready };
          }),
        );
        yield* Deferred.succeed(ready, undefined);
        yield* restore(Fiber.join(fiber)).pipe(
          Effect.onInterrupt(() => Fiber.interrupt(fiber).pipe(Effect.asVoid)),
          Effect.ensuring(
            lock.withPermit(
              Effect.sync(() => {
                if (flow.responseFiber === fiber) delete flow.responseFiber;
              }),
            ),
          ),
        );
        return snapshot.value.state;
      }),
    );

  const refreshMethods = options.methods.pipe(
    Effect.flatMap((methods) =>
      SubscriptionRef.update(snapshot, (current) => ({
        ...current,
        state: { ...current.state, methods },
      })),
    ),
    Effect.catch((error) =>
      SubscriptionRef.update(snapshot, (current) => ({
        ...current,
        state: { ...current.state, methods: current.state.methods ?? [], message: error.detail },
      })),
    ),
  );
  yield* refreshMethods.pipe(Effect.forkIn(scope));

  const controller: ProviderAuth.ProviderAuthController = {
    credentialBinding: options.credentialBinding,
    adoptCredentials: Effect.fn("providerAuthFlow.adoptCredentials")(function* (
      update,
      stopSessions,
    ) {
      yield* lock.withPermit(
        Effect.gen(function* () {
          if (operation !== "idle")
            return yield* new ProviderSetupError({
              instanceId: options.instanceId,
              operation: "import",
              detail: "Finish or cancel the existing sign-in first.",
            });
          operation = "stopping";
        }),
      );
      const result = yield* Effect.gen(function* () {
        yield* stopStartingSessions;
        yield* stopSessions;
        yield* update;
        yield* refreshMethods;
      }).pipe(Effect.exit);
      const state: ProviderAuthState = {
        ...empty,
        methods: snapshot.value.state.methods ?? [],
        phase: Exit.isSuccess(result) ? "succeeded" : "failed",
        message: Exit.isSuccess(result) ? null : failureMessage(result.cause),
      };
      yield* lock.withPermit(
        Effect.gen(function* () {
          yield* SubscriptionRef.set(snapshot, { owner: null, state });
          yield* settleToIdle;
        }),
      );
      if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause);
      return state;
    }, Effect.uninterruptible),
    refreshMethods,
    ...(options.removeMethod
      ? {
          removeMethod: Effect.fn("providerAuthFlow.removeMethod")(function* (methodId: string) {
            return yield* lock.withPermit(
              Effect.gen(function* () {
                if (operation !== "idle")
                  return yield* new ProviderSetupError({
                    instanceId: options.instanceId,
                    operation: "removeMethod",
                    detail: "Finish or cancel the existing sign-in first.",
                  });
                yield* options.removeMethod!(methodId);
                const methods = yield* options.methods;
                const state = { ...empty, methods };
                yield* SubscriptionRef.set(snapshot, { owner: null, state });
                return state;
              }),
            );
          }, Effect.uninterruptible),
        }
      : {}),
    invalidate: lock.withPermit(
      Effect.gen(function* () {
        if (operation !== "idle") return;
        yield* stopOwnedSessions;
        yield* SubscriptionRef.set(snapshot, {
          owner: null,
          state: {
            ...empty,
            methods: snapshot.value.state.methods ?? [],
            message: "This provider's shared sign-in changed.",
          },
        });
      }),
    ),
    isChangingCredentials: Effect.sync(() => operation !== "idle"),
    credentialGeneration: Effect.sync(() => credentialGeneration),
    externalChanges: Stream.fromPubSub(externalChanges),
    reportExternalChange: Effect.suspend(() => {
      if (operation === "idle") return publishExternalChange;
      if (operation !== "closed") externalChangePending = true;
      return Effect.void;
    }),
    withAccess: (task) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const parent = yield* Scope.Scope;
          const child = yield* lock.withPermit(
            Effect.gen(function* () {
              if (operation !== "idle")
                return yield* new ProviderSetupError({
                  instanceId: options.instanceId,
                  operation: "session",
                  detail: "Provider sign-in is changing. Try again after it finishes.",
                });
              const child = yield* Scope.make();
              sessions.add(child);
              startingSessions.add(child);
              yield* Scope.addFinalizer(
                child,
                Effect.sync(() => {
                  sessions.delete(child);
                  startingSessions.delete(child);
                }),
              );
              yield* Scope.addFinalizer(parent, Scope.close(child, Exit.void));
              return child;
            }),
          );
          const fiber = yield* restore(task).pipe(
            Effect.provideService(Scope.Scope, child),
            Effect.forkIn(child),
          );
          return yield* restore(Fiber.await(fiber)).pipe(
            Effect.ensuring(Effect.sync(() => startingSessions.delete(child))),
            Effect.flatten,
            Effect.onExit((result) =>
              Exit.isFailure(result) ? Scope.close(child, Exit.void) : Effect.void,
            ),
          );
        }),
      ),
    start: (owner, stopSessions = Effect.void, selectedMethodId, returnUrl, callbackMode) =>
      lock.withPermit(
        Effect.gen(function* () {
          if (operation === "auth" && active?.owner === owner) return snapshot.value.state;
          if (operation !== "idle")
            return yield* new ProviderSetupError({
              instanceId: options.instanceId,
              operation: "start",
              detail: "Provider setup is already in progress.",
            });
          const id = yield* random.uuidV4().pipe(
            Effect.mapError(
              () =>
                new ProviderSetupError({
                  instanceId: options.instanceId,
                  operation: "start",
                  detail: "Could not start sign-in. Try again.",
                }),
            ),
          );
          const flow: Flow = {
            id,
            owner,
            expiresAt: (yield* Clock.currentTimeMillis) + timeoutMs,
            stopSessions,
            stage: "starting",
            credentialsMutated: false,
            respond: undefined,
          };
          active = flow;
          operation = "auth";
          let timedOut = false;
          const state: ProviderAuthState = {
            ...empty,
            methods: snapshot.value.state.methods ?? [],
            phase: "starting",
            flowId: id,
            expiresAt: DateTime.formatIso(DateTime.makeUnsafe(flow.expiresAt)),
            message: "Starting sign-in.",
          };
          yield* SubscriptionRef.set(snapshot, { owner, state });
          flow.fiber = yield* Effect.gen(function* () {
            const methods = yield* options.methods;
            yield* publish(flow, { methods });
            const methodId = selectedMethodId ?? options.defaultMethodId ?? methods[0]?.id;
            if (!methodId || !methods.some((method) => method.id === methodId))
              return yield* new ProviderSetupError({
                instanceId: options.instanceId,
                operation: "start",
                detail: "The provider did not advertise this sign-in method.",
              });
            yield* options.authenticate(methodId, {
              flowId: id,
              expiresAt: flow.expiresAt,
              ...(returnUrl ? { returnUrl } : {}),
              ...(callbackMode ? { callbackMode } : {}),
              // Terminal sign-in updates this for every output chunk within the auth operation.
              setInteraction: Effect.fnUntraced(function* (interaction, respond, complete) {
                if (active !== flow || operation !== "auth" || flow.stage === "verifying") {
                  return false;
                }
                flow.stage = "waiting";
                flow.respond = respond;
                flow.complete = complete;
                yield* publish(flow, {
                  phase: "waiting",
                  interaction,
                  authorizationUrl:
                    interaction.type === "browser" || interaction.type === "deviceCode"
                      ? interaction.url
                      : null,
                  message: "Complete sign-in to continue.",
                });
                return true;
              }),
              verifying: Effect.gen(function* () {
                if (active !== flow || operation !== "auth") return;
                flow.stage = "verifying";
                flow.respond = undefined;
                flow.complete = undefined;
                yield* publish(flow, {
                  phase: "verifying",
                  interaction: null,
                  authorizationUrl: null,
                  message: "Checking provider sign-in.",
                });
              }),
              markCredentialsChanged: Effect.sync(() => {
                flow.credentialsMutated = true;
              }),
            });
          }).pipe(
            Effect.scoped,
            Effect.timeoutOrElse({
              duration: timeoutMs,
              orElse: () =>
                Effect.suspend(() => {
                  timedOut = true;
                  return Effect.fail(
                    new ProviderSetupError({
                      instanceId: options.instanceId,
                      operation: "start",
                      detail: "Sign-in expired. Start again.",
                    }),
                  );
                }),
            }),
            Effect.exit,
            Effect.flatMap((result) =>
              Effect.gen(function* () {
                const finishing = yield* lock.withPermit(
                  Effect.sync(() => {
                    if (active !== flow) return undefined;
                    operation = "stopping";
                    return { responseFiber: flow.responseFiber };
                  }),
                );
                if (!finishing) return;
                if (finishing.responseFiber) {
                  if (timedOut) {
                    yield* Fiber.interrupt(finishing.responseFiber);
                  } else {
                    const settled = yield* Fiber.await(finishing.responseFiber).pipe(
                      Effect.timeoutOption("5 seconds"),
                    );
                    if (Option.isNone(settled)) {
                      yield* Fiber.interrupt(finishing.responseFiber);
                    }
                  }
                }
                const shouldStopSessions = Exit.isSuccess(result) || flow.credentialsMutated;
                const stopResult = shouldStopSessions
                  ? yield* stopSessionsForFlow(flow)
                  : Exit.void;
                if (options.refreshMethodsAfterAuth) yield* refreshMethods;
                yield* lock.withPermit(
                  Effect.gen(function* () {
                    if (active !== flow) return;
                    const succeeded = Exit.isSuccess(result);
                    yield* publish(flow, {
                      phase: succeeded ? "succeeded" : "failed",
                      interaction: null,
                      authorizationUrl: null,
                      expiresAt: null,
                      message: succeeded
                        ? Exit.isFailure(stopResult)
                          ? "Sign-in complete. Some existing sessions could not be stopped automatically."
                          : "Sign-in complete."
                        : failureMessage(result.cause),
                    });
                    active = undefined;
                    yield* settleToIdle;
                  }),
                );
              }),
            ),
            Effect.interruptible,
            Effect.forkIn(scope),
          );
          return state;
        }).pipe(Effect.uninterruptible),
      ),
    respond: (owner, input) =>
      runFlowCallback(owner, input.flowId, "respond", (flow) => {
        const interaction = snapshot.value.state.interaction;
        if (
          !interaction ||
          interaction.id !== input.interactionId ||
          interaction.type !== input.response.type ||
          !flow.respond
        ) {
          return Effect.fail(
            new ProviderSetupError({
              instanceId: options.instanceId,
              operation: "respond",
              detail: "This sign-in interaction is no longer available.",
            }),
          );
        }
        const callback = flow.respond;
        return Effect.succeed(callback(input.response));
      }),
    complete: (owner, input) =>
      runFlowCallback(owner, input.flowId, "complete", (flow) => {
        const interaction = snapshot.value.state.interaction;
        if (
          snapshot.value.state.phase !== "waiting" ||
          interaction?.type !== "browser" ||
          !interaction.acceptsCallback ||
          !flow.complete
        ) {
          return Effect.fail(
            new ProviderSetupError({
              instanceId: options.instanceId,
              operation: "complete",
              detail: "This sign-in does not accept a redirect URL.",
            }),
          );
        }
        const callback = flow.complete;
        return Effect.succeed(callback(input.callbackUrl));
      }),
    cancel: Effect.fn("providerAuthFlow.cancel")(function* (owner, id) {
      const flow = yield* lock.withPermit(
        Effect.gen(function* () {
          const flow = yield* requireFlow(owner, id, "cancel");
          yield* publish(flow, {
            phase: "cancelled",
            interaction: null,
            authorizationUrl: null,
            expiresAt: null,
            message: "Sign-in cancelled.",
          });
          active = undefined;
          operation = "stopping";
          return flow;
        }),
      );
      if (flow.responseFiber) yield* Fiber.interrupt(flow.responseFiber);
      if (flow.fiber) yield* Fiber.interrupt(flow.fiber);
      if (flow.credentialsMutated) {
        yield* stopSessionsForFlow(flow);
      }
      yield* lock.withPermit(settleToIdle);
      return snapshot.value.state;
    }, Effect.uninterruptible),
    logout: Effect.fn("providerAuthFlow.logout")(function* (stopSessions) {
      const flow = yield* lock.withPermit(
        Effect.gen(function* () {
          if (operation !== "idle" && operation !== "auth")
            return yield* new ProviderSetupError({
              instanceId: options.instanceId,
              operation: "logout",
              detail: "Provider setup is already stopping.",
            });
          operation = "stopping";
          const flow = active;
          active = undefined;
          return flow;
        }),
      );
      const result = yield* Effect.gen(function* () {
        if (flow?.responseFiber) yield* Fiber.interrupt(flow.responseFiber);
        if (flow?.fiber) yield* Fiber.interrupt(flow.fiber);
        yield* stopSessions.pipe(
          Effect.ensuring(Effect.andThen(stopStartingSessions, stopOwnedSessions)),
        );
        const message = yield* options.logout;
        if (options.refreshMethodsAfterAuth) yield* refreshMethods;
        return message;
      }).pipe(Effect.exit);
      const state: ProviderAuthState = {
        ...empty,
        methods: snapshot.value.state.methods ?? [],
        phase: Exit.isSuccess(result) ? "idle" : "failed",
        message: Exit.isSuccess(result)
          ? (result.value ?? "Signed out.")
          : "Could not sign out. Try again.",
      };
      yield* lock.withPermit(
        Effect.gen(function* () {
          yield* SubscriptionRef.set(snapshot, { owner: null, state });
          yield* settleToIdle;
        }),
      );
      if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause);
      return state;
    }, Effect.uninterruptible),
    subscribe: (owner) =>
      SubscriptionRef.changes(snapshot).pipe(
        Stream.map((current) =>
          current.owner === null || current.owner === owner
            ? current.state
            : {
                ...current.state,
                flowId: null,
                authorizationUrl: null,
                interaction: null,
                expiresAt: null,
                message: active
                  ? "Sign-in is in progress in another client."
                  : current.state.message,
              },
        ),
      ),
  };
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      operation = "closed";
      const flow = active;
      active = undefined;
      if (flow?.responseFiber) yield* Fiber.interrupt(flow.responseFiber);
      if (flow?.fiber) yield* Fiber.interrupt(flow.fiber);
      // Settings rebuild instances; admitted sessions sharing this binding retain their own scopes.
    }),
  );
  return controller;
});
