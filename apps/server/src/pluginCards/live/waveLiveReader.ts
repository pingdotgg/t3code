import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ProcessRunner from "../../processRunner.ts";
import { DispatchLiveSnapshot, type DispatchLivePart } from "../sources/dispatchWaveSnapshot.ts";
import { runLocalJson } from "../sources/shared/runLocal.ts";

export interface WaveLiveReader {
  readonly read: (
    worktrees: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyMap<string, ReadonlyArray<DispatchLivePart>>>;
}

const DP_TIMEOUT = Duration.seconds(15);
const WAVE_LIVE_CONCURRENCY = 4;
const STAMPED_WAVE_FILE = /^wave-run-.+\.json/;
const decodeAliveMarker = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ pid: Schema.Number })),
);

export const makeWaveLiveReader = Effect.fn("WaveLiveReader.make")(function* (options: {
  readonly procRoot: string;
}): Effect.fn.Return<
  WaveLiveReader,
  never,
  FileSystem.FileSystem | Path.Path | ProcessRunner.ProcessRunner
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const permit = yield* Semaphore.make(1);
  const cache = new Map<string, { stamp: string; parts: ReadonlyArray<DispatchLivePart> }>();

  const isPidAlive = Effect.fn("WaveLiveReader.isPidAlive")(function* (
    marker: string,
    procPresent: boolean,
  ) {
    const text = yield* fs.readFileString(marker).pipe(Effect.option);
    const pid = Option.flatMap(text, decodeAliveMarker);
    if (Option.isNone(pid)) return "?";
    if (!procPresent) return "+";
    const exists = yield* fs
      .exists(path.join(options.procRoot, String(pid.value.pid)))
      .pipe(Effect.orElseSucceed(() => true));
    return exists ? "+" : "-";
  });

  const waveRunStamp = Effect.fn("WaveLiveReader.waveRunStamp")(function* (
    worktree: string,
    procPresent: boolean,
  ) {
    const work = path.join(worktree, ".claude", "work");
    const names = yield* fs.readDirectory(work).pipe(Effect.orElseSucceed(() => []));
    const rows: Array<string> = [];
    for (const name of names.filter((entry) => STAMPED_WAVE_FILE.test(entry)).toSorted()) {
      const file = path.join(work, name);
      const info = yield* fs.stat(file).pipe(Effect.option);
      if (Option.isNone(info) || info.value.type !== "File") continue;
      const alive = name.endsWith(".alive") ? yield* isPidAlive(file, procPresent) : "";
      const mtime = Option.getOrNull(Option.map(info.value.mtime, (at) => at.getTime()));
      rows.push(`${name}:${Number(info.value.size)}:${mtime}${alive}`);
    }
    return rows.join("\n");
  });

  const readWorktree = Effect.fn("WaveLiveReader.readWorktree")(function* (
    worktree: string,
    procPresent: boolean,
  ): Effect.fn.Return<ReadonlyArray<DispatchLivePart>> {
    const stamp = yield* waveRunStamp(worktree, procPresent);
    if (stamp === "") {
      cache.delete(worktree);
      return [];
    }
    const cached = cache.get(worktree);
    if (cached?.stamp === stamp) return cached.parts;

    const snapshot = yield* runLocalJson(DispatchLiveSnapshot, {
      command: "dp",
      args: ["wave", "live", "--dir", worktree, "--json"],
      cwd: worktree,
      timeout: DP_TIMEOUT,
    }).pipe(Effect.provideService(ProcessRunner.ProcessRunner, runner));
    if (snapshot === null) {
      yield* Effect.logWarning("dp wave live is unreadable for a part worktree", { worktree });
      const parts = cached?.parts ?? [];
      // Cached under the failed stamp so an unchanged worktree is not re-read on every snapshot.
      cache.set(worktree, { stamp, parts });
      return parts;
    }
    cache.set(worktree, { stamp, parts: snapshot.parts });
    return snapshot.parts;
  });

  const read = Effect.fn("WaveLiveReader.read")(function* (worktrees: ReadonlyArray<string>) {
    const procPresent = yield* fs.exists(options.procRoot).pipe(Effect.orElseSucceed(() => false));
    const rows = yield* Effect.forEach(
      new Set(worktrees),
      (worktree) =>
        readWorktree(worktree, procPresent).pipe(Effect.map((parts) => [worktree, parts] as const)),
      { concurrency: WAVE_LIVE_CONCURRENCY },
    );
    return new Map(rows);
  }, permit.withPermits(1));

  return { read };
});
