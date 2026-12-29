/**
 * Problems the desktop app detected (crashes, hangs, a backend that died, a session that never
 * quit cleanly), kept as files until the person sends or dismisses them. The desktop never sends
 * a report itself: the server holds the TruSphere binding (docs/internals/25_problem-reports.md).
 */
import { DetectedProblem, type ProblemCrash } from "@t3tools/contracts/problemReports";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const MAX_KEPT = 20;
const SESSION_MARKER = "session.marker";
const REPORT_FILE = /^report-(\d{13})-([0-9a-f-]{36})\.json$/u;

const decodeProblem = Schema.decodeUnknownEffect(Schema.fromJsonString(DetectedProblem));
const encodeProblem = Schema.encodeEffect(Schema.fromJsonString(DetectedProblem));

export interface ProblemDetection {
  readonly kind: DetectedProblem["kind"];
  readonly crash: ProblemCrash | null;
  /** Defaults to now. */
  readonly occurredAt?: number;
}

export class DesktopProblemSpool extends Context.Service<
  DesktopProblemSpool,
  {
    readonly record: (problem: ProblemDetection) => Effect.Effect<DetectedProblem>;
    /** Newest first. */
    readonly pending: Effect.Effect<ReadonlyArray<DetectedProblem>>;
    readonly dismiss: (id: string) => Effect.Effect<void>;
    /** Each problem as it is recorded. */
    readonly detected: Stream.Stream<DetectedProblem>;
    /** Records an unclean exit if the last session left its marker, then leaves this one's. */
    readonly startSession: Effect.Effect<ReadonlyArray<DetectedProblem>>;
    /** Removes the marker: this session quit cleanly. */
    readonly endSession: Effect.Effect<void>;
  }
>()("@t3tools/desktop/app/DesktopProblemSpool") {}

export const makeWith = Effect.fn("desktop.problemSpool.make")(function* (input: {
  readonly dir: string;
  readonly now?: Effect.Effect<number>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const now = input.now ?? Clock.currentTimeMillis;
  const detected = yield* PubSub.sliding<DetectedProblem>(16);
  const marker = path.join(input.dir, SESSION_MARKER);

  const ensureDir = fs.makeDirectory(input.dir, { recursive: true }).pipe(Effect.ignore);

  const reportFiles = fs.readDirectory(input.dir).pipe(
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
    Effect.map((names) =>
      names
        .flatMap((name) => {
          const match = REPORT_FILE.exec(name);
          return match === null ? [] : [{ name, at: Number(match[1]), id: match[2]! }];
        })
        .sort((a, b) => b.at - a.at || b.name.localeCompare(a.name)),
    ),
  );

  const remove = (name: string) => fs.remove(path.join(input.dir, name)).pipe(Effect.ignore);

  const record = Effect.fn("desktop.problemSpool.record")(function* (problem: ProblemDetection) {
    const at = problem.occurredAt ?? (yield* now);
    const entry: DetectedProblem = {
      id: yield* random.uuidV7(),
      kind: problem.kind,
      occurredAt: DateTime.formatIso(DateTime.makeUnsafe(at)),
      crash: problem.crash,
    };
    yield* ensureDir;
    const name = `report-${String(at).padStart(13, "0")}-${entry.id}.json`;
    yield* encodeProblem(entry).pipe(
      Effect.flatMap((text) => fs.writeFileString(path.join(input.dir, name), text)),
      Effect.catch((error) => Effect.logWarning("could not keep a detected problem", { error })),
    );
    const files = yield* reportFiles;
    yield* Effect.forEach(files.slice(MAX_KEPT), (file) => remove(file.name), { discard: true });
    yield* PubSub.publish(detected, entry);
    return entry;
  });

  const pending = Effect.gen(function* () {
    const files = yield* reportFiles;
    const read = yield* Effect.forEach(files.slice(0, MAX_KEPT), (file) =>
      fs
        .readFileString(path.join(input.dir, file.name))
        .pipe(Effect.flatMap(decodeProblem), Effect.option),
    );
    return read.flatMap((entry) => (entry._tag === "Some" ? [entry.value] : []));
  }).pipe(Effect.withSpan("desktop.problemSpool.pending"));

  const dismiss = Effect.fn("desktop.problemSpool.dismiss")(function* (id: string) {
    const files = yield* reportFiles;
    yield* Effect.forEach(
      files.filter((file) => file.id === id),
      (file) => remove(file.name),
      { discard: true },
    );
  });

  const startSession = Effect.gen(function* () {
    yield* ensureDir;
    const previous = yield* fs.stat(marker).pipe(Effect.option);
    const found: Array<DetectedProblem> = [];
    if (previous._tag === "Some") {
      const mtime = previous.value.mtime;
      found.push(
        yield* record({
          kind: "unclean-exit",
          crash: { process: "main", reason: null, exitCode: null, frames: [] },
          ...(mtime._tag === "Some" ? { occurredAt: mtime.value.getTime() } : {}),
        }),
      );
    }
    yield* fs
      .writeFileString(marker, String(yield* now))
      .pipe(
        Effect.catch((error) => Effect.logWarning("could not leave a session marker", { error })),
      );
    return found;
  }).pipe(Effect.withSpan("desktop.problemSpool.startSession"));

  return DesktopProblemSpool.of({
    record,
    pending,
    dismiss,
    detected: Stream.fromPubSub(detected),
    startSession,
    endSession: remove(SESSION_MARKER),
  });
});

export const layer = Layer.effect(
  DesktopProblemSpool,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const path = yield* Path.Path;
    return yield* makeWith({ dir: path.join(environment.logDir, "problem-reports") });
  }),
);
