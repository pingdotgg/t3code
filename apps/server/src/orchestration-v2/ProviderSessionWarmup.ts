import type {
  OrchestrationV2ProviderThread,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";

export interface ProviderSessionWarmupShape {
  /**
   * Starts opening the provider session the thread's next turn will use, so a message that is
   * still on its way (a voice recording being transcribed) does not wait for the cold start.
   * Returns at once; the open runs in the background and an idle session is released as usual.
   */
  readonly warm: (threadId: ThreadId) => Effect.Effect<void>;
}

/**
 * The provider thread the thread's next turn resumes, when a session can be opened for it ahead
 * of the turn. A new conversation, a provider switch or a broken native thread is left to the turn.
 */
export function warmableProviderThread(context: ProjectionStore.ProjectionThreadProviderContext):
  | (OrchestrationV2ProviderThread & {
      readonly providerSessionId: ProviderSessionId;
      readonly nativeId: string;
    })
  | undefined {
  const { thread } = context;
  const providerThread = context.providerThreads.find(
    (candidate) => candidate.id === thread.activeProviderThreadId,
  );
  const nativeId = providerThread?.nativeThreadRef?.nativeId;
  if (
    thread.archivedAt !== null ||
    providerThread === undefined ||
    providerThread.providerSessionId === null ||
    providerThread.providerInstanceId !== thread.modelSelection.instanceId ||
    providerThread.status === "error" ||
    nativeId == null
  ) {
    return undefined;
  }
  return { ...providerThread, providerSessionId: providerThread.providerSessionId, nativeId };
}

export class ProviderSessionWarmup extends Context.Service<
  ProviderSessionWarmup,
  ProviderSessionWarmupShape
>()("t3/orchestration-v2/ProviderSessionWarmup") {}

export const layer = Layer.effect(
  ProviderSessionWarmup,
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const runtimePolicy = yield* RuntimePolicy.RuntimePolicyV2;
    const layerScope = yield* Effect.scope;
    const opening = new Set<ThreadId>();

    const open = Effect.fn("ProviderSessionWarmup.open")(function* (threadId: ThreadId) {
      const context = yield* projections.getThreadProviderContext(
        threadId,
        // Only the provider thread of the thread's current instance can carry the next turn.
        (yield* projections.getThreadProviderContext(threadId)).thread.modelSelection.instanceId,
      );
      const { thread } = context;
      const providerThread = warmableProviderThread(context);
      if (providerThread === undefined) return "not-warmable" as const;
      const providerSessionId = providerThread.providerSessionId;
      // `get` restarts the idle timer of a live session, which keeps it for the coming message.
      if (Option.isSome(yield* sessions.get(providerSessionId))) return "already-live" as const;
      const existingSession = context.providerSessions.find(
        (candidate) => candidate.id === providerSessionId,
      );
      yield* sessions.open({
        threadId,
        providerSessionId,
        modelSelection: thread.modelSelection,
        runtimePolicy: yield* runtimePolicy.resolve({
          thread,
          modelSelection: thread.modelSelection,
        }),
        ...(existingSession === undefined ? {} : { resumeFromSession: existingSession }),
        initialNativeThreadId: providerThread.nativeId,
        ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
          ? {}
          : {
              initialProviderItemIdentityVersion: providerThread.nativeMetadata.itemIdentityVersion,
            }),
      });
      return "opened" as const;
    });

    const warm: ProviderSessionWarmupShape["warm"] = Effect.fn("ProviderSessionWarmup.warm")(
      function* (threadId) {
        if (opening.has(threadId)) return;
        opening.add(threadId);
        yield* open(threadId).pipe(
          Effect.tap((outcome) =>
            Effect.logDebug("orchestration-v2.session-warmup", { threadId, outcome }),
          ),
          // A turn that starts meanwhile opens the session itself; the warmup only saves it time.
          Effect.catchCause((cause) =>
            Effect.logInfo("orchestration-v2.session-warmup.failed", { threadId, cause }),
          ),
          Effect.ensuring(Effect.sync(() => opening.delete(threadId))),
          Effect.forkIn(layerScope),
        );
      },
    );

    return ProviderSessionWarmup.of({ warm });
  }),
);
