import type { ProviderSessionId, RunId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ProviderSetupError,
  type ChatGptReconnectProfile,
  type ChatGptTransferredProfile,
  type ProviderAuthRespondInput,
  type ProviderAuthStartInput,
  type ProviderAuthState,
} from "@t3tools/contracts/providerSetup";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { PROVIDER_SESSION_ACCESS_DENIED_CODE } from "@t3tools/contracts/orchestrationV2";
import {
  holdRunForSessionDenial,
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as ProviderSessionAccessChanges from "@t3tools/provider-core/server/ProviderSessionAccessChanges";
import * as DateTime from "effect/DateTime";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as Schedule from "effect/Schedule";
import * as KeyedLock from "@t3tools/shared/KeyedLock";

export type { ProviderAuthController } from "@t3tools/provider-core/server/auth";

interface ProviderAuthTarget {
  readonly instanceId: ProviderInstanceId;
}

export class ProviderAuthService extends Context.Service<
  ProviderAuthService,
  {
    readonly reconnectProfile: (
      input: ProviderAuthTarget & { methodId: string },
    ) => Effect.Effect<ChatGptReconnectProfile | null, ProviderSetupError>;
    readonly recordSessionRead: (
      instance: ProviderInstance,
      nativeId: string,
    ) => Effect.Effect<void, ProviderSetupError>;
    readonly importProfile: (
      input: ProviderAuthTarget & { profile: ChatGptTransferredProfile },
    ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
    readonly start: (
      input: ProviderAuthStartInput,
      ownerSessionId: string,
    ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
    readonly complete: (
      input: ProviderAuthTarget & { readonly flowId: string; readonly callbackUrl: string },
      ownerSessionId: string,
    ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
    readonly respond: (
      input: ProviderAuthRespondInput,
      ownerSessionId: string,
    ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
    readonly cancel: (
      input: ProviderAuthTarget & { readonly flowId: string },
      ownerSessionId: string,
    ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
    readonly removeMethod: (
      input: ProviderAuthTarget & { readonly methodId: string },
    ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
    readonly logout: (
      input: ProviderAuthTarget,
    ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
    readonly subscribe: (
      input: ProviderAuthTarget,
      ownerSessionId: string,
    ) => Stream.Stream<ProviderAuthState, ProviderSetupError>;
    readonly tryHandlePromptCommand: (
      input: ProviderAuthTarget & {
        readonly text: string;
        readonly hasAttachments: boolean;
        /** False for agent, system and scheduled messages: no RPC scope check covered them. */
        readonly sentByPerson: boolean;
      },
    ) => Effect.Effect<boolean, ProviderSetupError>;
  }
>()("t3/provider/ProviderAuthService") {}

export const makeRecordSessionRead = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const commands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  return Effect.fn("ProviderAuthService.recordSessionRead")(function* (
    instanceId: ProviderInstanceId,
    nativeId: string,
    currentDenial: Effect.Effect<boolean | undefined>,
    queuedAtDenial: ReadonlySet<RunId> | "unavailable" | null = null,
  ) {
    for (const { threadId, bindingId } of yield* projections.findNativeSessionBindings(
      instanceId,
      nativeId,
    )) {
      yield* commands.withLock(
        threadId,
        Effect.gen(function* () {
          const thread = yield* projections.findThread(threadId);
          if (!thread || thread.deletedAt || thread.activeProviderThreadId !== bindingId) return;
          const shell = yield* projections.getThreadShell(threadId);
          if (!shell) return;
          const isDenied = yield* currentDenial;
          const statusChanged =
            isDenied !== undefined &&
            isDenied !== (shell.lastErrorCode === PROVIDER_SESSION_ACCESS_DENIED_CODE);
          if (!statusChanged && !queuedAtDenial) return;
          const { deniedNativeHistoryBinding: _denial, ...metadata } = thread;
          const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
            runStatuses: ["queued"],
          });
          const now = yield* DateTime.now;
          const held = yield* Effect.forEach(
            runs.filter(
              (run) =>
                run.queueHoldReason !== "session_access_denied" &&
                (isDenied === true ||
                  queuedAtDenial === "unavailable" ||
                  (queuedAtDenial ? queuedAtDenial.has(run.id) : !_denial)),
            ),
            (run) =>
              Effect.gen(function* () {
                return {
                  id: yield* ids.allocate.event({ threadId }),
                  type: "run.updated" as const,
                  threadId,
                  runId: run.id,
                  providerInstanceId: run.providerInstanceId,
                  occurredAt: now,
                  payload: holdRunForSessionDenial(run),
                };
              }),
          );
          if (!statusChanged) {
            if (held.length) yield* sink.write({ events: held });
            return;
          }
          const latest = isDenied
            ? null
            : latestExecutedRun((yield* projections.getThreadRecords(threadId, ["runs"])).runs);
          let recoveredRun = latest?.providerThreadId === bindingId && latest.status === "failed";
          if (recoveredRun && _denial && latest) {
            const records = yield* projections.getThreadRecords(threadId, ["turnItems"], {
              turnItemRunId: latest.id,
              turnItemTypes: ["error"],
            });
            recoveredRun =
              latestRootProviderFailure(latest, records.turnItems)?.code ===
              PROVIDER_SESSION_ACCESS_DENIED_CODE;
          }
          yield* sink.write({
            events: [
              ...held,
              {
                id: yield* ids.allocate.event({ threadId }),
                type: "thread.metadata-updated",
                threadId,
                providerInstanceId: instanceId,
                occurredAt: now,
                payload: {
                  ...metadata,
                  ...(isDenied
                    ? {
                        deniedNativeHistoryBinding: bindingId,
                      }
                    : recoveredRun && latest?.completedAt
                      ? {
                          reconnectedRun: {
                            id: latest.id,
                            completedAtMs: DateTime.toEpochMillis(latest.completedAt),
                          },
                        }
                      : {}),
                },
              },
            ],
          });
        }),
      );
    }
  });
});

export const layerSessionAccessChanges = Layer.effectDiscard(
  Effect.gen(function* () {
    const access = yield* ProviderSessionAccessChanges.ProviderSessionAccessChanges;
    const changes = yield* access.subscribe;
    const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const record = yield* makeRecordSessionRead;
    const sessions = yield* KeyedLock.makeRunner<string>();
    yield* changes.pipe(
      Stream.runForEach((change) => {
        const { instanceId, nativeId, queuedAtDenial, isSessionAccessDenied, recorded } = change;
        return sessions.run(
          JSON.stringify([instanceId, nativeId]),
          record(
            instanceId,
            nativeId,
            Effect.suspend(() => registry.getInstance(instanceId)).pipe(
              Effect.map((instance) =>
                instance?.orchestrationAdapter.isSessionAccessDenied === isSessionAccessDenied
                  ? isSessionAccessDenied(nativeId)
                  : undefined,
              ),
            ),
            queuedAtDenial,
          ).pipe(
            Effect.retry({ schedule: Schedule.spaced("1 second"), times: 5 }),
            Effect.andThen(recorded),
            Effect.catch((cause) =>
              Effect.logError("Could not update disconnected conversation", cause._tag).pipe(
                Effect.andThen(access.reschedule(change)),
              ),
            ),
          ),
        );
      }),
      Effect.forkScoped,
    );
  }),
);

export const makeWithRelease = Effect.fn("ProviderAuthService.makeWithRelease")(function* (
  recordRead: Effect.Success<typeof makeRecordSessionRead>,
  release: ProviderSessionManager.ProviderSessionManagerV2Shape["release"],
) {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const recordSessionRead = (verified: ProviderInstance, nativeId: string) =>
    recordRead(
      verified.instanceId,
      nativeId,
      registry
        .getInstance(verified.instanceId)
        .pipe(
          Effect.map((current) =>
            current === verified
              ? verified.orchestrationAdapter.isSessionAccessDenied?.(nativeId)
              : undefined,
          ),
        ),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderSetupError({
            instanceId: verified.instanceId,
            operation: "verify",
            detail: "Could not update the reconnected conversation.",
            cause,
          }),
      ),
    );
  const credentialChanges = yield* Semaphore.make(1);
  const lastAttempts = new Map<
    ProviderInstanceId,
    { readonly flowId: string | null; readonly signedOutBefore: boolean }
  >();

  const getAuthInstance = Effect.fn("ProviderAuthService.getAuthInstance")(function* (
    instanceId: ProviderInstanceId,
    operation: string,
  ) {
    const instance = yield* registry.getInstance(instanceId);
    if (!instance?.auth) {
      return yield* new ProviderSetupError({
        instanceId,
        operation,
        detail: instance
          ? "This provider does not support sign-in in T3 Code."
          : "This provider instance is no longer available.",
      });
    }
    return { instance, auth: instance.auth };
  });
  const getController = (instanceId: ProviderInstanceId, operation: string) =>
    getAuthInstance(instanceId, operation).pipe(Effect.map(({ auth }) => auth));

  // A provider that was signed out when the attempt began and is signed in now got its login some
  // other way, so the attempt's failure is outdated. A failed account change still applies.
  const dropOutdatedFailure = (
    state: ProviderAuthState,
    snapshot: ProviderInstance["snapshot"],
  ): Stream.Stream<ProviderAuthState> => {
    if (
      (state.phase !== "failed" && state.phase !== "cancelled") ||
      !lastAttempts.get(state.instanceId)?.signedOutBefore
    )
      return Stream.succeed(state);
    // The yield lets the change subscription start before the read, so no check is missed.
    return Stream.merge(
      snapshot.streamChanges,
      Stream.fromEffect(Effect.yieldNow.pipe(Effect.andThen(snapshot.getSnapshot))),
    ).pipe(
      Stream.map((provider): ProviderAuthState =>
        provider.auth.status === "authenticated"
          ? { ...state, phase: "idle", flowId: null, message: null }
          : state,
      ),
      Stream.changesWith((previous, next) => previous.phase === next.phase),
      Stream.takeUntil((next) => next.phase === "idle"),
    );
  };

  // Invalidate credentials using session bindings; model selection may already point to another provider.
  const stopSessions = Effect.fn("ProviderAuthService.stopSessions")(function* (
    instanceId: ProviderInstanceId,
    binding: ProviderAuthController["credentialBinding"],
  ) {
    const failure = (detail: string) =>
      new ProviderSetupError({ instanceId, operation: "stopSessions", detail });
    const affectedIds = new Set([
      instanceId,
      ...(binding === undefined
        ? []
        : (yield* registry.listInstances)
            .filter(
              (instance) =>
                instance.auth?.credentialBinding?.key === binding.key &&
                instance.auth.credentialBinding.owner === binding.owner,
            )
            .map((instance) => instance.instanceId)),
    ]);
    const threadIds = yield* projections
      .getRecoveryThreadIds("runtime")
      .pipe(
        Effect.mapError(() => failure("Could not read the provider's active sessions. Try again.")),
      );
    const released = new Set<ProviderSessionId>();
    yield* Effect.forEach(
      threadIds,
      (threadId) =>
        projections.getThreadRecords(threadId, ["providerSessions"]).pipe(
          Effect.flatMap((projection) =>
            Effect.forEach(
              projection.providerSessions.filter(
                (session) =>
                  affectedIds.has(session.providerInstanceId) &&
                  session.status !== "stopped" &&
                  session.status !== "error" &&
                  !released.has(session.id),
              ),
              (session) =>
                Effect.gen(function* () {
                  if (session.providerInstanceId !== instanceId) {
                    const current = yield* registry.getInstance(session.providerInstanceId);
                    if (
                      !binding ||
                      current?.auth?.credentialBinding?.key !== binding.key ||
                      current.auth.credentialBinding.owner !== binding.owner
                    )
                      return;
                  }
                  yield* release({
                    providerSessionId: session.id,
                    reason: "manual_shutdown",
                    detail: "Provider sign-in changed.",
                  }).pipe(Effect.tap(() => Effect.sync(() => released.add(session.id))));
                }),
              { discard: true },
            ),
          ),
          Effect.mapError(() =>
            failure("Could not stop all sessions for this provider. Try again."),
          ),
        ),
      { discard: true },
    );
    if (binding) {
      yield* Effect.forEach(
        (yield* registry.listInstances).filter(
          (instance) =>
            instance.instanceId !== instanceId &&
            affectedIds.has(instance.instanceId) &&
            instance.auth?.credentialBinding?.key === binding.key &&
            instance.auth.credentialBinding.owner === binding.owner,
        ),
        (instance) => instance.auth?.invalidate ?? Effect.void,
        { discard: true },
      );
    }
  });

  const checkSharedBinding = Effect.fnUntraced(function* (
    instanceId: ProviderInstanceId,
    operation: "start" | "logout" | "removeMethod",
    auth: ProviderAuthController,
  ) {
    const binding = auth.credentialBinding;
    if (!binding) return;
    const instances = yield* registry.listInstances;
    for (const instance of instances) {
      if (
        instance.instanceId !== instanceId &&
        instance.auth?.credentialBinding?.key === binding.key &&
        instance.auth.credentialBinding.owner === binding.owner &&
        instance.auth.isChangingCredentials &&
        (yield* instance.auth.isChangingCredentials)
      ) {
        return yield* new ProviderSetupError({
          instanceId,
          operation,
          detail:
            "Another provider instance is changing this shared sign-in. Finish or cancel it first.",
        });
      }
    }
  });

  return ProviderAuthService.of({
    recordSessionRead,
    reconnectProfile: Effect.fnUntraced(function* (input) {
      const auth = yield* getController(input.instanceId, "export");
      if (!auth.reconnectProfile)
        return yield* new ProviderSetupError({
          instanceId: input.instanceId,
          operation: "export",
          detail: "This provider does not support ChatGPT profile transfer.",
        });
      return yield* auth.reconnectProfile(input.methodId);
    }),
    importProfile: Effect.fn("ProviderAuthService.importProfile")(function (input) {
      return credentialChanges.withPermit(
        Effect.gen(function* () {
          const auth = yield* getController(input.instanceId, "import");
          yield* checkSharedBinding(input.instanceId, "start", auth);
          if (!auth.importProfile)
            return yield* new ProviderSetupError({
              instanceId: input.instanceId,
              operation: "import",
              detail: "This provider does not support ChatGPT profile transfer.",
            });
          lastAttempts.delete(input.instanceId);
          return yield* auth.importProfile(
            input.profile,
            stopSessions(input.instanceId, auth.credentialBinding),
          );
        }),
      );
    }),
    start: Effect.fn("ProviderAuthService.start")(function* (input, ownerSessionId) {
      return yield* credentialChanges.withPermit(
        Effect.gen(function* () {
          const { instance, auth } = yield* getAuthInstance(input.instanceId, "start");
          yield* checkSharedBinding(input.instanceId, "start", auth);
          const before = yield* instance.snapshot.getSnapshot;
          const state = yield* auth.start(
            ownerSessionId,
            stopSessions(input.instanceId, auth.credentialBinding),
            input.methodId,
            input.returnUrl,
            input.callbackMode,
            (nativeId) => recordSessionRead(instance, nativeId),
          );
          // Starting again while a sign-in runs rejoins the same flow.
          if (lastAttempts.get(input.instanceId)?.flowId !== state.flowId)
            lastAttempts.set(input.instanceId, {
              flowId: state.flowId,
              // Unknown is no proof: until the first check, the account may well be signed in.
              signedOutBefore: before.auth.status === "unauthenticated",
            });
          return state;
        }),
      );
    }),
    respond: Effect.fn("ProviderAuthService.respond")(function* (input, ownerSessionId) {
      const auth = yield* getController(input.instanceId, "respond");
      if (!auth.respond) {
        return yield* new ProviderSetupError({
          instanceId: input.instanceId,
          operation: "respond",
          detail: "This provider does not accept this sign-in interaction.",
        });
      }
      return yield* auth.respond(ownerSessionId, input);
    }),
    complete: Effect.fn("ProviderAuthService.complete")(function* (input, ownerSessionId) {
      const auth = yield* getController(input.instanceId, "complete");
      return yield* auth.complete(ownerSessionId, input);
    }),
    cancel: Effect.fn("ProviderAuthService.cancel")(function* (input, ownerSessionId) {
      const auth = yield* getController(input.instanceId, "cancel");
      return yield* auth.cancel(ownerSessionId, input.flowId);
    }),
    removeMethod: Effect.fn("ProviderAuthService.removeMethod")(function (input) {
      return credentialChanges.withPermit(
        Effect.gen(function* () {
          const auth = yield* getController(input.instanceId, "removeMethod");
          yield* checkSharedBinding(input.instanceId, "removeMethod", auth);
          if (!auth.removeMethod)
            return yield* new ProviderSetupError({
              instanceId: input.instanceId,
              operation: "removeMethod",
              detail: "This provider does not support removing saved sign-in methods.",
            });
          return yield* auth.removeMethod(input.methodId);
        }),
      );
    }),
    logout: Effect.fn("ProviderAuthService.logout")(function* (input) {
      return yield* credentialChanges.withPermit(
        Effect.gen(function* () {
          const auth = yield* getController(input.instanceId, "logout");
          yield* checkSharedBinding(input.instanceId, "logout", auth);
          lastAttempts.delete(input.instanceId);
          return yield* auth.logout(stopSessions(input.instanceId, auth.credentialBinding));
        }),
      );
    }),
    subscribe: Function.flow(
      Effect.fn("ProviderAuthService.subscribe")(function* (input, ownerSessionId) {
        const changes = yield* registry.subscribeChanges;
        const initial = yield* getAuthInstance(input.instanceId, "subscribe");
        return Stream.concat(
          Stream.succeed(initial),
          Stream.fromSubscription(changes).pipe(
            Stream.mapEffect(() => getAuthInstance(input.instanceId, "subscribe")),
          ),
        ).pipe(
          Stream.changesWith((previous, next) => previous.auth === next.auth),
          Stream.switchMap(({ auth, instance }) =>
            auth
              .subscribe(ownerSessionId)
              .pipe(Stream.switchMap((state) => dropOutdatedFailure(state, instance.snapshot))),
          ),
        );
      }),
      Stream.unwrap,
    ),
    tryHandlePromptCommand: Effect.fn("ProviderAuthService.tryHandlePromptCommand")(
      function* (input) {
        const instance = yield* registry.getInstance(input.instanceId);
        if (!instance?.auth?.isLogoutPrompt?.(input.text, input.hasAttachments)) {
          return false;
        }
        if (!input.sentByPerson) {
          return yield* new ProviderSetupError({
            instanceId: input.instanceId,
            operation: "logout",
            detail: "Only a person can sign out of a provider from chat. Sign out in Settings.",
          });
        }
        return yield* credentialChanges.withPermit(
          Effect.gen(function* () {
            const auth = yield* getController(input.instanceId, "logout");
            if (!auth.isLogoutPrompt?.(input.text, input.hasAttachments)) return false;
            yield* checkSharedBinding(input.instanceId, "logout", auth);
            lastAttempts.delete(input.instanceId);
            yield* auth.logout(stopSessions(input.instanceId, auth.credentialBinding));
            return true;
          }),
        );
      },
    ),
  });
});

const makeProviderAuthService = Effect.gen(function* () {
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  return yield* makeWithRelease(yield* makeRecordSessionRead, providerSessions.release);
});

export const layer = Layer.effect(ProviderAuthService, makeProviderAuthService);
