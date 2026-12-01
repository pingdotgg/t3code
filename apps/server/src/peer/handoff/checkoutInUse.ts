import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const PROC_ROOT = "/proc";
const WAVE_ALIVE_FILE = /^wave-run-.+\.json\.alive$/;

const decodeAliveMarker = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ pid: Schema.Number, startToken: Schema.optionalKey(Schema.String) }),
  ),
);
const decodeRegistryEntry = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      orchestratorPid: Schema.optionalKey(Schema.Number),
      orchestratorCwd: Schema.optionalKey(Schema.String),
      closed: Schema.optionalKey(Schema.Boolean),
    }),
  ),
);

/** Field 22 of `/proc/<pid>/stat`, the process start time. The name in field 2 may hold spaces. */
const startTimeOf = (stat: string) => {
  const nameEnd = stat.lastIndexOf(")");
  return nameEnd < 0 ? undefined : stat.slice(nameEnd + 2).split(" ")[19];
};

/**
 * The dispatch run, if any, that holds `checkout` alive: a wave run's `.alive` marker in it, or
 * an open initiative whose orchestrator runs in it. Anything unreadable or malformed counts as
 * not live, so a failed read never blocks a move. Reads only; `dp` commands write.
 */
export const liveDispatchRunIn = Effect.fn("ThreadHandoff.liveDispatchRunIn")(function* (input: {
  readonly checkout: string;
  readonly initiativesDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  // A reused pid would otherwise keep a long-dead run alive; the start time tells them apart.
  // Without /proc (macOS) nothing can be checked, so a marker counts as alive, as the
  // initiative board treats it.
  const isPidLive = Effect.fnUntraced(function* (pid: number, startToken?: string) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    const procPresent = yield* fs.exists(PROC_ROOT).pipe(Effect.orElseSucceed(() => false));
    if (!procPresent) return true;
    const procDir = path.join(PROC_ROOT, String(pid));
    const exists = yield* fs.exists(procDir).pipe(Effect.orElseSucceed(() => true));
    if (!exists) return false;
    if (startToken === undefined) return true;
    const stat = yield* fs.readFileString(path.join(procDir, "stat")).pipe(Effect.option);
    const actual = Option.flatMap(stat, (text) => Option.fromNullishOr(startTimeOf(text)));
    return Option.isNone(actual) || actual.value === startToken;
  });

  const canonical = (target: string) =>
    fs.realPath(target).pipe(Effect.orElseSucceed(() => path.resolve(target)));

  const checkout = yield* canonical(input.checkout);

  const liveWaveRun = Effect.fnUntraced(function* () {
    const work = path.join(checkout, ".claude", "work");
    const names = yield* fs.readDirectory(work).pipe(Effect.orElseSucceed(() => []));
    for (const name of names.filter((entry) => WAVE_ALIVE_FILE.test(entry)).toSorted()) {
      const text = yield* fs.readFileString(path.join(work, name)).pipe(Effect.option);
      const marker = Option.flatMap(text, decodeAliveMarker);
      if (Option.isNone(marker)) continue;
      if (yield* isPidLive(marker.value.pid, marker.value.startToken)) {
        return {
          reason: `A dispatch wave is running in this checkout (pid ${marker.value.pid}). Let it finish or stop it, then move the thread.`,
        };
      }
    }
    return null;
  });

  const isInside = (candidate: string) => {
    const relative = path.relative(checkout, candidate);
    return (
      relative === "" ||
      (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
  };

  const liveInitiative = Effect.fnUntraced(function* () {
    const live = path.join(input.initiativesDir, ".live");
    const names = yield* fs.readDirectory(live).pipe(Effect.orElseSucceed(() => []));
    for (const name of names.filter((entry) => entry.endsWith(".json")).toSorted()) {
      const text = yield* fs.readFileString(path.join(live, name)).pipe(Effect.option);
      const entry = Option.flatMap(text, decodeRegistryEntry);
      if (Option.isNone(entry)) continue;
      const { orchestratorPid, orchestratorCwd, closed } = entry.value;
      if (closed === true || orchestratorPid === undefined || orchestratorCwd === undefined) {
        continue;
      }
      if (!isInside(yield* canonical(orchestratorCwd))) continue;
      if (yield* isPidLive(orchestratorPid)) {
        return {
          reason: `The orchestrator of the initiative ${name.slice(0, -".json".length)} is running in this checkout (pid ${orchestratorPid}). Close the initiative or stop its orchestrator, then move the thread.`,
        };
      }
    }
    return null;
  });

  return (yield* liveWaveRun()) ?? (yield* liveInitiative());
});
