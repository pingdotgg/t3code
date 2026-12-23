import {
  ProviderSetupError,
  type ChatGptReconnectProfile,
  type ChatGptTransferredProfile,
  type ProviderAuthRespondInput,
  type ProviderAuthStartInput,
  type ProviderAuthState,
  type ProviderInstanceId,
  type ProviderSessionId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";

import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import type {
  ProviderAuthController,
  SessionReleaseTiming,
} from "@t3tools/provider-core/server/auth";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";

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
    readonly releaseSessionsForExternalChange: (
      input: ProviderAuthTarget & { readonly when: SessionReleaseTiming },
    ) => Effect.Effect<void, ProviderSetupError>;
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

export const makeWithRelease = Effect.fn("ProviderAuthService.makeWithRelease")(function* (
  release: ProviderSessionManager.ProviderSessionManagerV2Shape["release"],
  releaseAfterTurn: ProviderSessionManager.ProviderSessionManagerV2Shape["releaseAfterTurn"],
) {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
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
    return { auth: instance.auth, snapshot: instance.snapshot };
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
  // A sign-in lets running turns finish first; a sign-out removes the credentials they run on.
  const stopSessions = Effect.fn("ProviderAuthService.stopSessions")(function* (
    instanceId: ProviderInstanceId,
    binding: ProviderAuthController["credentialBinding"],
    when: SessionReleaseTiming = "now",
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
                  const target = {
                    providerSessionId: session.id,
                    reason: "manual_shutdown" as const,
                    detail: "Provider sign-in changed.",
                  };
                  yield* (when === "afterTurn" ? releaseAfterTurn(target) : release(target)).pipe(
                    Effect.tap(() => Effect.sync(() => released.add(session.id))),
                  );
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
    // Invalidating a peer closes its admitted sessions at once, so only a sign-out does it.
    if (binding && when === "now") {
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
            stopSessions(input.instanceId, auth.credentialBinding, "afterTurn"),
          );
        }),
      );
    }),
    start: Effect.fn("ProviderAuthService.start")(function* (input, ownerSessionId) {
      return yield* credentialChanges.withPermit(
        Effect.gen(function* () {
          const { auth, snapshot } = yield* getAuthInstance(input.instanceId, "start");
          yield* checkSharedBinding(input.instanceId, "start", auth);
          const before = yield* snapshot.getSnapshot;
          const state = yield* auth.start(
            ownerSessionId,
            stopSessions(input.instanceId, auth.credentialBinding, "afterTurn"),
            input.methodId,
            input.returnUrl,
            input.callbackMode,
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
    releaseSessionsForExternalChange: Effect.fn(
      "ProviderAuthService.releaseSessionsForExternalChange",
    )(function (input) {
      return credentialChanges.withPermit(
        Effect.gen(function* () {
          const auth = yield* getController(input.instanceId, "stopSessions");
          yield* stopSessions(input.instanceId, auth.credentialBinding, input.when);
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
          Stream.switchMap(({ auth, snapshot }) =>
            auth
              .subscribe(ownerSessionId)
              .pipe(Stream.switchMap((state) => dropOutdatedFailure(state, snapshot))),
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
  return yield* makeWithRelease(providerSessions.release, providerSessions.releaseAfterTurn);
});

export const layer = Layer.effect(
  ProviderAuthService,
  Effect.gen(function* () {
    const service = yield* makeProviderAuthService;
    const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    // Subscribed inside the fork so layer build never waits on the registry.
    yield* Effect.gen(function* () {
      const changes = yield* registry.subscribeChanges;
      yield* Stream.concat(Stream.succeed(undefined), Stream.fromSubscription(changes)).pipe(
        Stream.mapEffect(() => registry.listInstances),
        Stream.switchMap((instances) =>
          Stream.mergeAll(
            instances.flatMap((instance) =>
              instance.auth?.externalChanges
                ? [
                    instance.auth.externalChanges.pipe(
                      Stream.map((when) => ({ instanceId: instance.instanceId, when })),
                    ),
                  ]
                : [],
            ),
            { concurrency: "unbounded" },
          ),
        ),
        Stream.runForEach((change) =>
          service.releaseSessionsForExternalChange(change).pipe(Effect.ignoreCause({ log: true })),
        ),
      );
    }).pipe(Effect.forkScoped);
    return service;
  }),
);
