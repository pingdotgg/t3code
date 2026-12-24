import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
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

type QueuedRun = Pick<OrchestrationV2Run, "id" | "requestedAt">;
type DenialHold = (run: QueuedRun) => boolean;
interface Change extends SessionRead {
  readonly queuedAtDenial: DenialHold | null;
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
    readonly prepareResume: (
      instanceId: ProviderInstanceId,
      nativeId: string,
      runIds: ReadonlyArray<RunId>,
    ) => Effect.Effect<Effect.Effect<void>>;
    readonly pendingHold: (
      instanceId: ProviderInstanceId,
      nativeId: string,
      run: QueuedRun,
    ) => Effect.Effect<boolean>;
  }
>()("@t3tools/provider-core/server/ProviderSessionAccessChanges") {}

export const layer = Layer.effect(
  ProviderSessionAccessChanges,
  Effect.gen(function* () {
    const changes = yield* PubSub.unbounded<Change>();
    const pending = new Set<
      SessionRead & { snapshot: Effect.Effect<DenialHold | null>; resumed: Set<RunId> }
    >();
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
        const deniedAt = yield* DateTime.now;
        const resumed = new Set<RunId>();
        const snapshot = yield* Effect.cached(
          queue.pipe(
            Effect.map((ids): DenialHold | null => {
              if (ids?.length === 0) return null;
              const queued = ids === null ? null : new Set(ids);
              return (run) =>
                !resumed.has(run.id) &&
                (queued === null
                  ? DateTime.isLessThanOrEqualTo(run.requestedAt, deniedAt)
                  : queued.has(run.id));
            }),
          ),
        );
        const entry = { ...read, snapshot, resumed };
        pending.add(entry);
        const recorded = Effect.sync(() => {
          pending.delete(entry);
        });
        const hold = yield* snapshot;
        if (!hold) yield* recorded;
        yield* PubSub.publish(changes, {
          ...read,
          queuedAtDenial: hold ?? (() => false),
          recorded,
        });
      }, Effect.uninterruptible),
      prepareResume: Effect.fn("ProviderSessionAccessChanges.prepareResume")(
        (instanceId, nativeId, runIds) =>
          Effect.sync(() => {
            const entries = Array.from(pending).filter(
              (entry) => entry.instanceId === instanceId && entry.nativeId === nativeId,
            );
            return Effect.sync(() => {
              for (const entry of entries) {
                for (const id of runIds) entry.resumed.add(id);
              }
            });
          }),
      ),
      pendingHold: Effect.fn("ProviderSessionAccessChanges.pendingHold")(
        function* (instanceId, nativeId, run) {
          for (const entry of pending) {
            if (entry.instanceId !== instanceId || entry.nativeId !== nativeId) continue;
            if ((yield* entry.snapshot)?.(run)) return true;
          }
          return false;
        },
      ),
    });
  }),
);
