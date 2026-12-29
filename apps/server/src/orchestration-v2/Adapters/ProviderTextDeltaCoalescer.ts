import { makeStreamingText, trackStreamingText } from "@t3tools/provider-core/server/streamingText";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

export interface ProviderTextDeltaUpdate {
  readonly turnId: string;
  readonly itemId: string;
  readonly text: string;
  readonly completed: boolean;
  readonly discarded?: true;
  readonly interrupted?: true;
}

type FlushAction = (itemId: string) => "complete" | "interrupt" | "discard" | "skip";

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
  readonly flushTurn: (turnId: string, action?: FlushAction) => Effect.Effect<void>;
}

interface BufferedProviderText {
  readonly turnId: string;
  readonly itemId: string;
  readonly buffer: ReturnType<typeof makeStreamingText>;
  dirty: boolean;
}

function providerTextBufferKey(turnId: string, itemId: string): string {
  return `${turnId}\u0000${itemId}`;
}

export const makeProviderTextDeltaCoalescer = Effect.fn("makeProviderTextDeltaCoalescer")(
  function* (input: {
    readonly flushIntervalMs: number;
    readonly emit: (update: ProviderTextDeltaUpdate) => Effect.Effect<void>;
  }): Effect.fn.Return<ProviderTextDeltaCoalescer, never, Scope.Scope> {
    const buffered = new Map<string, BufferedProviderText>();
    let flushScheduled = false;
    const flushLock = yield* Semaphore.make(1);
    const coalescerScope = yield* Effect.scope;

    const drain = (options: {
      readonly predicate: (message: BufferedProviderText) => boolean;
      readonly completed: boolean;
      readonly onlyDirty: boolean;
      readonly releaseSchedule?: boolean;
      readonly action?: FlushAction;
    }) =>
      flushLock.withPermit(
        Effect.gen(function* () {
          const updates: Array<ProviderTextDeltaUpdate> = [];
          const matchedKeys: Array<string> = [];
          for (const [key, message] of buffered) {
            if (!options.predicate(message) || (options.onlyDirty && !message.dirty)) {
              continue;
            }
            const action = options.action?.(message.itemId);
            if (action === "skip") continue;
            matchedKeys.push(key);
            const discarded = action === "discard";
            const snapshot = discarded ? undefined : message.buffer.snapshot();
            updates.push(
              trackStreamingText(
                {
                  turnId: message.turnId,
                  itemId: message.itemId,
                  text: snapshot?.text ?? "",
                  completed: options.completed,
                  ...(discarded ? { discarded: true as const } : {}),
                  ...(action === "interrupt" ? { interrupted: true as const } : {}),
                },
                snapshot,
              ),
            );
          }
          const emitUpdates = Effect.forEach(updates, input.emit, { discard: true });
          yield* options.releaseSchedule === true
            ? emitUpdates.pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    flushScheduled = false;
                  }),
                ),
              )
            : emitUpdates;
          for (const key of matchedKeys) {
            if (options.completed) {
              buffered.delete(key);
            } else {
              const message = buffered.get(key);
              if (message !== undefined) message.dirty = false;
            }
          }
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
                const shouldSchedule = yield* flushLock.withPermit(
                  Effect.sync(() => {
                    const key = providerTextBufferKey(turnId, itemId);
                    const existing = buffered.get(key);
                    if (existing !== undefined) {
                      existing.buffer.append(delta);
                      existing.dirty = true;
                    } else {
                      const buffer = makeStreamingText();
                      buffer.append(delta);
                      buffered.set(key, {
                        turnId,
                        itemId,
                        buffer,
                        dirty: true,
                      });
                    }
                    if (flushScheduled) return false;
                    flushScheduled = true;
                    return true;
                  }),
                );
                if (shouldSchedule) {
                  yield* Effect.sleep(Duration.millis(Math.max(1, input.flushIntervalMs))).pipe(
                    Effect.andThen(flushDirty),
                    Effect.interruptible,
                    Effect.forkIn(coalescerScope),
                  );
                }
              }),
            ),
      complete: ({ turnId, itemId, finalText, emitEmpty = true }) =>
        flushLock.withPermit(
          Effect.gen(function* () {
            const key = providerTextBufferKey(turnId, itemId);
            const existing = buffered.get(key);
            const text = finalText !== undefined ? finalText : (existing?.buffer.text ?? "");
            if (emitEmpty || text.length > 0) {
              yield* input.emit({ turnId, itemId, text, completed: true });
            }
            buffered.delete(key);
            return text;
          }),
        ),
      flushTurn: (turnId, action) =>
        drain({
          predicate: (message) => message.turnId === turnId,
          completed: true,
          onlyDirty: false,
          ...(action ? { action } : {}),
        }),
    };
  },
);
