import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

export interface ProviderTextDeltaUpdate {
  readonly turnId: string;
  readonly itemId: string;
  readonly text: string;
  readonly completed: boolean;
  readonly discarded?: true;
}

export interface ProviderTextDeltaCoalescer {
  readonly append: (input: {
    readonly turnId: string;
    readonly itemId: string;
    readonly delta: string;
  }) => Effect.Effect<void>;
  readonly complete: (input: {
    readonly turnId: string;
    readonly itemId: string;
    readonly finalText?: string;
    readonly emitEmpty?: boolean;
  }) => Effect.Effect<string>;
  readonly flushTurn: (
    turnId: string,
    discardItem?: (itemId: string) => boolean,
  ) => Effect.Effect<void>;
}

interface BufferedProviderText {
  readonly turnId: string;
  readonly itemId: string;
  readonly text: string;
  readonly dirty: boolean;
}

function providerTextBufferKey(turnId: string, itemId: string): string {
  return `${turnId}\u0000${itemId}`;
}

export const makeProviderTextDeltaCoalescer = Effect.fn("makeProviderTextDeltaCoalescer")(
  function* (input: {
    readonly flushIntervalMs: number;
    readonly emit: (update: ProviderTextDeltaUpdate) => Effect.Effect<void>;
  }): Effect.fn.Return<ProviderTextDeltaCoalescer, never, Scope.Scope> {
    const buffered = yield* Ref.make(new Map<string, BufferedProviderText>());
    const flushScheduled = yield* Ref.make(false);
    const lastFlushAtByKey = new Map<string, number>();
    const flushLock = yield* Semaphore.make(1);
    const coalescerScope = yield* Effect.scope;
    const recordFlushAt = (key: string, now: number) => {
      lastFlushAtByKey.delete(key);
      lastFlushAtByKey.set(key, now);
      if (lastFlushAtByKey.size > 512) {
        const oldest = lastFlushAtByKey.keys().next().value;
        if (oldest !== undefined) lastFlushAtByKey.delete(oldest);
      }
    };

    const drain = (options: {
      readonly predicate: (message: BufferedProviderText) => boolean;
      readonly completed: boolean;
      readonly onlyDirty: boolean;
      readonly releaseSchedule?: boolean;
      readonly discardItem?: (itemId: string) => boolean;
    }) =>
      flushLock.withPermit(
        Effect.gen(function* () {
          const current = yield* Ref.get(buffered);
          const updates: Array<ProviderTextDeltaUpdate> = [];
          for (const message of current.values()) {
            if (!options.predicate(message) || (options.onlyDirty && !message.dirty)) {
              continue;
            }
            const discarded = options.discardItem?.(message.itemId) === true;
            updates.push({
              turnId: message.turnId,
              itemId: message.itemId,
              text: discarded ? "" : message.text,
              completed: options.completed,
              ...(discarded ? { discarded: true as const } : {}),
            });
          }
          const emitUpdates = Effect.forEach(updates, input.emit, { discard: true });
          yield* options.releaseSchedule === true
            ? emitUpdates.pipe(Effect.ensuring(Ref.set(flushScheduled, false)))
            : emitUpdates;
          if (!options.completed && updates.length > 0) {
            const now = yield* Clock.currentTimeMillis;
            for (const update of updates) {
              // Leading whitespace-only chunks are held downstream before first paint; only start
              // the steady-state throttle window once visible non-whitespace text has flushed.
              if (update.text.trim().length > 0) {
                recordFlushAt(providerTextBufferKey(update.turnId, update.itemId), now);
              }
            }
          }
          yield* Ref.update(buffered, (current) => {
            const next = new Map(current);
            for (const [key, message] of current) {
              if (!options.predicate(message) || (options.onlyDirty && !message.dirty)) {
                continue;
              }
              if (options.completed) {
                next.delete(key);
                lastFlushAtByKey.delete(key);
              } else {
                next.set(key, { ...message, dirty: false });
              }
            }
            return next;
          });
        }),
      );

    const flushDirty = drain({
      predicate: () => true,
      completed: false,
      onlyDirty: true,
      releaseSchedule: true,
    });

    return {
      append: ({ turnId, itemId, delta }) =>
        delta.length === 0
          ? Effect.void
          : Effect.uninterruptible(
              Effect.gen(function* () {
                const key = providerTextBufferKey(turnId, itemId);
                const plan = yield* flushLock.withPermit(
                  Effect.gen(function* () {
                    yield* Ref.update(buffered, (current) => {
                      const existing = current.get(key);
                      const next = new Map(current);
                      next.set(key, {
                        turnId,
                        itemId,
                        text: `${existing?.text ?? ""}${delta}`,
                        dirty: true,
                      });
                      return next;
                    });
                    const shouldSchedule = yield* Ref.modify(flushScheduled, (scheduled) => [
                      !scheduled,
                      true,
                    ]);
                    if (!shouldSchedule) {
                      return { schedule: false as const, delayMs: 0 };
                    }
                    const previousFlushAt = lastFlushAtByKey.get(key);
                    const intervalMs = Math.max(1, input.flushIntervalMs);
                    if (previousFlushAt === undefined) {
                      return { schedule: true as const, delayMs: 0 };
                    }
                    const now = yield* Clock.currentTimeMillis;
                    const elapsedMs = Math.max(0, now - previousFlushAt);
                    return {
                      schedule: true as const,
                      delayMs: elapsedMs < intervalMs ? Math.max(1, intervalMs - elapsedMs) : 0,
                    };
                  }),
                );
                if (plan.schedule) {
                  const flushEffect =
                    plan.delayMs === 0
                      ? flushDirty
                      : Effect.sleep(Duration.millis(plan.delayMs)).pipe(
                          Effect.andThen(flushDirty),
                        );
                  yield* flushEffect.pipe(Effect.interruptible, Effect.forkIn(coalescerScope));
                }
              }),
            ),
      complete: ({ turnId, itemId, finalText, emitEmpty = true }) =>
        flushLock.withPermit(
          Effect.gen(function* () {
            const key = providerTextBufferKey(turnId, itemId);
            const existing = (yield* Ref.get(buffered)).get(key);
            const text = finalText !== undefined ? finalText : (existing?.text ?? "");
            if (emitEmpty || text.length > 0) {
              yield* input.emit({ turnId, itemId, text, completed: true });
            }
            yield* Ref.update(buffered, (current) => {
              const next = new Map(current);
              next.delete(key);
              return next;
            });
            lastFlushAtByKey.delete(key);
            return text;
          }),
        ),
      flushTurn: (turnId, discardItem) =>
        drain({
          predicate: (message) => message.turnId === turnId,
          completed: true,
          onlyDirty: false,
          ...(discardItem ? { discardItem } : {}),
        }),
    };
  },
);
