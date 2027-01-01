import {
  HostStorageError,
  HostStorageReport,
  type HostStorageAnalysisState,
  type HostStorageProgress,
} from "@t3tools/contracts/resourceTelemetry";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Config from "../config.ts";

const maxReports = 64;
const maxReportBytes = 2 * 1024 * 1024;
const maxFileBytes = 32 * 1024 * 1024;
const savedReports = Schema.fromJsonString(
  Schema.Array(HostStorageReport).check(Schema.isMaxLength(maxReports)),
);
const decode = Schema.decodeUnknownEffect(savedReports);
const encode = Schema.encodeEffect(Schema.fromJsonString(HostStorageReport));
const isHostStorageError = Schema.is(HostStorageError);

type ScanResult = Omit<HostStorageReport, "startedAt" | "completedAt"> & {
  readonly additionalFolders?: readonly HostStorageReport["folder"][];
};

interface State {
  readonly reports: readonly HostStorageReport[];
  readonly active: {
    allDisks: boolean;
    mount: string;
    startedAt: number;
    fiber: Fiber.Fiber<void>;
    progress?: HostStorageProgress;
  } | null;
  readonly failure: { mount: string; message: string; allDisks: boolean } | null;
}

export const makeStorageAnalysis = Effect.fn("HostStorage.makeStorageAnalysis")(function* () {
  const scope = yield* Effect.scope;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* Config.ServerConfig;
  const filePath = path.join(config.stateDir, "storage-analysis-v1.json");
  const indexDir = path.join(config.stateDir, "storage-index");
  const prune = Effect.fn("HostStorage.pruneIndexes")(function* (
    reports: readonly HostStorageReport[],
  ) {
    const keep = new Set(reports.map((report) => report.folder.indexId + ".sqlite"));
    const files = yield* fs.readDirectory(indexDir).pipe(Effect.orElseSucceed(() => []));
    for (const file of files) {
      if (/^[a-f0-9]{64}\.sqlite$/.test(file) && !keep.has(file)) {
        yield* fs.remove(path.join(indexDir, file)).pipe(Effect.ignore);
      }
    }
  });
  const lock = yield* Semaphore.make(1);
  const state = yield* Effect.gen(function* () {
    const reports = yield* fs.stat(filePath).pipe(
      Effect.flatMap((info) =>
        info.type === "File" && info.size <= maxFileBytes
          ? fs.readFileString(filePath).pipe(Effect.flatMap(decode))
          : Effect.succeed([]),
      ),
      Effect.orElseSucceed(() => []),
    );
    return yield* SubscriptionRef.make<State>({ reports, active: null, failure: null });
  }).pipe(Effect.cached);

  const persist = Effect.fn("HostStorage.persistAnalysis")(
    function* (reports: readonly HostStorageReport[]) {
      const encoded: string[] = [];
      const encoder = new TextEncoder();
      let bytes = 2;
      for (const item of reports.slice(0, maxReports)) {
        const json = yield* encode(item);
        const size = encoder.encode(json).length;
        if (size > maxReportBytes)
          return yield* new HostStorageError({ message: "Storage analysis is too large to save." });
        bytes += size + (encoded.length ? 1 : 0);
        if (bytes > maxFileBytes) break;
        encoded.push(json);
      }
      yield* writeFileStringAtomically({ filePath, contents: "[" + encoded.join(",") + "]" }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      return reports.slice(0, encoded.length);
    },
    Effect.tapError((error) => Effect.logWarning("Failed to persist storage analysis", error._tag)),
    Effect.mapError((error) =>
      isHostStorageError(error)
        ? error
        : new HostStorageError({ message: "Could not save storage analysis on this host." }),
    ),
  );

  const watchAnalysis = (mount: string) =>
    Stream.unwrap(
      Effect.map(state, (ref) =>
        SubscriptionRef.changes(ref).pipe(
          Stream.map(({ active, failure, reports }): HostStorageAnalysisState => {
            const scan = active?.allDisks || active?.mount === mount ? active : null;
            return {
              startedAt: scan?.startedAt ?? null,
              ...(scan?.progress ? { progress: scan.progress } : {}),
              report: scan?.progress
                ? null
                : (reports.find((entry) => entry.folder.mount === mount) ?? null),
              error: failure?.allDisks || failure?.mount === mount ? failure.message : null,
            };
          }),
          Stream.changesWith(
            (a, b) =>
              a.startedAt === b.startedAt &&
              a.report === b.report &&
              a.error === b.error &&
              a.progress === b.progress,
          ),
        ),
      ),
    );

  const finish = Effect.fn("HostStorage.finishAnalysis")(function* (
    mount: string,
    startedAt: number,
    exit: Exit.Exit<ScanResult, HostStorageError>,
  ) {
    const ref = yield* state;
    const { reports, active } = yield* SubscriptionRef.get(ref);
    const failed = (message: string) =>
      SubscriptionRef.set(ref, {
        reports,
        active: null,
        failure: { mount, message, allDisks: active?.allDisks ?? false },
      });
    if (Exit.isFailure(exit)) {
      yield* prune(reports);
      if (Cause.hasInterruptsOnly(exit.cause))
        return yield* SubscriptionRef.set(ref, { reports, active: null, failure: null });
      const error = Cause.squash(exit.cause);
      return yield* failed(isHostStorageError(error) ? error.message : "Storage analysis failed.");
    }
    const completedAt = yield* Clock.currentTimeMillis;
    const { additionalFolders = [], ...selected } = exit.value;
    const next = [selected.folder, ...additionalFolders].map((folder) => ({
      ...selected,
      folder,
      startedAt,
      completedAt,
      ...(folder.mount === mount ? {} : { builds: null, profiles: [], disk: false }),
    }));
    const replaced = new Set(next.map((item) => item.folder.mount));
    yield* persist([...next, ...reports.filter((item) => !replaced.has(item.folder.mount))]).pipe(
      Effect.matchEffect({
        onFailure: (error) => prune(reports).pipe(Effect.andThen(failed(error.message))),
        onSuccess: (saved) =>
          SubscriptionRef.set(ref, { reports: saved, active: null, failure: null }).pipe(
            Effect.andThen(prune(saved)),
          ),
      }),
    );
  }, lock.withPermits(1));

  // Every disk analysis also scans host-wide caches and worktrees. Only one may run on a host.
  const start = Effect.fn("HostStorage.startBackgroundScan")(
    function* <R>(
      mount: string,
      scan: (
        update: (progress: HostStorageProgress) => void,
      ) => Effect.Effect<ScanResult, HostStorageError, R>,
      allDisks = false,
    ) {
      const ref = yield* state;
      const { active, reports } = yield* SubscriptionRef.get(ref);
      if (active) {
        if (active.allDisks || (active.mount === mount && !allDisks)) return active.startedAt;
        return yield* new HostStorageError({
          message: "Storage analysis is already running on another disk.",
        });
      }
      const startedAt = yield* Clock.currentTimeMillis;
      const progress = yield* Queue.sliding<HostStorageProgress>(1);
      const fiber = yield* Effect.gen(function* () {
        yield* Stream.fromQueue(progress).pipe(
          Stream.runForEach((value) =>
            SubscriptionRef.update(ref, (current) =>
              current.active?.startedAt === startedAt
                ? { ...current, active: { ...current.active, progress: value } }
                : current,
            ),
          ),
          Effect.forkChild,
        );
        return yield* scan((value) => Queue.offerUnsafe(progress, value));
      }).pipe(
        Effect.interruptible,
        Effect.onExit((exit) => finish(mount, startedAt, exit)),
        Effect.ignoreCause,
        Effect.forkIn(scope, { uninterruptible: true }),
      );
      yield* SubscriptionRef.set(ref, {
        active: { mount, startedAt, fiber, allDisks },
        reports,
        failure: null,
      });
      return startedAt;
    },
    Effect.uninterruptible,
    lock.withPermits(1),
  );

  const cancelAnalysis = Effect.fn("HostStorage.cancelAnalysis")(function* (
    mount: string,
    startedAt: number,
  ) {
    const { active } = yield* SubscriptionRef.get(yield* state);
    if ((active?.allDisks || active?.mount === mount) && active.startedAt === startedAt)
      yield* Fiber.interrupt(active.fiber);
  });

  const clearAnalysis = Effect.fn("HostStorage.clearAnalysis")(
    function* (mount: string, completedAt: number) {
      const ref = yield* state;
      const current = yield* SubscriptionRef.get(ref);
      if (current.active)
        return yield* new HostStorageError({
          message: "Cancel storage analysis before clearing results.",
        });
      const reports = current.reports.filter(
        (item) => item.folder.mount !== mount || item.completedAt !== completedAt,
      );
      if (reports.length === current.reports.length) return;
      yield* persist(reports);
      yield* prune(reports);
      yield* SubscriptionRef.set(ref, {
        ...current,
        reports,
        failure: current.failure?.mount === mount ? null : current.failure,
      });
    },
    Effect.uninterruptible,
    lock.withPermits(1),
  );

  const savedFolder = Effect.fn("HostStorage.savedFolder")(function* (mount: string) {
    const { reports } = yield* SubscriptionRef.get(yield* state);
    return reports.find((report) => report.folder.mount === mount)?.folder;
  });
  return { watchAnalysis, start, cancelAnalysis, clearAnalysis, savedFolder, indexDir };
});
