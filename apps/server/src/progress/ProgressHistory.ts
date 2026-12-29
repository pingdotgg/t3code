import { ProgressTaskSnapshot } from "@t3tools/contracts/progress";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

const History = Schema.fromJsonString(Schema.Array(ProgressTaskSnapshot));
const encodeHistory = Schema.encodeEffect(History);
const decodeHistory = Schema.decodeEffect(History);
const MAX_BUILDS = 64;
const MAX_PER_THREAD = 12;

// Older builds restarted the parent clock during recovery. A shared lane start
// distinguishes that correction from a separate attempt using the same build ID.
function reconcileHistory(rows: readonly ProgressTaskSnapshot[]) {
  const completed = new Set<string>();
  return rows.filter((row) => {
    const build = row.id.slice(row.startedAt.length + 1);
    const key = (lane: ProgressTaskSnapshot["lanes"][number]) =>
      JSON.stringify([row.threadId, build, lane.id, lane.startedAt]);
    if (row.state === "completed") {
      for (const lane of row.lanes) completed.add(key(lane));
    }
    return row.state !== "error" || !row.lanes.some((lane) => completed.has(key(lane)));
  });
}

export const makeProgressHistory = Effect.fn("ProgressHistory.make")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(stateDir, "build-history.json");
  const dirty = yield* Queue.sliding<void>(1);
  let builds: readonly ProgressTaskSnapshot[] = yield* fs.readFileString(file).pipe(
    Effect.flatMap(decodeHistory),
    Effect.map(reconcileHistory),
    Effect.orElseSucceed(() => []),
  );
  const save = Effect.fn("ProgressHistory.save")(function* () {
    const json = yield* encodeHistory(builds);
    yield* fs.writeFileString(file + ".tmp", json, { mode: 0o600 });
    yield* fs.rename(file + ".tmp", file);
  });
  yield* Queue.take(dirty).pipe(
    Effect.andThen(() => save().pipe(Effect.ignore)),
    Effect.forever,
    Effect.forkScoped,
  );

  return {
    reopen(task: ProgressTaskSnapshot) {
      const id = task.startedAt + "/" + task.id;
      const remaining = builds.filter(
        (item) => item.threadId !== task.threadId || item.id !== id || item.state !== "error",
      );
      if (remaining.length === builds.length) return;
      builds = remaining;
      Queue.offerUnsafe(dirty, undefined);
    },
    record(task: ProgressTaskSnapshot) {
      if (!task.threadId || (task.state !== "completed" && task.state !== "error")) return;
      // A terminal can contain arbitrary command text. Only keep the short labels and measurements.
      const brief = <T extends ProgressTaskSnapshot["lanes"][number]>(row: T) => ({
        ...row,
        pid: null,
        detail: null,
        transferTarget: null,
        label: row.label.slice(0, 160),
        etaSeconds: null,
      });
      const id = task.startedAt + "/" + task.id;
      const snapshot = {
        ...brief(task),
        id,
        terminalId: null,
        lanes: task.lanes.slice(0, 64).map(brief),
      };
      let seen = 0;
      builds = [
        snapshot,
        ...builds.filter(
          (item) => item.threadId !== task.threadId || (item.id !== id && ++seen < MAX_PER_THREAD),
        ),
      ].slice(0, MAX_BUILDS);
      Queue.offerUnsafe(dirty, undefined);
    },
    list(threadId: string) {
      return builds.filter((item) => item.threadId === threadId);
    },
  };
});
