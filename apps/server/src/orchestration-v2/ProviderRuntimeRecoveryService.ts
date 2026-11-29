import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { ThreadId } from "@t3tools/contracts";
import * as LazyResource from "../LazyResource.ts";

export class ProviderRuntimeRecoveryError extends Schema.TaggedError<ProviderRuntimeRecoveryError>()(
  "ProviderRuntimeRecoveryError",
  {
    operation: Schema.Literals(["read-projections", "reconcile", "drain-outbox"]),
    threadId: Schema.optional(ThreadId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Provider runtime recovery failed during ${this.operation}.`;
  }
}

export interface ProviderRuntimeRecoverySummary {
  readonly terminalizedRuns: number;
  readonly stoppedSessions: number;
  readonly closedRequests: number;
  readonly retiredEffects: number;
  readonly requeuedEffects: number;
}

export interface ProviderRuntimeReconciliationSummary {
  readonly terminalizedRuns: number;
  readonly stoppedSessions: number;
  readonly closedRequests: number;
  readonly retiredEffects: number;
  readonly requeuedEffects: number;
}

export class ProviderRuntimeRecoveryService extends Context.Service<
  ProviderRuntimeRecoveryService,
  {
    readonly reconcile: (
      trigger: "startup" | "shutdown",
    ) => Effect.Effect<ProviderRuntimeReconciliationSummary, ProviderRuntimeRecoveryError>;
    readonly prepareForShutdown: Effect.Effect<void, ProviderRuntimeRecoveryError>;
    readonly recover: Effect.Effect<ProviderRuntimeRecoverySummary, ProviderRuntimeRecoveryError>;
  }
>()("t3/orchestration-v2/ProviderRuntimeRecoveryService") {}

export const layer = LazyResource.layer(
  ProviderRuntimeRecoveryService,
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const { get } = yield* LazyResource.makeLayer(
      ProviderRuntimeRecoveryService,
      Effect.map(
        Effect.promise(() => import("./ProviderRuntimeRecoveryServiceLive.ts")),
        (live) => live.layer,
      ),
    );
    const reconcile = Effect.fn("ProviderRuntimeRecoveryService.discover")(function* (
      trigger: "startup" | "shutdown",
    ) {
      const candidates = yield* projections
        .getRecoveryThreadIds("runtime")
        .pipe(
          Effect.mapError(
            (cause) => new ProviderRuntimeRecoveryError({ operation: "read-projections", cause }),
          ),
        );
      if (candidates.length > 0)
        return yield* Effect.flatMap(get, (service) => service.reconcile(trigger));
      // Orphaned outbox rows exist independently of active runtime projections.
      const result = yield* outbox.reconcileAfterProcessLoss.pipe(
        Effect.mapError(
          (cause) => new ProviderRuntimeRecoveryError({ operation: "drain-outbox", cause }),
        ),
      );
      return {
        terminalizedRuns: 0,
        stoppedSessions: 0,
        closedRequests: 0,
        retiredEffects: result.cancelled,
        requeuedEffects: result.requeued,
      };
    });
    return ProviderRuntimeRecoveryService.of({
      reconcile,
      recover: reconcile("startup"),
      prepareForShutdown: Effect.gen(function* () {
        const candidates = yield* projections
          .getRecoveryThreadIds("restart-continuations")
          .pipe(
            Effect.mapError(
              (cause) => new ProviderRuntimeRecoveryError({ operation: "read-projections", cause }),
            ),
          );
        if (candidates.length > 0)
          yield* Effect.flatMap(get, (service) => service.prepareForShutdown);
      }),
    });
  }),
);
