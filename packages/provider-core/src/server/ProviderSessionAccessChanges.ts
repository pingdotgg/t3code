import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import type * as Scope from "effect/Scope";

interface SessionRead {
  readonly instanceId: ProviderInstanceId;
  readonly nativeId: string;
  readonly isSessionAccessDenied: (nativeId: string) => boolean;
}

type Snapshot = ReadonlySet<RunId> | "unavailable";
interface Change extends SessionRead {
  readonly queuedAtDenial: Snapshot | null;
  readonly recorded: Effect.Effect<void>;
}

export class ProviderSessionAccessChanges extends Context.Service<
  ProviderSessionAccessChanges,
  {
    readonly publish: (
      read: SessionRead,
      queue?: Effect.Effect<ReadonlyArray<RunId> | null>,
    ) => Effect.Effect<void>;
    readonly subscribe: Effect.Effect<Stream.Stream<Change>, never, Scope.Scope>;
    readonly reschedule: (change: Change) => Effect.Effect<void>;
    readonly pendingHold: (
      instanceId: ProviderInstanceId,
      nativeId: string,
      runId: RunId,
    ) => Effect.Effect<boolean>;
  }
>()("@t3tools/provider-core/server/ProviderSessionAccessChanges") {}

export const layer = Layer.effect(
  ProviderSessionAccessChanges,
  Effect.gen(function* () {
    const changes = yield* PubSub.unbounded<Change>();
    const pending = new Set<SessionRead & { snapshot: Effect.Effect<Snapshot> }>();
    return ProviderSessionAccessChanges.of({
      subscribe: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
      reschedule: Effect.fn("ProviderSessionAccessChanges.reschedule")((change) =>
        PubSub.publish(changes, change).pipe(Effect.asVoid),
      ),
      publish: Effect.fn("ProviderSessionAccessChanges.publish")(function* (read, queue) {
        if (!queue) {
          yield* PubSub.publish(changes, { ...read, queuedAtDenial: null, recorded: Effect.void });
          return;
        }
        const snapshot = yield* Effect.cached(
          queue.pipe(Effect.map((ids) => (ids === null ? ("unavailable" as const) : new Set(ids)))),
        );
        const entry = { ...read, snapshot };
        pending.add(entry);
        const recorded = Effect.sync(() => {
          pending.delete(entry);
        });
        const queuedAtDenial = yield* snapshot;
        if (queuedAtDenial !== "unavailable" && !queuedAtDenial.size) yield* recorded;
        yield* PubSub.publish(changes, { ...read, queuedAtDenial, recorded });
      }, Effect.uninterruptible),
      pendingHold: Effect.fn("ProviderSessionAccessChanges.pendingHold")(
        function* (instanceId, nativeId, runId) {
          for (const entry of pending) {
            if (entry.instanceId !== instanceId || entry.nativeId !== nativeId) continue;
            const ids = yield* entry.snapshot;
            if (ids === "unavailable" || ids.has(runId)) return true;
          }
          return false;
        },
      ),
    });
  }),
);
