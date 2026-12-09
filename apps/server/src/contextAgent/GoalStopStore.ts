import { ThreadId } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";

/** How a person put a thread away. */
export const GoalStopClosing = Schema.Literals(["archived", "settled", "deleted"]);
export type GoalStopClosing = typeof GoalStopClosing.Type;

/**
 * A Goal stop a person's close asked for that the context-agent app has not taken yet: the thread,
 * how it was put away, and the engine conversation as it was when the thread closed. A deleted
 * thread no longer says which conversation it ran as, so the conversation is kept here.
 */
export const GoalStop = Schema.Struct({
  threadId: ThreadId,
  closing: GoalStopClosing,
  appUrl: Schema.String,
  sessionId: Schema.String,
});
export type GoalStop = typeof GoalStop.Type;

/** One stop for each thread and way it was put away. */
export type GoalStopKey = Pick<GoalStop, "threadId" | "closing">;

const GoalStopFile = Schema.Struct({
  version: Schema.Literal(1),
  stops: Schema.Array(GoalStop),
});

const decodeGoalStopFile = Schema.decodeUnknownEffect(Schema.fromJsonString(GoalStopFile));

const sameKey = (left: GoalStopKey, right: GoalStopKey) =>
  left.threadId === right.threadId && left.closing === right.closing;

/**
 * The Goal stops still to send, kept across server restarts so that a thread a person settled or
 * deleted while the app was down still has its Goal stopped, and a stop the app took is not sent
 * again. Saving is best effort: a stop the store could not save is still tried while the server runs.
 */
export class GoalStopStore extends Context.Service<
  GoalStopStore,
  {
    /** The stops not taken yet, as the server left them when it last stopped. */
    readonly list: Effect.Effect<ReadonlyArray<GoalStop>>;
    /** Keeps a stop until it is removed; the same thread and closing again replaces it. */
    readonly add: (stop: GoalStop) => Effect.Effect<void>;
    readonly remove: (key: GoalStopKey) => Effect.Effect<void>;
  }
>()("ca-desktop/contextAgent/GoalStopStore") {}

const make = Effect.fnUntraced(function* (backing: {
  readonly load: Effect.Effect<ReadonlyArray<GoalStop>>;
  readonly save: (stops: ReadonlyArray<GoalStop>) => Effect.Effect<void>;
}) {
  const stops = yield* Ref.make(yield* backing.load);
  const writes = yield* Semaphore.make(1);
  const change = Effect.fnUntraced(function* (
    next: (current: ReadonlyArray<GoalStop>) => ReadonlyArray<GoalStop>,
  ) {
    const current = yield* Ref.get(stops);
    const changed = next(current);
    if (changed.length === current.length && changed.every((stop, at) => stop === current[at]))
      return;
    yield* Ref.set(stops, changed);
    yield* backing.save(changed);
  }, writes.withPermits(1));
  return GoalStopStore.of({
    list: Ref.get(stops),
    add: Effect.fn("GoalStopStore.add")(function* (stop: GoalStop) {
      yield* change((current) => [...current.filter((kept) => !sameKey(kept, stop)), stop]);
    }),
    remove: Effect.fn("GoalStopStore.remove")(function* (key: GoalStopKey) {
      yield* change((current) => current.filter((kept) => !sameKey(kept, key)));
    }),
  });
});

/** Kept in `context-agent-goal-stops.json` in the server's state directory. */
export const layer = Layer.effect(
  GoalStopStore,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const filePath = path.join(stateDir, "context-agent-goal-stops.json");
    const load = fs.readFileString(filePath).pipe(
      Effect.flatMap(decodeGoalStopFile),
      Effect.map((file) => file.stops),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])),
      Effect.catchCause((cause) =>
        Effect.as(
          Effect.logWarning("the context-agent Goal stops left to send could not be read", {
            filePath,
            cause,
          }),
          [],
        ),
      ),
    );
    const save = (stops: ReadonlyArray<GoalStop>) =>
      writeFileStringAtomically({
        filePath,
        contents: `${JSON.stringify({ version: 1, stops })}\n`,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.catchCause((cause) =>
          Effect.logWarning("the context-agent Goal stops left to send could not be saved", {
            filePath,
            cause,
          }),
        ),
      );
    return yield* make({ load, save });
  }),
);

/** Kept in `saved`, which a test shares between the servers it starts one after another. */
export const layerMemory = (saved: Ref.Ref<ReadonlyArray<GoalStop>>) =>
  Layer.effect(
    GoalStopStore,
    make({ load: Ref.get(saved), save: (stops) => Ref.set(saved, stops) }),
  );
