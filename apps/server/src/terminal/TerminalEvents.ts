import type { TerminalEvent, TerminalSummary } from "@t3tools/contracts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as TerminalManager from "./Manager.ts";

type TerminalMetadataChange = {
  readonly type: "changed" | "removed";
  readonly threadId: string;
  readonly terminalId: string;
};
type ReadTerminal = (input: {
  readonly threadId: string;
  readonly terminalId: string;
}) => Effect.Effect<TerminalSummary | null>;
type Events = {
  readonly subscribe: TerminalManager.TerminalManager["Service"]["subscribe"];
  readonly subscribeMetadata: TerminalManager.TerminalManager["Service"]["subscribeMetadata"];
  readonly listMetadata: Effect.Effect<ReadonlyArray<TerminalSummary>>;
  readonly setSnapshot: (
    read: () => Effect.Effect<ReadonlyArray<TerminalSummary>>,
    readTerminal: ReadTerminal,
  ) => Effect.Effect<void>;
  readonly publish: (event: TerminalEvent) => Effect.Effect<void>;
  readonly publishMetadata: (change: TerminalMetadataChange) => void;
};
export class TerminalEvents extends Context.Reference<Events | undefined>(
  "t3/terminal/TerminalEvents",
  { defaultValue: () => undefined },
) {}
const MAX_PENDING_TERMINAL_METADATA_CHANGES = 256;
/** Metadata describes this process's sessions, which are empty until the first terminal opens. */
export const make = Effect.gen(function* () {
  const managerId = yield* randomUuidV4;
  const workerScope = yield* Effect.scope;
  let readSnapshot = (): Effect.Effect<ReadonlyArray<TerminalSummary>> => Effect.succeed([]);
  let readTerminal: ReadTerminal = () => Effect.succeed(null);
  const listeners = new Set<(event: TerminalEvent) => Effect.Effect<void>>();
  const metadataListeners = new Set<(change: TerminalMetadataChange) => void>();
  const subscribe: Events["subscribe"] = (listener, registerCleanup) =>
    Effect.sync(() => {
      listeners.add(listener);
      const stop = () => {
        listeners.delete(listener);
      };
      registerCleanup?.(stop);
      return stop;
    });
  const subscribeMetadata: TerminalManager.TerminalManager["Service"]["subscribeMetadata"] = (
    listener,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const queue = yield* Queue.dropping<TerminalMetadataChange>(
          MAX_PENDING_TERMINAL_METADATA_CHANGES,
        );
        let needsSnapshot = false;
        const offer = (change: TerminalMetadataChange) => {
          if (!Queue.offerUnsafe(queue, change)) needsSnapshot = true;
        };
        const stop = () => {
          metadataListeners.delete(offer);
          Queue.shutdownUnsafe(queue);
        };
        metadataListeners.add(offer);

        // Buffer changes during snapshot delivery and drain them before later arrivals.
        const snapshot = Effect.suspend(readSnapshot).pipe(
          Effect.flatMap((terminals) => listener({ type: "snapshot", terminals, managerId })),
        );

        yield* restore(snapshot).pipe(Effect.onError(() => Effect.sync(stop)));
        const recover = Queue.clear(queue).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              // Drops before this point are covered by the snapshot. Later drops require another.
              needsSnapshot = false;
              return snapshot;
            }),
          ),
          Effect.onError(() =>
            Effect.sync(() => {
              needsSnapshot = true;
            }),
          ),
        );
        const deliverChange = ({ type, threadId, terminalId }: TerminalMetadataChange) =>
          readTerminal({ threadId, terminalId }).pipe(
            Effect.flatMap((session) => {
              if (type === "removed") {
                return session === null
                  ? listener({ type: "remove", threadId, terminalId })
                  : Effect.void;
              }
              return session !== null
                ? listener({ type: "upsert", terminal: session })
                : Effect.void;
            }),
          );
        const delivery = Queue.take(queue).pipe(
          Effect.flatMap((change) =>
            (needsSnapshot ? recover : deliverChange(change)).pipe(
              Effect.ignoreCause({ log: true }),
            ),
          ),
        );

        const worker = yield* Effect.forever(delivery).pipe(
          Effect.ensuring(Effect.sync(stop)),
          Effect.interruptible,
          Effect.forkIn(workerScope),
        );
        return () => {
          worker.interruptUnsafe();
          stop();
        };
      }),
    );

  const publish: Events["publish"] = Effect.fnUntraced(function* (event) {
    for (const listener of listeners)
      yield* listener(event).pipe(Effect.ignoreCause({ log: true }));
  });
  return {
    subscribe,
    subscribeMetadata,
    publish,
    listMetadata: Effect.suspend(() => readSnapshot()),
    publishMetadata: (change) => {
      for (const listener of metadataListeners) listener(change);
    },
    setSnapshot: (read, readOne) =>
      Effect.sync(() => {
        readSnapshot = read;
        readTerminal = readOne;
      }),
  } satisfies Events;
});
