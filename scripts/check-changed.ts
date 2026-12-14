// @effect-diagnostics nodeBuiltinImport:off - hashes inputs with node:crypto, sizes the budget with node:os, holds its slots with node:sqlite, and resolves test imports with node:path.
// Runs CI's fast checks for this branch's changes: format and lint of the
// changed files, knip, generated GraphQL operations, typecheck of the affected
// packages and their dependents, the test files beside the changed files,
// those that import them directly or through test-support code and those
// beside the production files that import them, and the cross-file checks
// those miss (agent context budget, React Compiler coverage of the changed
// client files).
// A dependency change also gets the unused-patch install check below. CI still
// runs the full test suites and the jobs listed in the summary; the fork's CI
// does not, so these tests are the last ones a change meets before main.
//
//   vp run check:changed                  compare against the closest merge base with any remote main
//   vp run check:changed <ref>            compare against the merge base with <ref>
//   vp run check:changed --concurrency 1  run the steps one at a time
//   vp run check:changed --suites apps/web --suites apps/server
//                                         run those packages' full suites on the same budget
//
// Uncommitted and untracked files count. Affected packages come from
// .github/scripts/ci-changes.cjs, the same mapping CI uses to gate its jobs.
// The steps run side by side within a budget derived from the machine's cores
// and available memory, which every run in this repository's worktrees shares,
// and each prints its output when it finishes. A step's timeout counts from
// when it gets its slot; a step running past it is killed with its process
// group, or its process tree on Windows, and reported as TIMEOUT. Test groups
// run against a private copy of the shared cache. When the step ends (pass,
// fail, timeout, or interrupt), it publishes passes if its inputs still match.
// A killed coordinator leaves the shared cache with its existing results.
// A matching whole-run pass reuses its summary after validating those groups.
// Each pass records the tree it checked, and the pre-push hook refuses a push
// to main without one.
import * as NodeCrypto from "node:crypto";
import { shardFiles } from "./lib/windows-landing.ts";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import { readMachineCheckPolicy } from "@t3tools/shared/machineCheckPolicy";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  hostCapabilitiesEnv,
  probeHostCapabilities,
} from "@t3tools/shared/testing/hostCapabilityProbe";
import { endingWindowsTrees } from "@t3tools/shared/windowsProcessTree";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  alternateObjectDirectory,
  recordPass,
  sweepStaleTempDirs,
  workingTree,
} from "../.github/scripts/check-changed-receipt.cjs";
import { GIT_CALL_TIMEOUT_MS, REAL_HISTORY_ENV } from "../.github/scripts/git-history.cjs";
import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";
import { checkNodeRuntime } from "../.github/scripts/check-node-runtime.cjs";
import { FAILURE_MARKER, parseTestFailures } from "../.github/scripts/check-test-failures.cjs";
import { awakeNow } from "../.github/scripts/awake-clock.cjs";
import { vitePlusCommand } from "./check-changed-command.ts";
import {
  isRepositoryCommandManifest,
  isRepositoryCommandSource,
} from "./lib/repository-command-source.ts";
import {
  ARGUMENT_CHARACTERS,
  cachedTestTasks,
  CHANGED_TEST_GROUP_SIZE,
  changedTestRequestEnv,
  changedTestRuntime,
  countServerTestGroups,
  gitEnvironment,
  gitPaths,
  hostUncachedTests,
  installFingerprint,
  isFileAt,
  isReferenceRepoPath,
  MAX_SERVER_CHAINS,
  nameKey,
  serverTestChainCount,
  unlessAbsent,
} from "./lib/cached-tests.ts";
import {
  isErasedTypeEditCandidate,
  isProvablyErasedTypeEdit,
  parseModifiedRegularFiles,
} from "./lib/erased-type-edit.ts";
import {
  PACKAGE_IMPORT,
  RELATIVE_REFERENCE,
  importResolver,
  type ImportedPackage,
} from "./lib/import-targets.ts";
import {
  ensureSqliteHeader,
  isSqliteBusy,
  isSqliteNotADb,
  stageTestCache,
  testCachePartition,
} from "./lib/staged-test-cache.ts";

const GiB = 1024 ** 3;
// A test step's limit grows by this much per selected file: with one slot, a step runs its files one at a time.
const TEST_FILE_SECONDS = 120;
// Without an explicit timeout or a caller's budget, a test step stops growing here, so a run selecting thousands
// of files ends.
const TEST_STEP_MAX_SECONDS = 3600;

// A landing budgets its test steps (CHECK_CHANGED_TEST_STEP_MAX) before and under its turn, and they get all of it:
// on a loaded machine a few heavy files outlast any per-file allowance, and a timeout fails the landing with no
// failing test.
export const testStepTimeoutSeconds = (
  files: number,
  timeoutSeconds: number,
  explicit: boolean,
  budgetSeconds: Option.Option<number> = Option.none(),
) =>
  explicit
    ? timeoutSeconds
    : Option.getOrElse(budgetSeconds, () =>
        Math.min(Math.max(timeoutSeconds, TEST_FILE_SECONDS * files), TEST_STEP_MAX_SECONDS),
      );

export const argumentBatches = (
  items: ReadonlyArray<string>,
  limit = ARGUMENT_CHARACTERS,
): Array<Array<string>> => {
  const batches: Array<Array<string>> = [];
  let length = 0;
  for (const item of items) {
    const last = batches.at(-1);
    if (last && length + item.length + 1 <= limit) {
      last.push(item);
      length += item.length + 1;
    } else {
      batches.push([item]);
      length = item.length + 1;
    }
  }
  return batches;
};

const batched = <S>(
  items: ReadonlyArray<string>,
  step: (batch: Array<string>, part: string) => S,
) => {
  const batches = argumentBatches(items);
  return batches.map((batch, index) =>
    step(batch, batches.length > 1 ? ` ${index + 1}/${batches.length}` : ""),
  );
};

// A typecheck or test step can take several cores and gigabytes of memory, so
// allow one step per two cores and per 6 GiB of available memory.
export const defaultConcurrency = (cores: number, availableBytes: number) =>
  Math.max(1, Math.min(Math.floor(cores / 2), Math.floor(availableBytes / (6 * GiB))));

// Another run frees its slots without telling this one, so a run that found none looks again this often.
const SLOT_POLL_INTERVAL = "1 second";
const CHECK_METRICS_FILE_ENV = "CHECK_CHANGED_METRICS_FILE";
const CHECK_FAIL_FAST_ENV = "CHECK_CHANGED_FAIL_FAST";
const CHECK_METRICS_SCHEMA = 1;

// Unsets run-scoped control vars (in any case variant) in spawned child environments so per-run
// paths or landing flags never leak into nested `vp run --cache` keys, tests, or child checks.
const clearMetricsEnv = (
  source: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string | undefined> => {
  const env: Record<string, string | undefined> = {
    [CHECK_METRICS_FILE_ENV]: undefined,
    [CHECK_FAIL_FAST_ENV]: undefined,
  };
  for (const key of Object.keys(source)) {
    if (
      [CHECK_METRICS_FILE_ENV, CHECK_FAIL_FAST_ENV, "T3_WINDOWS_CHECK_PART"].includes(
        key.toUpperCase(),
      )
    )
      env[key] = undefined;
  }
  return env;
};

// Monotonic tie-breaker when multiple sharedBudget instances enqueue at the same millisecond
// inside one process (for example, concurrent runs under TestClock).
let nextWaiterSequence = 0;

const WAITER_MARKER_PREFIX = "waiter-";
const WAITER_MARKER_PATTERN = /^waiter-(\d+)-(\d+)-(\d+)\.sqlite$/;

interface WaiterMarkerKey {
  readonly name: string;
  readonly timestamp: number;
  readonly pid: number;
  readonly sequence: number;
}

const parseWaiterMarker = (name: string): WaiterMarkerKey | undefined => {
  const match = WAITER_MARKER_PATTERN.exec(name);
  if (!match) return undefined;
  return {
    name,
    timestamp: Number(match[1]),
    pid: Number(match[2]),
    sequence: Number(match[3]),
  };
};

const compareWaiterMarker = (left: WaiterMarkerKey, right: WaiterMarkerKey) =>
  left.timestamp - right.timestamp ||
  left.pid - right.pid ||
  left.sequence - right.sequence ||
  (left.name < right.name ? -1 : left.name > right.name ? 1 : 0);

// Every run sharing `directory` draws from this budget. A slot is an open exclusive
// transaction on its file, which the OS releases when the process exits, killed or not.
// Open the files only through SQLite: closing any other handle drops this process's lock.
const sharedBudget = (
  directory: string,
  size: number,
  landing: boolean,
  platform: NodeJS.Platform,
) => {
  const files = Array.from({ length: size }, (_, index) =>
    NodePath.join(directory, `slot-${index}.sqlite`),
  );
  let holding = 0;
  let announced = false;
  let totalSlotWaitMs = 0;
  let waitStartedAt: number | undefined;
  // Completed when this run frees slots, so its next step starts without waiting for a poll.
  let freed = Deferred.makeUnsafe<void>();

  const startWait = Clock.currentTimeMillis.pipe(
    Effect.map((now) => {
      if (holding === 0 && waitStartedAt === undefined) {
        waitStartedAt = now;
      }
    }),
  );

  const flushWait = Clock.currentTimeMillis.pipe(
    Effect.map((now) => {
      if (waitStartedAt === undefined) return;
      const elapsed = now - waitStartedAt;
      waitStartedAt = undefined;
      if (elapsed > 0) totalSlotWaitMs += elapsed;
    }),
  );

  const release = Effect.fn("checkChanged.releaseSlots")(function* (
    held: ReadonlyArray<NodeSqlite.DatabaseSync>,
  ) {
    // Closing rolls back the open transaction, which releases the slot.
    for (const db of held) db.close();
    holding -= held.length;
    const waiting = freed;
    freed = Deferred.makeUnsafe<void>();
    yield* Deferred.succeed(waiting, undefined);
  });

  // A landing run (the one holding main's landing turn, .github/scripts/landing-turn.cjs) holds a marker file's
  // transaction from before its first slot until `close`; other runs start no step meanwhile, so its
  // load-sensitive tests get the machine. The OS drops the marker with its process, so a crashed landing blocks nobody.
  const markerPrefix = "landing-wait-";
  const markerFile = NodePath.join(directory, `${markerPrefix}${process.pid}.sqlite`);
  const isSqliteCantOpen = (cause: unknown) =>
    cause instanceof Error && "errcode" in cause && cause.errcode === 14;
  let marker: NodeSqlite.DatabaseSync | undefined;
  // Each waiting non-landing run holds a FIFO waiter marker so an active run releasing a slot
  // between steps, or a later-arriving run, cannot jump ahead of older waiting runs.
  let waiter:
    | { readonly key: WaiterMarkerKey; readonly file: string; readonly db: NodeSqlite.DatabaseSync }
    | undefined;
  let waiterTicket: { readonly key: WaiterMarkerKey; readonly file: string } | undefined;
  // False when Windows keeps the file: another run has it open.
  const removeMarker = (file: string) => {
    try {
      NodeFS.rmSync(file, { force: true });
      return true;
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (platform === "win32" && (code === "EBUSY" || code === "EPERM")) return false;
      throw cause;
    }
  };
  const NOTADB_WARN_THRESHOLD = 3;
  const notADbPolls = new Map<string, number>();
  const warnedNotADb = new Set<string>();
  /** True when another live process holds an exclusive transaction on `file`; removes stale markers. */
  const probeMarkerLive = (file: string) => {
    let db: NodeSqlite.DatabaseSync;
    try {
      db = new NodeSqlite.DatabaseSync(file);
    } catch (cause) {
      if (isSqliteCantOpen(cause)) return false;
      if (isSqliteNotADb(cause)) return true;
      throw cause;
    }
    try {
      db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
    } catch (cause) {
      db.close();
      if (isSqliteBusy(cause) || isSqliteNotADb(cause)) return true;
      throw cause;
    }
    // Nobody held it: a stale marker left behind by an exited process. Remove it while still locked,
    // so a process reopening the name meanwhile fails its lock and retries; Windows cannot remove an open file.
    if (platform !== "win32") removeMarker(file);
    db.close();
    // Kept on Windows only when another process opened it again since the close.
    return platform === "win32" && !removeMarker(file);
  };
  /** False while a landing run has yet to hold its marker; true for every other run. */
  const markLanding = () => {
    if (!landing || marker) return true;
    let db: NodeSqlite.DatabaseSync;
    try {
      db = new NodeSqlite.DatabaseSync(markerFile);
    } catch (cause) {
      if (isSqliteCantOpen(cause) || isSqliteNotADb(cause)) return false;
      throw cause;
    }
    try {
      db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
    } catch (cause) {
      db.close();
      // Another run's stale-marker check holds it for a moment, or its empty header is still syncing.
      if (isSqliteBusy(cause) || isSqliteNotADb(cause)) return false;
      throw cause;
    }
    // That check may have removed the file before this lock; a lock on a removed file holds nobody back.
    if (!NodeFS.existsSync(markerFile)) {
      db.close();
      return false;
    }
    marker = db;
    return true;
  };
  const unmarkLanding = () => {
    if (!marker) return;
    marker.close();
    marker = undefined;
    // On Windows, unlinking a marker while another run probes it fails with EPERM or EBUSY;
    // its transaction is already closed, so a later probe removes it once the handle closes.
    removeMarker(markerFile);
  };
  /** Acquires a FIFO waiter marker for a non-landing run that is waiting with zero held slots. */
  const markWaiter = (now: number) => {
    if (landing || waiter) return true;
    if (waiterTicket === undefined) {
      const sequence = ++nextWaiterSequence;
      const timestamp = Math.max(0, Math.floor(now));
      const name = `${WAITER_MARKER_PREFIX}${String(timestamp).padStart(16, "0")}-${String(process.pid).padStart(10, "0")}-${String(sequence).padStart(6, "0")}.sqlite`;
      waiterTicket = {
        key: { name, timestamp, pid: process.pid, sequence },
        file: NodePath.join(directory, name),
      };
    }
    let db: NodeSqlite.DatabaseSync;
    try {
      db = new NodeSqlite.DatabaseSync(waiterTicket.file);
    } catch (cause) {
      if (isSqliteCantOpen(cause) || isSqliteNotADb(cause)) return false;
      throw cause;
    }
    try {
      db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
      ensureSqliteHeader(db, waiterTicket.file);
    } catch (cause) {
      db.close();
      if (isSqliteBusy(cause) || isSqliteNotADb(cause)) return false;
      throw cause;
    }
    // A concurrent stale-marker probe may have removed the file during ensureSqliteHeader's COMMIT window.
    if (!NodeFS.existsSync(waiterTicket.file)) {
      db.close();
      return false;
    }
    waiter = { ...waiterTicket, db };
    return true;
  };
  const unmarkWaiter = () => {
    const current = waiter;
    waiter = undefined;
    waiterTicket = undefined;
    if (!current) return;
    current.db.close();
    removeMarker(current.file);
  };
  const landingWaits = () =>
    NodeFS.readdirSync(directory)
      // A held marker's -journal file is not a database.
      .filter((name) => name.startsWith(markerPrefix) && name.endsWith(".sqlite"))
      .some((name) => probeMarkerLive(NodePath.join(directory, name)));
  const olderWaiterExists = () => {
    const self = waiter?.key;
    const candidates = NodeFS.readdirSync(directory)
      .flatMap((name) => {
        const parsed = parseWaiterMarker(name);
        if (parsed === undefined) return [];
        if (self !== undefined && compareWaiterMarker(parsed, self) >= 0) return [];
        return [parsed];
      })
      .toSorted(compareWaiterMarker);
    return candidates.some((entry) => probeMarkerLive(NodePath.join(directory, entry.name)));
  };

  const lockFree = (max: number) =>
    Effect.try({
      try: () => {
        const held: Array<NodeSqlite.DatabaseSync> = [];
        const warnNotADb: Array<string> = [];
        if (!landing && (landingWaits() || olderWaiterExists())) return { held, warnNotADb };
        try {
          for (const file of files) {
            if (held.length === max) break;
            let db: NodeSqlite.DatabaseSync | undefined;
            try {
              db = new NodeSqlite.DatabaseSync(file);
              db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
              ensureSqliteHeader(db, file);
              notADbPolls.delete(file);
              held.push(db);
            } catch (cause) {
              db?.close();
              if (isSqliteBusy(cause)) {
                notADbPolls.delete(file);
                continue;
              }
              if (isSqliteNotADb(cause)) {
                // On macOS under load, a live holder's 0-byte slot file + hot journal can surface
                // as SQLITE_NOTADB (26). Never unlink a potentially held lock; treat it as busy.
                const count = (notADbPolls.get(file) ?? 0) + 1;
                notADbPolls.set(file, count);
                if (count >= NOTADB_WARN_THRESHOLD && !warnedNotADb.has(file)) {
                  warnedNotADb.add(file);
                  warnNotADb.push(NodePath.basename(file));
                }
                continue;
              }
              throw cause;
            }
          }
        } catch (cause) {
          for (const db of held) db.close();
          throw cause;
        }
        holding += held.length;
        return { held, warnNotADb };
      },
      catch: (cause) =>
        `check:changed: cannot take a budget slot in ${directory}: ${String(cause)}`,
    });

  /** Waits for a free slot, then holds as many free ones as it can, up to `max`, until the scope closes. */
  const take = Effect.fnUntraced(function* (max: number) {
    return yield* Effect.gen(function* () {
      for (;;) {
        // A landing starts no step unmarked.
        if (!(yield* Effect.try({ try: markLanding, catch: String }))) {
          if (holding === 0) yield* startWait;
          yield* Effect.sleep(SLOT_POLL_INTERVAL);
          continue;
        }
        const signal = freed;
        const { held, warnNotADb } = yield* Effect.uninterruptible(
          lockFree(max).pipe(
            Effect.tap(({ held }) =>
              held.length > 0
                ? Effect.addFinalizer(() => release(held)).pipe(
                    Effect.andThen(Effect.sync(unmarkWaiter)),
                  )
                : Effect.void,
            ),
          ),
        );
        for (const slotName of warnNotADb) {
          yield* Console.warn(
            `check:changed: budget slot ${slotName} in ${directory} returned SQLITE_NOTADB across ${NOTADB_WARN_THRESHOLD} polls; treating as busy while waiting. If this persists with no other check:changed runs active, remove ${NodePath.join(directory, slotName)}.`,
          );
        }
        if (held.length > 0) {
          yield* flushWait;
          return held.length;
        }
        if (holding === 0) {
          const now = yield* Clock.currentTimeMillis;
          yield* Effect.try({ try: () => markWaiter(now), catch: String });
          yield* startWait;
          if (!announced) {
            announced = true;
            yield* Console.log(
              "check:changed: other check:changed runs on this machine hold every slot; waiting for one.",
            );
          }
        }
        yield* Effect.timeoutOrElse(Deferred.await(signal), {
          duration: SLOT_POLL_INTERVAL,
          orElse: () => Effect.void,
        });
      }
    }).pipe(Effect.ensuring(flushWait.pipe(Effect.andThen(Effect.sync(unmarkWaiter)))));
  });
  const close = () => {
    try {
      unmarkLanding();
    } finally {
      unmarkWaiter();
    }
  };
  return { take, close, flushWait, slotWaitMs: () => totalSlotWaitMs };
};

export type Outcome = "pass" | "FAIL" | "TIMEOUT" | "STOPPED";

// Not traced: it only waits. On macOS and Windows a timer counts the time asleep, so one long timer would end on
// the first wake past it. Each tick counts as a second however late it fires: a sleep costs one.
const awakeSeconds = Effect.fnUntraced(function* (seconds: number) {
  for (let second = 0; second < seconds; second++) yield* Effect.sleep("1 second");
});

/** `None` once `effect` has run for `seconds` of the machine's time awake, and is interrupted. */
const awakeTimeoutOption = <A, E, R>(effect: Effect.Effect<A, E, R>, seconds: number) =>
  Effect.raceFirst(Effect.asSome(effect), Effect.as(awakeSeconds(seconds), Option.none<A>()));

export const noticingSleep = Effect.fn("checkChanged.noticingSleep")(function* <
  A extends {
    readonly ok: boolean;
  },
  E,
  R,
>(effect: Effect.Effect<A, E, R>, readAwakeMs: () => number) {
  const awake = Effect.try({ try: readAwakeMs, catch: String }).pipe(Effect.option);
  const startAwake = yield* awake;
  // On macOS and Windows the monotonic clock counts sleep where the awake clock does not, and no time sync steps it as
  // it does the wall clock. On Linux both stop in a suspend, as the tests' timers do, so a suspend times out no test.
  const startMonotonic = yield* Clock.monotonicTimeNanos;
  const result = yield* effect;
  if (result.ok || Option.isNone(startAwake)) return { ...result, slept: false };
  const endAwake = yield* awake;
  const elapsedMs = Number((yield* Clock.monotonicTimeNanos) - startMonotonic) / 1e6;
  // Allow for the cost and resolution of sampling two independent clocks.
  const slept = Option.isSome(endAwake) && elapsedMs - (endAwake.value - startAwake.value) > 1000;
  return { ...result, slept };
});

export const SLOW_TEST_MARKER = "__T3_SLOW_TEST__=";

export interface SlowPassingTest {
  readonly file: string;
  readonly name: string;
  readonly durationMs: number;
  readonly timeoutMs: number;
}

const ANSI_CSI_PATTERN = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, "g");

const SlowPassingTestSchema = Schema.Struct({
  file: Schema.String,
  name: Schema.String,
  durationMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  timeoutMs: Schema.Finite.check(Schema.isGreaterThan(0)),
});
const decodeSlowPassingTest = Schema.decodeUnknownOption(
  Schema.fromJsonString(SlowPassingTestSchema),
);
const decodeOutputMarker = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

function extractOutputMarkers<A>(
  output: string,
  marker: string,
  decode: (payload: string) => Option.Option<A>,
) {
  const entries: Array<A> = [];
  if (!output.includes(marker)) return { entries, cleanedOutput: output };
  const keptLines = output.split(/\r?\n/).filter((line) => {
    const stripped = line.replace(ANSI_CSI_PATTERN, "");
    const index = stripped.indexOf(marker);
    if (index < 0) return true;
    const parsed = decode(stripped.slice(index + marker.length).trim());
    if (Option.isNone(parsed)) return true;
    entries.push(parsed.value);
    return false;
  });
  return { entries, cleanedOutput: keptLines.join("\n") };
}

export const extractSlowPassingTests = (
  output: string,
): { readonly tests: ReadonlyArray<SlowPassingTest>; readonly cleanedOutput: string } => {
  const { entries, cleanedOutput } = extractOutputMarkers(
    output,
    SLOW_TEST_MARKER,
    decodeSlowPassingTest,
  );
  const byKey = new Map(entries.map((test) => [`${test.file}\0${test.name}`, test]));
  const tests = [...byKey.values()].toSorted(
    (left, right) =>
      right.durationMs / right.timeoutMs - left.durationMs / left.timeoutMs ||
      right.durationMs - left.durationMs ||
      left.file.localeCompare(right.file) ||
      left.name.localeCompare(right.name),
  );
  return { tests, cleanedOutput };
};

const formatSlowTestDuration = (ms: number) =>
  ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;

export const formatSlowPassingTestsSummary = (
  tests: ReadonlyArray<SlowPassingTest>,
): ReadonlyArray<string> => {
  if (tests.length === 0) return [];
  return [
    "  slow passing tests (>25% of timeout; test at a lower layer or make the case cheaper):",
    ...tests.map((test) => {
      const percent = Math.round((test.durationMs / test.timeoutMs) * 100);
      return `    ${test.file} :: ${test.name} (${formatSlowTestDuration(test.durationMs)} / ${formatSlowTestDuration(test.timeoutMs)}, ${percent}%)`;
    }),
  ];
};

export interface Step<R> {
  readonly name: string;
  // Gets the number of budget slots the step holds, which is how many workers it may run.
  // Reports each piece of output through `collect` as it arrives, so a step killed at its timeout still has it.
  readonly run: (
    slots: number,
    collect: (chunk: string) => void,
  ) => Effect.Effect<
    {
      readonly ok: boolean;
      readonly output: string;
      readonly note?: ReadonlyArray<string>;
      readonly slowTests?: ReadonlyArray<SlowPassingTest>;
    },
    never,
    R
  >;
  // The most workers the step can run in parallel. It starts once one slot is
  // free and takes as many free ones as it can use, so other runs never wait on it.
  readonly workers?: number;
  // Vitest runs started together race to rebuild node_modules/.vitest-cache (ENOTEMPTY).
  readonly serial?: boolean;
  // Slow test or suite step: stopped immediately when any fast static check ends FAIL or TIMEOUT.
  readonly slowTest?: boolean;
  // Replaces the run's timeout for a step whose work grows with its input.
  readonly timeoutSeconds?: number;
}

// node --test runs each file in its own process, so a batch holds a slot for each file it runs at once.
// Marking it serial keeps it ahead of the Vitest step without starving Vitest of slots or starting it
// before a fast node:test failure stops the rest.
export const nodeTestSteps = <R>(
  files: ReadonlyArray<string>,
  timeoutSeconds: (files: number) => number,
  run: (batch: ReadonlyArray<string>) => Step<R>["run"],
): Array<Step<R>> =>
  batched(files, (batch, part) => ({
    name: `node --test (${batch.length} files)${part}`,
    workers: batch.length,
    serial: true,
    slowTest: true,
    timeoutSeconds: timeoutSeconds(batch.length),
    run: run(batch),
  }));

// Interrupting a step closes its process scopes, killing its process group (or tree on Windows).
// Under the landing turn the first FAIL or TIMEOUT stops every remaining step; outside it, a
// failing static check (or a failing slowTest step under failFast) stops pending or in-flight
// slowTest steps while static checks still finish.
export const runSteps = Effect.fn("checkChanged.runSteps")(function* <R>(
  steps: ReadonlyArray<Step<R>>,
  options: {
    readonly concurrency: number;
    readonly maxWorkers?: number;
    readonly timeoutSeconds: number;
    // An existing directory holding the machine's budget slots; every run given the same one shares them.
    readonly slotDirectory: string;
    // Set for the run that holds main's landing turn: other runs start no step until it ends,
    // and its first failing step stops the rest.
    readonly landing?: boolean;
    // Stops remaining slowTest steps on the first slowTest FAIL or TIMEOUT without claiming
    // landing-turn slot priority or interrupting static checks.
    readonly failFast?: boolean;
    // Called once when the run ends with cumulative milliseconds waited while holding zero slots.
    readonly onSlotWaitMs?: (ms: number) => void;
  },
) {
  const stopped = yield* Deferred.make<void>();
  const slowStopped = yield* Deferred.make<void>();
  let slowStopCause: { readonly name: string; readonly outcome: "FAIL" | "TIMEOUT" } | undefined;
  const failFast = (options.landing ?? false) || (options.failFast ?? false);
  const budget = sharedBudget(
    options.slotDirectory,
    options.concurrency,
    options.landing ?? false,
    yield* HostProcess.Platform,
  );
  // Steps claim budget one at a time, in order, so a step later in the list
  // never starts ahead of one still waiting for a slot.
  const admission = yield* Semaphore.make(1);
  const maxWorkers = Math.min(options.concurrency, options.maxWorkers ?? Infinity);
  const workerLimit =
    options.maxWorkers === undefined ? undefined : yield* Semaphore.make(maxWorkers);
  const serial = yield* Semaphore.make(1);
  const slowTestCount = steps.filter((candidate) => candidate.slowTest).length;
  const stopSignalFor = (step: Step<R>) =>
    options.landing ? stopped : step.slowTest ? slowStopped : undefined;
  return yield* Effect.forEach(
    steps,
    (step) => {
      const stopSignal = stopSignalFor(step);
      const untilStopped = <A, E, R2>(effect: Effect.Effect<A, E, R2>) =>
        stopSignal !== undefined
          ? Effect.raceFirst(
              Effect.asSome(effect),
              Effect.as(Deferred.await(stopSignal), Option.none<A>()),
            )
          : Effect.asSome(effect);
      const isStopped =
        stopSignal !== undefined ? Deferred.isDone(stopSignal) : Effect.succeed(false);
      const stoppedResult = () => ({
        name: step.name,
        outcome: "STOPPED" as const,
        time: "",
        note:
          !options.landing && slowStopCause !== undefined
            ? [`stopped after ${slowStopCause.name} ended ${slowStopCause.outcome}`]
            : [],
        slowTests: [] as ReadonlyArray<SlowPassingTest>,
      });
      const timed = Effect.fnUntraced(function* (slots: number) {
        const timeoutSeconds = step.timeoutSeconds ?? options.timeoutSeconds;
        const started = yield* Clock.currentTimeMillis;
        let collected = "";
        const ran = yield* untilStopped(
          awakeTimeoutOption(
            step.run(slots, (chunk) => {
              collected += chunk;
            }),
            timeoutSeconds,
          ),
        );
        if (Option.isNone(ran)) return stoppedResult();
        const result = ran.value;
        const seconds = ((yield* Clock.currentTimeMillis) - started) / 1000;
        const outcome: Outcome = Option.match(result, {
          onNone: () => "TIMEOUT",
          onSome: ({ ok }) => (ok ? "pass" : "FAIL"),
        });
        const time =
          outcome === "TIMEOUT" ? `killed after ${timeoutSeconds}s` : `${seconds.toFixed(1)}s`;
        yield* Console.log(`\n> vp ${step.name}  ${outcome}  ${time}`);
        const { output, note, slowTests } = Option.match(result, {
          onSome: (stepResult) => ({
            output: stepResult.output.trimEnd(),
            note: stepResult.note ?? [],
            slowTests: stepResult.slowTests ?? [],
          }),
          onNone: () => {
            const extracted = extractSlowPassingTests(collected);
            return {
              output: extracted.cleanedOutput.trimEnd(),
              note: [],
              slowTests: extracted.tests,
            };
          },
        });
        const { entries, cleanedOutput } = extractOutputMarkers(
          output,
          FAILURE_MARKER,
          decodeOutputMarker,
        );
        if (cleanedOutput.trimEnd()) yield* Console.log(cleanedOutput.trimEnd());
        const failedTests = outcome === "pass" ? [] : parseTestFailures(entries);
        return { name: step.name, outcome, time, note, slowTests, failedTests };
      });
      const limited = Effect.scoped(
        Effect.gen(function* () {
          const requested = Math.min(step.workers ?? 1, maxWorkers);
          const slots = yield* untilStopped(
            admission.withPermit(
              Effect.gen(function* () {
                if (workerLimit !== undefined) {
                  yield* Effect.acquireRelease(
                    workerLimit.take(requested),
                    () => workerLimit.release(requested),
                    { interruptible: true },
                  );
                }
                return yield* budget.take(requested);
              }),
            ),
          );
          // A step whose slots came as the run stopped does not start.
          if (Option.isNone(slots) || (yield* isStopped)) return stoppedResult();
          const result = yield* timed(slots.value);
          // Stops affected steps before this step frees its slots, so none of them starts on one.
          if (result.outcome === "FAIL" || result.outcome === "TIMEOUT") {
            if (options.landing) {
              if (yield* Deferred.succeed(stopped, undefined)) {
                yield* Console.log(
                  `\ncheck:changed: ${step.name} ended ${result.outcome} under the landing turn; stopping the other steps.`,
                );
              }
            } else if ((!step.slowTest || failFast) && slowStopCause === undefined) {
              slowStopCause = { name: step.name, outcome: result.outcome };
              yield* Deferred.succeed(slowStopped, undefined);
              if (step.slowTest ? slowTestCount > 1 : slowTestCount > 0) {
                yield* Console.log(
                  step.slowTest
                    ? `\ncheck:changed: ${step.name} ended ${result.outcome} in fail-fast mode; stopping remaining slow test steps while static checks finish.`
                    : `\ncheck:changed: ${step.name} ended ${result.outcome}; stopping slow test steps while the remaining static checks finish.`,
                );
              }
            }
          }
          return result;
        }),
      );
      if (!step.serial) return limited;
      return Effect.scoped(
        Effect.gen(function* () {
          const permit = yield* untilStopped(
            Effect.acquireRelease(serial.take(1), () => serial.release(1), {
              interruptible: true,
            }),
          );
          if (Option.isNone(permit) || (yield* isStopped)) return stoppedResult();
          return yield* limited;
        }),
      );
    },
    { concurrency: "unbounded" },
  ).pipe(
    Effect.ensuring(
      budget.flushWait.pipe(
        Effect.andThen(
          Effect.sync(() => {
            try {
              budget.close();
            } finally {
              options.onSlotWaitMs?.(budget.slotWaitMs());
            }
          }),
        ),
      ),
    ),
  );
});

const CacheEntry = Schema.fromJsonString(
  Schema.Struct({ key: Schema.String, summary: Schema.Array(Schema.String) }),
);
const decodeCacheEntry = Schema.decodeEffect(CacheEntry);
const encodeCacheEntry = Schema.encodeEffect(CacheEntry);
const FailedStep = Schema.Struct({
  name: Schema.String,
  outcome: Schema.Literals(["FAIL", "TIMEOUT"]),
  failedTests: Schema.optional(
    Schema.Array(Schema.Struct({ file: Schema.String, name: Schema.String })),
  ),
});
type FailedStep = typeof FailedStep.Type;
const CheckMode = Schema.Literals(["fail-fast", "full"]);
type CheckMode = typeof CheckMode.Type;
const encodeCheckMetrics = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      schema: Schema.Number,
      slotWaitMs: Schema.Number,
      failedSteps: Schema.Array(FailedStep),
      checkMode: CheckMode,
    }),
  ),
);
// The landing turn backs off a commit whose steps failed, so it learns which ones did.
const failedStepsOf = (
  results: ReadonlyArray<{
    readonly name: string;
    readonly outcome: Outcome;
    readonly failedTests?: FailedStep["failedTests"];
  }>,
): Array<FailedStep> =>
  results.flatMap(({ name, outcome, failedTests }) =>
    outcome === "FAIL" || outcome === "TIMEOUT"
      ? [{ name, outcome, ...(failedTests?.length ? { failedTests } : {}) }]
      : [],
  );
const TestRequest = Schema.Struct({
  files: Schema.Array(Schema.String),
  groupSize: Schema.Number,
  uncached: Schema.Array(Schema.String),
  completed: Schema.optional(Schema.Array(Schema.String)),
  serverChains: Schema.optional(Schema.Number),
  priority: Schema.optional(Schema.Array(Schema.String)),
});
const encodeTestRequest = Schema.encodeEffect(Schema.fromJsonString(TestRequest));
const decodeTestSummary = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      tasks: Schema.Array(
        Schema.Struct({
          task_name: Schema.String,
          result: Schema.Struct({
            Spawned: Schema.optional(
              Schema.Struct({
                outcome: Schema.Struct({
                  Failed: Schema.optional(Schema.Struct({ exit_code: Schema.Number })),
                }),
              }),
            ),
          }),
        }),
      ),
    }),
  ),
);
const decodeRootPackageJson = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ scripts: Schema.Struct({ "knip:check": Schema.String }) })),
);

const collectBytes = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
  Stream.runCollect(stream).pipe(Effect.map((chunks) => Buffer.concat(chunks)));

// The landing's limit for one git call (git-history.cjs): past it the call fails the run.
export const GIT_TIMEOUT = `${GIT_CALL_TIMEOUT_MS / 60_000} minutes` as const;

// Reports git's exit code; a call past GIT_TIMEOUT fails. Without forceKillAfter the spawner sends
// only SIGTERM and then waits for the exit, so a git that ignores it would hold the run forever.
// quotePath=false keeps non-ASCII paths as real paths instead of quoted escapes.
const gitRun = Effect.fn("checkChanged.gitRun")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  env: Record<string, string> = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const run = Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("git", ["-c", "core.quotePath=false", ...args], {
          cwd,
          env: { ...clearMetricsEnv(), ...REAL_HISTORY_ENV, ...env },
          extendEnv: true,
          forceKillAfter: "5 seconds",
        }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collectBytes(handle.stdout), collectBytes(handle.stderr), handle.exitCode],
        { concurrency: "unbounded" },
      );
      return { stdout, stderr, exitCode };
    }),
  );
  const result = yield* awakeTimeoutOption(run, GIT_CALL_TIMEOUT_MS / 1000);
  if (Option.isNone(result)) {
    return yield* Effect.fail(
      `check:changed: git ${args.join(" ")} did not finish within ${GIT_TIMEOUT}`,
    );
  }
  return result.value;
});

// Fails on an exit `allowed` does not name, with git's message: an empty file list from a broken
// index would otherwise pass as "no changes".
const gitAllowing = Effect.fn("checkChanged.gitAllowing")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  allowed: ReadonlyArray<number>,
  env: Record<string, string> = {},
) {
  const { stdout, stderr, exitCode } = yield* gitRun(cwd, args, env);
  if (!allowed.includes(exitCode)) {
    return yield* Effect.fail(
      `check:changed: git ${args.join(" ")} exited with ${exitCode}: ${stderr.toString().trim()}`,
    );
  }
  return { stdout, exitCode };
});

export const git = Effect.fn("checkChanged.git")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  env: Record<string, string> = {},
) {
  return (yield* gitAllowing(cwd, args, [0], env)).stdout;
});
export const gitLines = (cwd: string, args: ReadonlyArray<string>) =>
  git(cwd, args).pipe(Effect.map((stdout) => stdout.toString().split("\n").filter(Boolean)));

const gitCommit = (root: string, ref: string) =>
  git(root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).pipe(
    Effect.map((stdout) => stdout.toString().trim()),
  );

export const comparisonBase = Effect.fn("checkChanged.comparisonBase")(function* (
  root: string,
  explicitRef: Option.Option<string>,
) {
  const head = yield* gitCommit(root, "HEAD");
  const candidates = Option.isSome(explicitRef)
    ? [{ ref: explicitRef.value, rev: yield* gitCommit(root, explicitRef.value) }]
    : (yield* gitLines(root, ["remote"])).map((name) => ({
        ref: name + "/main",
        rev: "refs/remotes/" + name + "/main",
      }));
  let closest: { ref: string; base: string; ahead: number } | undefined;
  for (const { ref, rev } of candidates) {
    // A ref that does not exist (rev-parse exits 1) or shares no history with HEAD (merge-base exits
    // 1) rules the candidate out. Any other failure fails the run with git's message: merge-base
    // exits 128 for a missing ref too, but also for a ref to a commit this clone lacks, which
    // `git fetch` repairs and skipping would hide.
    const named = yield* gitAllowing(
      root,
      ["rev-parse", "--verify", "--quiet", "--end-of-options", rev],
      [0, 1],
    );
    if (named.exitCode !== 0) continue;
    const found = yield* gitAllowing(root, ["merge-base", head, rev], [0, 1]);
    if (found.exitCode !== 0) continue;
    const base = found.stdout.toString().trim();
    const ahead = Number(
      (yield* git(root, ["rev-list", "--count", base + ".." + head])).toString(),
    );
    if (!closest || ahead < closest.ahead) closest = { ref, base, ahead };
  }
  if (!closest) {
    const tried = candidates.map(({ ref }) => ref).join(", ") || "a remote main";
    return yield* Effect.fail(
      "check:changed: no merge base with " + tried + ". Run git fetch or pass a ref.",
    );
  }
  return closest;
});

// CI's lint and knip also read Astro components' frontmatter.
const CODE = /\.(?:[cm]?[jt]sx?|astro)$/;

// Nothing of the kind read is at the path: it was removed since Git listed it, a path it runs
// through is a file, it is a folder where a file was read, or it is a link that leads back to
// itself, which Git cannot read either.
const ABSENT = new Set(["ENOENT", "ENOTDIR", "EISDIR", "ELOOP"]);
const unlessAbsentAsync = <A>(read: Promise<A>) =>
  read.catch((error: NodeJS.ErrnoException) => {
    if (error.code !== undefined && ABSENT.has(error.code)) return undefined;
    throw error;
  });

// HEAD, commondir and a .git file each hold one line, which this much of the file covers.
const GIT_FILE_BYTES = 64 * 1024;
// Windows defines no O_NONBLOCK, and its folders hold no FIFO.
const OPEN_WITHOUT_WAITING = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NONBLOCK ?? 0);

// The start of the regular file at `path`, or undefined when there is none. A FIFO or a device
// there would hold a read until something writes to it, which may be never, so the open does not
// wait and only a regular file is read.
const readGitFile = async (path: string) => {
  const file = await unlessAbsentAsync(NodeFSP.open(path, OPEN_WITHOUT_WAITING));
  if (file === undefined) return undefined;
  try {
    if (!(await file.stat()).isFile()) return undefined;
    const { buffer, bytesRead } = await file.read({
      buffer: Buffer.alloc(GIT_FILE_BYTES),
      position: 0,
    });
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await file.close();
  }
};

// The HEAD of a git directory: a ref, or the commit a detached HEAD holds.
const GIT_HEAD = /^(?:ref:\s*refs\/|[0-9a-fA-F]{40})/;

// Git takes a HEAD that links to a path under refs/ without following it, as an older Git wrote
// one, so it holds even for a branch with no commit yet; it takes a link anywhere else for no HEAD.
const isGitHead = async (path: string) => {
  const info = await unlessAbsentAsync(NodeFSP.lstat(path));
  if (info?.isSymbolicLink()) {
    return (await unlessAbsentAsync(NodeFSP.readlink(path)))?.startsWith("refs/") === true;
  }
  const head = await readGitFile(path);
  return head !== undefined && GIT_HEAD.test(head);
};

// What Git reads as a git directory: a HEAD it can read, and objects and refs folders in the
// directory or, for a linked worktree's, in the one its commondir file names.
const isGitDirectory = async (directory: string) => {
  if (!(await isGitHead(NodePath.join(directory, "HEAD")))) return false;
  const common = await readGitFile(NodePath.join(directory, "commondir"));
  const shared =
    common === undefined ? directory : NodePath.resolve(directory, common.replace(/[\r\n]+$/, ""));
  const folders = await Promise.all(
    ["objects", "refs"].map((name) => unlessAbsentAsync(NodeFSP.stat(NodePath.join(shared, name)))),
  );
  return folders.every((info) => info?.isDirectory() === true);
};

// Git stops at a nested repository and lists its folder: one whose .git is a git directory, or a
// file `gitdir: <path>` naming one, as a submodule's or a linked worktree's is. Any other .git, such
// as a marker file a tool leaves, is no repository, and Git lists what is beside it.
const isNestedRepository = async (folder: string) => {
  const dotGit = NodePath.join(folder, ".git");
  const info = await unlessAbsentAsync(NodeFSP.stat(dotGit));
  if (info?.isDirectory()) return isGitDirectory(dotGit);
  if (!info?.isFile()) return false;
  const text = await readGitFile(dotGit);
  if (!text?.startsWith("gitdir: ")) return false;
  return isGitDirectory(
    NodePath.resolve(folder, text.slice("gitdir: ".length).replace(/[\r\n]+$/, "")),
  );
};

const GENERATED_INPUT = /(?:^|\/)\.generated\//;
const ENV_INPUT = /(?:^|\/)\.env[^/]*$/;
// Astro regenerates .astro/ (including .astro/*.d.ts) whenever `astro check` runs; apps/marketing/vite.config.ts
// already excludes !.astro/** from its own task cache inputs.
const ASTRO_OUTPUT = /(?:^|\/)\.astro(?:\/|$)/;
// Of the ignored inputs, tests read env files and the generated sources that are not declarations.
export const isTestInput = (file: string) =>
  !file.endsWith(".d.ts") && (GENERATED_INPUT.test(file) || ENV_INPUT.test(file));

// The ignored files checks read: generated sources, declarations and env files (excluding Astro's
// derived .astro/ folder).
export const ignoredInputs = Effect.fn("checkChanged.ignoredInputs")(function* (root: string) {
  // Pathspec exclusions filter output, but do not prune Git for Windows' junction traversal.
  // A tracked path replaced by a directory is listed only with --killed.
  const listings = yield* Effect.all(
    [
      git(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]),
      git(root, ["ls-files", "--killed", "--directory", "-z"]),
    ],
    { concurrency: 2 },
  );
  // With core.ignorecase set, Git passes over .git in any case. Whether a folder holds a nested
  // repository is the file system's answer for .git, which one that folds case gives for .GIT as
  // well, so a name in any case is checked. Exit 1: the setting is not set.
  const ignoreCase = yield* gitAllowing(
    root,
    ["config", "--type=bool", "--get", "core.ignorecase"],
    [0, 1],
  ).pipe(Effect.map(({ stdout }) => stdout.toString().trim() === "true"));
  const isDotGit = (name: string) => (ignoreCase ? name.toLowerCase() : name) === ".git";
  // Node looks for dependencies in the folder lowercase node_modules opens, through a link too: on a
  // file system that folds case one named in any case, on one that keeps it any folder such a link
  // leads to, whatever core.ignorecase says. The walk enters folders only, never a link.
  const isNodeModules = async (parent: string, name: string) => {
    if (name === "node_modules") return true;
    if (name.toLowerCase() !== "node_modules") return false;
    const [named, lowercase] = await Promise.all([
      unlessAbsentAsync(NodeFSP.lstat(NodePath.join(root, parent, name), { bigint: true })),
      unlessAbsentAsync(
        NodeFSP.stat(NodePath.join(root, parent, "node_modules"), { bigint: true }),
      ),
    ]);
    return named !== undefined && named.ino === lowercase?.ino && named.dev === lowercase.dev;
  };
  const inNodeModules = async (file: string) => {
    const parts = file.split("/");
    for (const [index, part] of parts.entries()) {
      if (await isNodeModules(parts.slice(0, index).join("/"), part)) return true;
    }
    return false;
  };
  return yield* Effect.tryPromise({
    try: async () => {
      const files = new Set<string>();
      const matches = (file: string) =>
        !ASTRO_OUTPUT.test(file) &&
        (GENERATED_INPUT.test(file) || ENV_INPUT.test(file) || file.endsWith(".d.ts"));
      // Git can list a folder together with folders inside it; each is read once. A path removed since
      // Git listed it is no input, as for `add` in checkChanged.
      const seen = new Set<string>();
      const walk = async (file: string): Promise<void> => {
        if (seen.has(file) || ASTRO_OUTPUT.test(file) || (await inNodeModules(file))) return;
        seen.add(file);
        const absolute = NodePath.join(root, file);
        const info = await unlessAbsentAsync(NodeFSP.lstat(absolute));
        if (info === undefined) return;
        if (info.isDirectory() && !info.isSymbolicLink()) {
          const entries =
            (await unlessAbsentAsync(NodeFSP.readdir(absolute, { withFileTypes: true }))) ?? [];
          const hasDotGit = entries.some((entry) => entry.name.toLowerCase() === ".git");
          if (hasDotGit && (await isNestedRepository(absolute))) {
            if (matches(`${file}/`)) files.add(`${file}/`);
            return;
          }
          for (const entry of entries) {
            // Git never lists a .git entry, whatever it holds.
            if (isDotGit(entry.name) || entry.name === ".astro") continue;
            const child = `${file}/${entry.name}`;
            if (entry.isDirectory() && !entry.isSymbolicLink()) await walk(child);
            else if (matches(child)) files.add(child);
          }
        } else if (matches(file)) files.add(file);
      };
      // Git for Windows lists what is in the folder a junction leads to, where Git elsewhere lists the
      // link alone, which the walk never enters; so a path under a link is no input either.
      const underLink = async (file: string) => {
        const parts = file.split("/");
        for (let end = 1; end < parts.length; end++) {
          const info = await unlessAbsentAsync(
            NodeFSP.lstat(NodePath.join(root, ...parts.slice(0, end))),
          );
          if (info?.isSymbolicLink()) return true;
        }
        return false;
      };
      for (const entry of listings.flatMap((output) => gitPaths(output)).filter(Boolean)) {
        const file = entry.replace(/\/$/, "");
        if (!(await underLink(file))) await walk(file);
      }
      return [...files].sort();
    },
    catch: (cause) => `check:changed cannot enumerate inputs under ${root}: ${String(cause)}`,
  });
});
const PHONE_CLIENT_WIRE_PATH =
  /^(packages\/(contracts|client-runtime)\/(src|fixtures)\/|apps\/server\/src\/(ws|orchestration-v2\/Orchestrator)\.ts$)/;
// Directories `scripts/i18n-catalog.ts` reads messages from.
const TRANSLATED_SOURCE = /^(apps\/(web|mobile|desktop)|packages\/(client-runtime|shared))\/src\//;
// The render scenarios mount most of the web client, so any of its source or the harness can move a budget.
const RENDER_BUDGET_SECONDS = 600;
const RENDER_BUDGET_INPUT =
  /^(apps\/web\/(src|test)\/|packages\/(client-runtime|contracts|shared)\/src\/|apps\/web\/(vite\.config\.ts|package\.json)$|pnpm-lock\.yaml$|scripts\/render-metrics\.ts$)/;
const TEST = /\.test(?:-d)?\.[cm]?[jt]sx?$/;
const TYPE_TEST = /\.test-d\.[cm]?tsx?$/;
export const movesRenderBudget = (file: string) =>
  RENDER_BUDGET_INPUT.test(file) && !TEST.test(file);
const TYPE_ASSERTION = /\b(?:expectTypeOf|assertType)\b/;

// Git can spell a file, its directory and the tests beside it in different cases or Unicode forms.
const testsByDirectory = (files: Iterable<string>) =>
  Map.groupBy(
    [...files].filter((file) => TEST.test(file)),
    (file) => nameKey(NodePath.posix.dirname(file)),
  );
const testsBeside = (testsIn: ReadonlyMap<string, ReadonlyArray<string>>, file: string) => {
  const prefix = nameKey(`${NodePath.posix.basename(file).replace(CODE, "")}.`);
  return (testsIn.get(nameKey(NodePath.posix.dirname(file))) ?? []).filter((test) =>
    nameKey(NodePath.posix.basename(test)).startsWith(prefix),
  );
};

/** The changed tests and the tests beside each changed code file, among the checked files. */
export const adjacentTests = (files: Iterable<string>, code: ReadonlyArray<string>) => {
  const own = code.filter((file) => !isReferenceRepoPath(file));
  if (own.length === 0) return new Set<string>();
  const testsIn = testsByDirectory([...files].filter((file) => !isReferenceRepoPath(file)));
  const tests = new Set(own.filter((file) => TEST.test(file)));
  for (const file of own) for (const test of testsBeside(testsIn, file)) tests.add(test);
  return tests;
};

// CI runs the .github/scripts tests with `node --test`; vitest passes a failing node:test file.
const NODE_TEST = /^\.github[/\\]scripts[/\\]/;
const BROWSER_TEST = /^apps[/\\]([^/\\]+)[/\\].*\.browser\.test\.tsx?$/;
const CHROMIUM_INSTALLERS = [
  ["web", "apps/web/node_modules/playwright/cli.js"],
  ["server", "apps/server/node_modules/playwright-core/cli.js"],
] as const;
export const splitTests = (tests: Iterable<string>) => {
  const all = [...tests];
  return {
    vitestTests: all.filter((file) => !NODE_TEST.test(file)),
    nodeTests: all.filter((file) => NODE_TEST.test(file)),
  };
};
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Harnesses, fakes and fixtures: code that exists to drive tests.
const SUPPORT_DIR =
  /^(?:testkit|testing|test|tests|__tests__|fixtures|testUtils|testFixtures|[\w.-]+-testing)$/;
const SUPPORT_FILE = /(?:^|\.)(?:testkit|testing|fixture)\.[cm]?[jt]sx?$/;
export const isTestSupport = (file: string) => {
  const parts = file.split("/");
  return (
    CODE.test(file) &&
    !TEST.test(file) &&
    (SUPPORT_FILE.test(parts.at(-1) ?? "") ||
      parts.slice(0, -1).some((part) => SUPPORT_DIR.test(part)))
  );
};
// Tests that enumerate inputs at runtime can declare relative path patterns.
const TEST_INPUT = /^\s*\/\/\s*@test-input\s+(\.{1,2}\/\S+)\s*$/gm;
// Preceding token for module specifiers (`from`, `import`, `import(`, `require(`, `vi.mock(`);
// omits `require.resolve(` so path-reading helpers stay classified as source readers.
const MODULE_SPECIFIER_PREFIX =
  /(?:\b(?:from|import)|(?:^|[^\w$])(?:import|require|vi\.(?:mock|unmock|doMock|importActual|importMock))\s*\()\s*$/;
const RE_EXPORT =
  /export\s+(?:type\s+)?(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s+from\s+["'][^"']+["'];?/g;
const COMMENT = /\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;
/**
 * Tests reaching changed files directly, via test-support, or beside importing production files.
 * Barrel-only re-exports select nothing; provably erased type-only edits skip runtime fan-out
 * while retaining source-reading tests, `@test-input` guards, and type-assertion tests.
 */
export const testsReaching = (input: {
  readonly changed: ReadonlyArray<string>;
  readonly files: ReadonlySet<string>;
  readonly packages: ReadonlyArray<ImportedPackage>;
  readonly read: (file: string) => string;
  readonly erased?: ReadonlySet<string>;
}) => {
  const erased = input.erased ?? new Set<string>();
  const erasedChanged = input.changed.filter((file) => erased.has(file));
  const { resolvePath, resolvePackage } = importResolver(input);

  const tests = new Set<string>();
  const argumentGuard = "scripts/command-arguments.test.ts";
  if (
    input.files.has(argumentGuard) &&
    input.changed.some(
      (file) => isRepositoryCommandSource(file) || isRepositoryCommandManifest(file),
    )
  ) {
    tests.add(argumentGuard);
  }
  const importers = new Map<string, Array<string>>();
  const sourceReaders = new Map<string, Array<string>>();
  const typeTests = new Set<string>();
  const sources = [...input.files].filter((file) => CODE.test(file) && !isReferenceRepoPath(file));
  const testsIn = testsByDirectory(sources);
  const trackErased = erasedChanged.length > 0;
  for (const file of sources) {
    const text = input.read(file);
    const targets = new Set<string>();
    const readerTargets = trackErased ? new Set<string>() : undefined;
    if (TEST.test(file)) {
      if (trackErased && (TYPE_TEST.test(file) || TYPE_ASSERTION.test(text))) typeTests.add(file);
      for (const [, pattern] of text.matchAll(TEST_INPUT)) {
        const glob = NodePath.posix.join(NodePath.posix.dirname(file), pattern!);
        if (input.changed.some((changed) => NodePath.posix.matchesGlob(changed, glob))) {
          tests.add(file);
        }
      }
    }
    if (readerTargets !== undefined && (TEST.test(file) || isTestSupport(file))) {
      // Preserve tests and helpers referencing an erased file by quoted repo-relative path.
      for (const changed of erasedChanged) {
        if (
          text.includes(`"${changed}"`) ||
          text.includes(`'${changed}'`) ||
          text.includes(`\`${changed}\``)
        ) {
          readerTargets.add(changed);
        }
      }
    }
    for (const match of text.matchAll(RELATIVE_REFERENCE)) {
      const specifier = match[1]!;
      const resolved = resolvePath(NodePath.posix.join(NodePath.posix.dirname(file), specifier));
      let isModuleSpecifier = true;
      if (readerTargets !== undefined) {
        const index = match.index ?? 0;
        const prefix = text.slice(Math.max(0, index - 80), index);
        isModuleSpecifier = MODULE_SPECIFIER_PREFIX.test(prefix);
      }
      for (const target of resolved) {
        targets.add(target);
        if (readerTargets !== undefined && !isModuleSpecifier) readerTargets.add(target);
      }
    }
    for (const [, specifier] of text.matchAll(PACKAGE_IMPORT)) {
      for (const target of resolvePackage(specifier!)) targets.add(target);
    }
    for (const target of targets) {
      if (target === file) continue;
      const known = importers.get(target);
      if (known === undefined) importers.set(target, [file]);
      else known.push(file);
    }
    if (readerTargets !== undefined) {
      for (const target of readerTargets) {
        if (target === file) continue;
        const known = sourceReaders.get(target);
        if (known === undefined) sourceReaders.set(target, [file]);
        else known.push(file);
      }
    }
  }

  const isBarrel = (file: string) =>
    CODE.test(file) &&
    input.read(file).replace(COMMENT, "").replace(RE_EXPORT, "").trim().length === 0;
  const queue = input.changed.filter(
    (file) => !erased.has(file) && (!input.files.has(file) || !isBarrel(file)),
  );
  const seen = new Set(queue);

  // Erased type-only edits skip runtime importer fan-out, but still reach source-reading
  // tests/helpers and type-assertion tests (*.test-d.* or expectTypeOf/assertType).
  for (const file of erasedChanged) {
    for (const reader of sourceReaders.get(file) ?? []) {
      if (seen.has(reader)) continue;
      seen.add(reader);
      if (TEST.test(reader)) tests.add(reader);
      else if (isTestSupport(reader)) queue.push(reader);
      else for (const test of testsBeside(testsIn, reader)) tests.add(test);
    }
    const typeQueue = [file];
    const typeSeen = new Set(typeQueue);
    for (let index = 0; index < typeQueue.length; index += 1) {
      for (const importer of importers.get(typeQueue[index]!) ?? []) {
        if (typeSeen.has(importer)) continue;
        typeSeen.add(importer);
        if (typeTests.has(importer)) tests.add(importer);
        else if (isTestSupport(importer)) typeQueue.push(importer);
        else {
          for (const test of testsBeside(testsIn, importer)) {
            if (typeTests.has(test)) tests.add(test);
          }
        }
      }
    }
  }

  for (let index = 0; index < queue.length; index += 1) {
    for (const importer of importers.get(queue[index]!) ?? []) {
      if (seen.has(importer)) continue;
      seen.add(importer);
      if (TEST.test(importer)) tests.add(importer);
      else if (isTestSupport(importer)) queue.push(importer);
      else for (const test of testsBeside(testsIn, importer)) tests.add(test);
    }
  }
  return [...tests].sort();
};

/**
 * Tests that belong directly to the change and should run first in their server chain:
 * edited tests, tests beside an edited code file, and tests that name an edited file by
 * non-module relative path (or non-code relative import) or `@test-input`.
 */
export const directTests = (input: {
  readonly changed: ReadonlyArray<string>;
  readonly files: ReadonlySet<string>;
  readonly packages: ReadonlyArray<ImportedPackage>;
  readonly read: (file: string) => string;
}): Array<string> => {
  const changedSet = new Set(input.changed.filter((file) => !isReferenceRepoPath(file)));
  if (changedSet.size === 0) return [];
  const changedCode = [...changedSet].filter((file) => CODE.test(file));
  const tests = adjacentTests(input.files, changedCode);
  const { resolvePath } = importResolver(input);
  const testFiles = [...input.files].filter(
    (file) => CODE.test(file) && TEST.test(file) && !isReferenceRepoPath(file),
  );
  for (const file of testFiles) {
    if (tests.has(file)) continue;
    const text = input.read(file);
    let matched = false;
    for (const [, pattern] of text.matchAll(TEST_INPUT)) {
      const glob = NodePath.posix.join(NodePath.posix.dirname(file), pattern!);
      if (input.changed.some((changed) => NodePath.posix.matchesGlob(changed, glob))) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      for (const match of text.matchAll(RELATIVE_REFERENCE)) {
        const specifier = match[1]!;
        const index = match.index ?? 0;
        const prefix = text.slice(Math.max(0, index - 80), index);
        const isModuleSpecifier = MODULE_SPECIFIER_PREFIX.test(prefix);
        const joined = NodePath.posix.join(NodePath.posix.dirname(file), specifier);
        const normalized = NodePath.posix.normalize(joined);
        const resolved = resolvePath(joined);
        if (
          resolved.some(
            (target) => changedSet.has(target) && (!isModuleSpecifier || !CODE.test(target)),
          ) ||
          (changedSet.has(normalized) && (!isModuleSpecifier || !CODE.test(normalized)))
        ) {
          matched = true;
          break;
        }
      }
    }
    if (matched) tests.add(file);
  }
  return [...tests].filter((file) => input.files.has(file)).sort();
};

const packageName = (specifier: string) =>
  specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");
const nameOfKey = (key: string) => key.slice(0, key.indexOf("@", 1));

/** What pnpm-lock.yaml says: each resolved `name@version`, and which package names each name depends on. */
const parseLock = (text: string) => {
  const versions = new Set<string>();
  const dependsOn = new Map<string, Set<string>>();
  let section = "";
  let name = "";
  let inDependencies = false;
  for (const line of text.split("\n")) {
    const top = /^(\w+):/.exec(line);
    if (top) section = top[1]!;
    if (section !== "snapshots") continue;
    const entry = /^ {2}'?([^'(\s][^'(]*?)(?:\(.*?)?'?:$/.exec(line);
    if (entry) {
      versions.add(entry[1]!);
      name = nameOfKey(entry[1]!);
      inDependencies = false;
      continue;
    }
    if (/^ {4}\w+:/.test(line)) inDependencies = /^ {4}(?:optionalD|d)ependencies:/.test(line);
    else if (inDependencies) {
      const dependency = /^ {6}'?([^':]+)'?:/.exec(line)?.[1];
      if (dependency === undefined) continue;
      const known = dependsOn.get(dependency);
      if (known === undefined) dependsOn.set(dependency, new Set([name]));
      else known.add(name);
    }
  }
  return { versions, dependents: dependsOn };
};

/** `patchedDependencies` of pnpm-workspace.yaml: patch file -> the package name it patches. */
const patchedPackages = (text: string) => {
  const patches = new Map<string, string>();
  let inSection = false;
  for (const line of text.split("\n")) {
    if (/^\S/.test(line)) inSection = line.startsWith("patchedDependencies:");
    const entry = inSection ? /^ {2}"?([^":]+?)"?:\s*"?(\S+?)"?\s*$/.exec(line) : null;
    if (entry) patches.set(entry[2]!, nameOfKey(entry[1]!));
  }
  return patches;
};

/**
 * Workspace files that import a changed dependency, or a package that depends on one: a patch, a
 * `patchedDependencies` entry or a version in pnpm-lock.yaml changes what they run, though no code
 * file changed. The caller selects their tests as it does for a changed source file.
 */
export const dependencyChangeFiles = (input: {
  readonly changed: ReadonlyArray<string>;
  readonly before: (file: string) => string;
  readonly after: (file: string) => string;
  readonly files: ReadonlySet<string>;
  readonly read: (file: string) => string;
}) => {
  const changed = new Set(input.changed);
  const lockChanged = changed.has("pnpm-lock.yaml");
  const patchChanged = input.changed.some((file) => file.startsWith("patches/"));
  if (!lockChanged && !patchChanged && !changed.has("pnpm-workspace.yaml")) return [];

  const names = new Set<string>();
  const oldPatches = patchedPackages(input.before("pnpm-workspace.yaml"));
  const newPatches = patchedPackages(input.after("pnpm-workspace.yaml"));
  for (const patches of [oldPatches, newPatches]) {
    for (const [file, name] of patches) {
      if (changed.has(file) || oldPatches.get(file) !== newPatches.get(file)) names.add(name);
    }
  }
  const lock = parseLock(input.after("pnpm-lock.yaml"));
  if (lockChanged) {
    const old = parseLock(input.before("pnpm-lock.yaml")).versions;
    for (const key of [...old, ...lock.versions]) {
      if (old.has(key) !== lock.versions.has(key)) names.add(nameOfKey(key));
    }
  }
  const queue = [...names];
  for (let index = 0; index < queue.length; index += 1) {
    for (const dependent of lock.dependents.get(queue[index]!) ?? []) {
      if (!names.has(dependent)) {
        names.add(dependent);
        queue.push(dependent);
      }
    }
  }

  return [...input.files]
    .filter(
      (file) =>
        CODE.test(file) &&
        !isReferenceRepoPath(file) &&
        [...input.read(file).matchAll(PACKAGE_IMPORT)].some(([, specifier]) =>
          names.has(packageName(specifier!)),
        ),
    )
    .sort();
};

// A flag wins over its environment variable; either must be a positive integer.
const override = Effect.fn("checkChanged.override")(function* (
  flagName: string,
  flag: Option.Option<number>,
  envName: string,
) {
  const [name, value] = Option.isSome(flag)
    ? [`--${flagName}`, flag]
    : [envName, yield* Config.option(Config.Int(envName))];
  if (Option.isSome(value) && value.value < 1) {
    return yield* Effect.fail(`check:changed: ${name} must be a positive integer.`);
  }
  return value;
});

// Tests that read a doc; a changed doc has no test beside it to select them.
export const docReaderTests = (files: ReadonlyArray<string>) =>
  files.includes("docs/user/t3-connect-troubleshooting.md")
    ? ["apps/server/src/cloud/ConnectReachability.test.ts"]
    : [];

export const uncachedTests = [
  "apps/server/integration/transferBudgetV2.integration.test.ts",
  // No input covers the programs these run: one a variable names (CC, ComSpec,
  // T3CODE_TEST_HEADLESS_SHELL, T3_TEST_NU_PATH), or the shell tools of the
  // machine or its WSL distribution, without which they skip cases.
  "apps/desktop/scripts/browser-secret-native.test.mjs",
  "apps/desktop/src/wsl/DesktopWslEnvironment.test.ts",
  "apps/server/src/cli/uninstall.test.ts",
  "apps/server/src/htmlRender/HtmlRender.test.ts",
  "packages/shared/src/shell.test.ts",
  "scripts/install.test.ts",
  // On macOS the file tracker runs every bash and sh as Vite+'s bundled Oils osh,
  // which refuses bash's own flags such as --noprofile.
  "apps/server/src/project/ProjectSetupScriptRunner.test.ts",
  "packages/ssh/src/tunnel.test.ts",
  "scripts/release-desktop-workflow.test.ts",
  // These skip cases without a cgroup this process may join or delegate.
  "apps/server/src/orchestration-v2/Adapters/AcpAdapterV2.test.ts",
  "apps/server/src/provider/acp/AcpSessionRuntime.processTree.test.ts",
  // Lists files through git, whose reads no input covers.
  "scripts/testkit-names.test.ts",
  // These fixtures start their own Vite+ task cache and file tracker.
  "scripts/check-changed.test.ts",
  "scripts/lib/cached-tests.test.ts",
];

const REGULAR_GIT_FILE_MODES = new Set(["100644", "100755"]);

/** Parses `git ls-tree -r -z` records into all listed paths and regular-file paths. */
export const parseTreeEntries = (entries: ReadonlyArray<string>) => {
  const files = new Set<string>();
  const regularFiles = new Set<string>();
  for (const entry of entries) {
    const tab = entry.indexOf("\t");
    if (tab === -1) continue;
    const space = entry.indexOf(" ");
    const mode = space === -1 || space > tab ? "" : entry.slice(0, space);
    const file = entry.slice(tab + 1);
    if (!file) continue;
    files.add(file);
    if (REGULAR_GIT_FILE_MODES.has(mode)) regularFiles.add(file);
  }
  return { files, regularFiles };
};

/** Entries from an uncached test list that are not regular files listed by Git and on disk. */
export const invalidUncachedTests = (
  entries: ReadonlyArray<string>,
  regularFiles: ReadonlySet<string>,
  isRegularFileOnDisk: (file: string) => boolean,
) => entries.filter((file) => !regularFiles.has(file) || !isRegularFileOnDisk(file));

// Output is piped, so keep the colors a terminal would get, and only those: on Windows the color
// libraries color piped output too, and a test group that runs uncached logs those codes raw. Node
// ignores NO_COLOR, warning in every tool, while a FORCE_COLOR the check inherited is set.
export const spawnVp = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  platform: NodeJS.Platform,
  args: ReadonlyArray<string>,
  cwd: string,
  extraEnv: Record<string, string>,
  collect: (chunk: string) => void,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const [command, commandArgs] = vitePlusCommand(args, platform);
      // A step's tools start workers and servers, which end with the step, also after it exited, as
      // its process group does on POSIX.
      const handle = yield* endingWindowsTrees(spawner, platform, "always").spawn(
        ChildProcess.make(command, commandArgs, {
          cwd,
          env: {
            ...(process.stdout.isTTY
              ? { FORCE_COLOR: "1" }
              : { NO_COLOR: "1", FORCE_COLOR: undefined }),
            ...extraEnv,
            ...clearMetricsEnv(),
          },
          extendEnv: true,
          forceKillAfter: "5 seconds",
        }),
      );
      let output = "";
      const [, exitCode] = yield* Effect.all(
        [
          Stream.runForEach(Stream.decodeText(handle.all), (chunk) =>
            Effect.sync(() => {
              output += chunk;
              collect(chunk);
            }),
          ),
          handle.exitCode,
        ],
        { concurrency: 2 },
      );
      return { ok: exitCode === 0, output };
    }),
  ).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: error.message })));

const TEMP_ENV_KEYS = new Set(["TMPDIR", "TEMP", "TMP"]);
const IGNORED_TEMP_CLEANUP_CODES = new Set(["EBUSY", "ENOTEMPTY"]);

// Overwrites existing case variants (such as Windows' Temp/Tmp) alongside TMPDIR/TEMP/TMP.
export const tempDirEnv = (
  directory: string,
  source: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> => {
  const env: Record<string, string> = { TMPDIR: directory, TEMP: directory, TMP: directory };
  for (const key of Object.keys(source)) {
    if (TEMP_ENV_KEYS.has(key.toUpperCase())) env[key] = directory;
  }
  return env;
};

const removeTempDirectory = (directory: string, platform: NodeJS.Platform): Effect.Effect<void> =>
  Effect.tryPromise({
    try: () =>
      NodeFSP.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
    catch: (cause) => ({
      code:
        typeof cause === "object" && cause !== null && "code" in cause ? String(cause.code) : "",
      message: String(cause),
    }),
  }).pipe(
    Effect.catch(({ code, message }) =>
      IGNORED_TEMP_CLEANUP_CODES.has(code) || (code === "EPERM" && platform === "win32")
        ? Effect.void
        : Console.warn(`check:changed: could not remove temp directory ${directory}: ${message}`),
    ),
  );

const SHM_TEMP_BASE = "/dev/shm";
const POSIX_SHORT_TEMP_BASE = "/tmp";
const MIN_SHM_AVAILABLE_BYTES = 2 * GiB;
// Keep `${base}/t3-cct-XXXXXX/g-YYYYYY` (23 bytes beyond `base`) well below Unix socket `sun_path`
// limits (103 bytes on macOS, 107 on Linux) by falling back to `/tmp` when `os.tmpdir()` is long.
const MAX_POSIX_TEMP_BASE_BYTES = 32;

const isWritableDirectory = (directory: string): boolean => {
  try {
    if (!NodeFS.statSync(directory).isDirectory()) return false;
    NodeFS.accessSync(
      directory,
      NodeFS.constants.R_OK | NodeFS.constants.W_OK | NodeFS.constants.X_OK,
    );
    return true;
  } catch {
    return false;
  }
};

/**
 * Check Linux `/proc/self/mountinfo` to determine whether the deepest mount covering `targetPath`
 * allows execution (neither its VFS mount options nor its superblock options contain `noexec`).
 * Returns `false` when no mount matches.
 */
export const isMountExecutable = (mountinfo: string, targetPath: string): boolean => {
  const normalizedTarget = targetPath.length > 1 ? targetPath.replace(/\/+$/, "") : targetPath;
  if (!normalizedTarget.startsWith("/")) return false;
  let matchedLength = -1;
  let matchedExecutable = false;
  for (const line of mountinfo.split(/\r?\n/)) {
    if (!line) continue;
    const fields = line.split(" ");
    if (fields.length < 10) continue;
    const separatorIndex = fields.indexOf("-", 6);
    if (separatorIndex < 6 || separatorIndex + 3 >= fields.length) continue;
    const unescaped = fields[4]!.replace(/\\([0-7]{3})/g, (_, octal: string) =>
      String.fromCharCode(Number.parseInt(octal, 8)),
    );
    const mountPoint = unescaped.length > 1 ? unescaped.replace(/\/+$/, "") : unescaped;
    if (!mountPoint.startsWith("/")) continue;
    const covers =
      mountPoint === "/"
        ? true
        : normalizedTarget === mountPoint || normalizedTarget.startsWith(`${mountPoint}/`);
    if (!covers || mountPoint.length < matchedLength) continue;
    const vfsOptions = fields[5]!.split(",");
    const superOptions = fields[separatorIndex + 3]!.split(",");
    matchedLength = mountPoint.length;
    matchedExecutable = !vfsOptions.includes("noexec") && !superOptions.includes("noexec");
  }
  return matchedLength >= 0 && matchedExecutable;
};

interface TestTempBaseProbes {
  readonly shmStatFs?: () => { readonly bavail: number; readonly bsize: number };
  readonly isShmDir?: () => boolean;
  readonly shmRealpath?: () => string;
  readonly readMountInfo?: () => string;
  readonly isShortTmpWritable?: () => boolean;
  readonly shortTmpRealpath?: () => string;
}

const defaultShmStatFs = (): { readonly bavail: number; readonly bsize: number } =>
  NodeFS.statfsSync(SHM_TEMP_BASE);

/**
 * Pick `/dev/shm` on Linux when writable, executable, and >= 2 GiB free; otherwise `/tmp` on POSIX
 * when `fallback` would crowd Unix socket `sun_path` limits; otherwise `fallback` (`os.tmpdir()`).
 */
export const selectTestTempBase = (
  platform: NodeJS.Platform,
  probes: TestTempBaseProbes = {},
  fallback: string = NodeOS.tmpdir(),
): string => {
  let cachedMountInfo: string | null | undefined;
  const readMountInfoOnce = (): string | null => {
    if (cachedMountInfo !== undefined) return cachedMountInfo;
    try {
      cachedMountInfo = probes.readMountInfo
        ? probes.readMountInfo()
        : NodeFS.readFileSync("/proc/self/mountinfo", "utf8");
    } catch {
      cachedMountInfo = null;
    }
    return cachedMountInfo;
  };
  if (platform === "linux") {
    try {
      const shmDirOk = probes.isShmDir ? probes.isShmDir() : isWritableDirectory(SHM_TEMP_BASE);
      if (shmDirOk) {
        const realShmPath = probes.shmRealpath
          ? probes.shmRealpath()
          : NodeFS.realpathSync(SHM_TEMP_BASE);
        const mountinfo = readMountInfoOnce();
        if (mountinfo !== null && isMountExecutable(mountinfo, realShmPath)) {
          const { bavail, bsize } = (probes.shmStatFs ?? defaultShmStatFs)();
          if (
            Number.isFinite(bavail) &&
            Number.isFinite(bsize) &&
            bavail >= 0 &&
            bsize > 0 &&
            bavail * bsize >= MIN_SHM_AVAILABLE_BYTES
          ) {
            return SHM_TEMP_BASE;
          }
        }
      }
    } catch {
      // Fall back when /dev/shm or /proc/self/mountinfo is absent, unwritable, or unreadable.
    }
  }
  if (platform !== "win32" && Buffer.byteLength(fallback) > MAX_POSIX_TEMP_BASE_BYTES) {
    try {
      const shortTmpOk = probes.isShortTmpWritable
        ? probes.isShortTmpWritable()
        : isWritableDirectory(POSIX_SHORT_TEMP_BASE);
      if (shortTmpOk) {
        if (platform !== "linux") return POSIX_SHORT_TEMP_BASE;
        const realTmpPath = probes.shortTmpRealpath
          ? probes.shortTmpRealpath()
          : NodeFS.realpathSync(POSIX_SHORT_TEMP_BASE);
        const mountinfo = readMountInfoOnce();
        if (mountinfo !== null && isMountExecutable(mountinfo, realTmpPath)) {
          return POSIX_SHORT_TEMP_BASE;
        }
      }
    } catch {
      // Fall back to `fallback` when /tmp is absent, unwritable, or mounted noexec.
    }
  }
  return fallback;
};

// Removes the temp directory when the scope closes, swallowing Windows handle teardown noise.
export const makeScopedTempDir = (
  fs: FileSystem.FileSystem,
  prefix: string,
  platform: NodeJS.Platform,
  directory?: string,
) =>
  Effect.acquireRelease(
    fs.makeTempDirectory({ prefix, ...(directory !== undefined ? { directory } : {}) }),
    (created) => removeTempDirectory(created, platform),
  );

export const spawnVpIsolated = (
  fs: FileSystem.FileSystem,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  platform: NodeJS.Platform,
  args: ReadonlyArray<string>,
  cwd: string,
  extraEnv: Record<string, string>,
  collect: (chunk: string) => void,
  prefix = "t3-ccs-",
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const stepTmp = yield* makeScopedTempDir(fs, prefix, platform);
      return yield* spawnVp(
        spawner,
        platform,
        args,
        cwd,
        { ...extraEnv, ...tempDirEnv(stepTmp) },
        collect,
      );
    }),
  ).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: error.message })));

// Every worktree of this repository shares its git directory: its test cache lives there.
const budgetDirectory = Effect.fn("checkChanged.budgetDirectory")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitDirectory = (yield* git(root, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]))
    .toString()
    .trim();
  const slotDirectory = path.join(gitDirectory, "t3-check-changed");
  yield* fs.makeDirectory(slotDirectory, { recursive: true });
  return slotDirectory;
});

// Worker slots and landing markers are one budget per machine and user, whatever clone or repository
// runs: two checkouts each holding a full budget would run twice the safe worker count.
export const hostBudgetPath = (
  env: Readonly<Record<string, string | undefined>>,
  tmpdir: string,
  user: string,
) => {
  const override = env["CHECK_CHANGED_BUDGET_DIR"]?.trim();
  return override ? NodePath.resolve(override) : NodePath.join(tmpdir, `t3-check-budget-${user}`);
};

const hostBudgetDirectory = Effect.fn("checkChanged.hostBudgetDirectory")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const directory = hostBudgetPath(process.env, NodeOS.tmpdir(), NodeOS.userInfo().username);
  yield* fs.makeDirectory(directory, { recursive: true });
  return directory;
});

export const runTestGroups = Effect.fn("checkChanged.runTestGroups")(function* (
  cache: string,
  requestFile: string,
  request: typeof TestRequest.Type,
  concurrency: number,
  platform: NodeJS.Platform,
  run: (concurrency: number) => Effect.Effect<{
    readonly ok: boolean;
    readonly output: string;
    readonly slept?: boolean;
  }>,
  // Under the landing turn or failFast mode the first real failure ends the step: Vite+ has
  // already stopped the groups in flight, and resuming them would only report more failures.
  options: { readonly landing?: boolean; readonly failFast?: boolean } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const failFast = (options.landing ?? false) || (options.failFast ?? false);
  const remaining = new Set(
    cachedTestTasks(yield* encodeTestRequest(request), undefined, platform)["test-cache"]
      ?.dependsOn,
  );
  const completed: Array<string> = [];
  let output = "";
  let ok = true;
  let sleepRetried = false;
  const killedExit = platform === "win32" ? undefined : 137;
  const summaries = Effect.gen(function* () {
    const versions = (yield* fs.exists(cache)) ? yield* fs.readDirectory(cache) : [];
    return yield* Effect.filter(
      versions.map((version) => path.join(cache, version, "last-summary.json")),
      fs.exists,
    );
  });

  let limit = concurrency;
  while (remaining.size > 0) {
    for (const file of yield* summaries) yield* fs.remove(file);
    yield* fs.writeFileString(requestFile, yield* encodeTestRequest({ ...request, completed }));
    const result = yield* run(limit);
    output += result.output;
    if (result.ok) break;
    const retryAfterSleep = result.slept === true && !sleepRetried;
    if (retryAfterSleep) {
      sleepRetried = true;
      output +=
        "\ncheck:changed: the machine slept during the tests; retrying unfinished or failed groups.\n";
    } else {
      ok = false;
      if (failFast) {
        output += options.landing
          ? "\ncheck:changed: a test group failed under the landing turn; the remaining groups were not run.\n"
          : "\ncheck:changed: a test group failed in fail-fast mode; the remaining groups were not run.\n";
        break;
      }
    }

    // Vite+ 1.4 kills in-flight siblings after a failure. Leave those groups pending so they get a
    // complete run and report their own failures. Unix reports a killed task as exit 137; Windows
    // gives it a status a failed task can have, so there only a serial attempt settles one.
    const [summaryFile] = yield* summaries;
    if (!summaryFile) {
      if (retryAfterSleep) continue;
      break;
    }
    const summary = yield* decodeTestSummary(yield* fs.readFileString(summaryFile));
    const settled = summary.tasks
      .filter((task) => {
        const failure = task.result.Spawned?.outcome.Failed;
        return (
          failure === undefined ||
          (!retryAfterSleep &&
            (limit === 1 || (killedExit !== undefined && failure.exit_code !== killedExit)))
        );
      })
      .map((task) => task.task_name)
      .filter((task) => remaining.delete(task));
    if (retryAfterSleep) {
      completed.push(...settled);
      if (remaining.size === 0) ok = false;
      continue;
    }
    if (settled.length === 0) {
      if (limit === 1 || !summary.tasks.some((task) => remaining.has(task.task_name))) break;
      // A task can itself exit 137. A serial attempt makes that distinguishable from fail-fast.
      limit = 1;
      continue;
    }
    completed.push(...settled);
    if (killedExit === undefined) limit = 1;
  }
  return { ok, output };
});

/** Each install has its own module cache, and one from an earlier install is never read again. */
export const keepModuleCache = Effect.fn("checkChanged.keepModuleCache")(function* (
  current: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parent = path.dirname(current);
  if (!(yield* fs.exists(parent))) return;
  for (const entry of yield* fs.readDirectory(parent)) {
    if (entry === path.basename(current)) continue;
    yield* fs.remove(path.join(parent, entry), { recursive: true, force: true });
  }
});

// A package's full suite as budgeted steps. Its configs read the worker cap from T3CODE_TEST_MAX_WORKERS
// (scripts/lib/test-workers.ts), so the suite runs on the slots it holds, not one worker per core.
export const suiteSteps = (
  directories: ReadonlyArray<string>,
  concurrency: number,
  run: (
    directory: string,
    slots: number,
    collect: (chunk: string) => void,
  ) => ReturnType<Step<never>["run"]>,
): Array<Step<never>> =>
  directories.map((directory) => ({
    name: `suite ${directory}`,
    run: (slots, collect) => run(directory, slots, collect),
    // apps/server runs its test files one at a time, so more workers would sit idle.
    workers: directory === "apps/server" ? 1 : concurrency,
    serial: true,
    slowTest: true,
  }));

// Without -z, Git quotes a path that holds a quote, backslash, control or non-ASCII character.
const gitNames = (root: string, objects: string, args: ReadonlyArray<string>) =>
  Effect.flatMap(
    git(root, args, { GIT_ALTERNATE_OBJECT_DIRECTORIES: alternateObjectDirectory(objects) }),
    (stdout) => Effect.try({ try: () => gitPaths(stdout), catch: String }),
  );

// Cached passes key on the files tests read, which leave out modes, link targets and gitlink
// commits. Git's modes leave out the execute bits of files it trusts the index for, of symlinks it
// checks out as files, and of files in embedded repositories, so also key on the on-disk execute
// bits and access of every file outside .git and installed node_modules.
export const checkoutState = Effect.fn("checkChanged.checkoutState")(function* (input: {
  readonly root: string;
  readonly objects: string;
  readonly tree: string;
}) {
  const { root, objects, tree } = input;
  const inRoot = (file: string) => NodePath.join(root, file);
  const names = (args: ReadonlyArray<string>) => gitNames(root, objects, args);
  const hash = NodeCrypto.createHash("sha256");
  for (const entry of yield* names(["ls-tree", "-r", "-z", tree])) {
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const [mode, , object] = entry.slice(0, tab).split(" ");
    if (mode === "100644") continue;
    const content = mode === "120000" || mode === "160000" ? object : "";
    hash.update(`${mode}\0${content}\0${entry.slice(tab + 1)}\0`);
  }
  // Windows files carry no execute bits.
  if ((yield* HostProcess.Platform) === "win32") return hash.digest("hex");
  const target = Option.liftThrowable((file: string) => NodeFS.statSync(inRoot(file)));
  const runnable = Option.liftThrowable((file: string) =>
    NodeFS.accessSync(inRoot(file), NodeFS.constants.X_OK),
  );
  const executables: Array<string> = [];
  // Git lists an embedded repository, and checks out a gitlink, as one directory.
  const add = (file: string): void => {
    const entry = unlessAbsent(() => NodeFS.lstatSync(inRoot(file)));
    if (entry?.isDirectory()) {
      for (const child of NodeFS.readdirSync(inRoot(file), {
        encoding: "buffer",
        withFileTypes: true,
      })) {
        const [name] = gitPaths(child.name);
        if (!(child.isDirectory() && (name === ".git" || name === "node_modules"))) {
          add(`${file}/${name}`);
        }
      }
      return;
    }
    // A link that leads nowhere or loops is no file anyone may run.
    const info = entry?.isSymbolicLink() ? Option.getOrUndefined(target(file)) : entry;
    // A runner in the file's group, or outside it, may run a file its owner may not, so any
    // execute bit is an input, beside whether this runner may.
    if (info?.isFile() && (info.mode & 0o111) !== 0) {
      const bits = (info.mode & 0o111).toString(8);
      executables.push(`executable on disk\0${bits}\0${Option.isSome(runnable(file))}\0${file}\0`);
    }
  };
  // Where core.ignoreCase is on, Git's listings leave out an untracked file whose name differs from
  // a tracked one only in case.
  const others = yield* names([
    "-c",
    "core.ignoreCase=false",
    "ls-files",
    "-z",
    "--others",
    "--",
    ":(exclude,glob)**/node_modules/**",
  ]);
  const listed = new Set([...(yield* names(["ls-files", "-z"])), ...others].filter(Boolean));
  yield* Effect.try({
    try: () => {
      for (const file of listed) add(file.replace(/\/$/, ""));
    },
    catch: (cause) => `check:changed cannot read the checkout's files: ${String(cause)}`,
  });
  for (const entry of executables.sort()) hash.update(entry);
  return hash.digest("hex");
});

// Enough to find what wrote inside the checkout without burying the summary under a mass edit.
const CHANGED_PATHS_SHOWN = 20;

// The tree's changes, then the change's own files whose bytes on disk changed where the tree did not.
export const changedPaths = (
  tree: ReadonlyArray<{ readonly status: string; readonly path: string }>,
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
) => {
  const named = new Set(tree.map((change) => change.path));
  const bytesOnly = [...new Set([...before.keys(), ...after.keys()])]
    .filter((file) => !named.has(file) && before.get(file) !== after.get(file))
    .sort();
  return [
    ...tree.map((change) => `${change.status}\t${change.path}`),
    ...bytesOnly.map((file) => `M\t${file} (bytes on disk only, such as line endings)`),
  ];
};

export const changedWhileCheckingMessage = (paths: ReadonlyArray<string>) =>
  [
    "  FAIL  files changed while the checks ran, so their results can mix old and new code. Run again.",
    "        A path nobody edited is one a check or tool wrote inside the checkout: make it write",
    "        under os.tmpdir() or a gitignored folder. Changed since the run started:",
    ...paths.slice(0, CHANGED_PATHS_SHOWN).map((line) => `        ${line}`),
    ...(paths.length > CHANGED_PATHS_SHOWN
      ? [`        and ${paths.length - CHANGED_PATHS_SHOWN} more`]
      : []),
  ].join("\n");

export const formatErasedTypeOnlyMessage = (files: ReadonlyArray<string>): string | undefined => {
  if (files.length === 0) return undefined;
  const sorted = files.toSorted();
  const shown = sorted.slice(0, CHANGED_PATHS_SHOWN);
  const rest = sorted.length - shown.length;
  const list = rest > 0 ? `${shown.join(", ")}, and ${rest} more` : shown.join(", ");
  return `check:changed: skipping runtime importer fan-out for ${sorted.length} provably erased type-only ${sorted.length === 1 ? "edit" : "edits"} (typecheck, colocated, and source-reading tests kept): ${list}`;
};

// What the test step's results depend on beyond its test files: the bytes of the changed files, the
// ignored files tests read, the install, the checkout's modes and names, and Git's environment.
interface TestInputs {
  readonly source: string;
  readonly sources: ReadonlyMap<string, string>;
  readonly ignored: ReadonlyMap<string, string>;
  readonly install: string;
  readonly state: string;
  readonly git: string;
}

const differingFiles = (before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>) =>
  [...new Set([...before.keys(), ...after.keys()])]
    .filter((file) => before.get(file) !== after.get(file))
    .sort();

const testInputChanges = (before: TestInputs, after: TestInputs) => {
  const sources = differingFiles(before.sources, after.sources);
  return [
    ...sources,
    ...(sources.length === 0 && before.source !== after.source ? ["the checked tree"] : []),
    ...differingFiles(before.ignored, after.ignored).map((file) => `${file} (ignored input)`),
    ...(before.install !== after.install ? ["the installed dependencies"] : []),
    ...(before.state !== after.state ? ["the checkout's file modes or untracked names"] : []),
    ...(before.git !== after.git ? ["the Git environment"] : []),
  ];
};

const discardedTestsNote = (changes: ReadonlyArray<string>) => [
  "test results discarded, whatever the tests reported: these inputs changed while they ran or could",
  "not be compared.",
  "A path nobody edited is one a step or tool wrote. Run again. Changed:",
  ...changes.slice(0, CHANGED_PATHS_SHOWN).map((change) => `  ${change}`),
  ...(changes.length > CHANGED_PATHS_SHOWN
    ? [`  and ${changes.length - CHANGED_PATHS_SHOWN} more`]
    : []),
];

// Loading Metro's config writes the mobile app's generated modules, ignored files the test step reads
// as inputs. knip and a mobile test load it while the tests run, so check:changed loads it before it
// fingerprints the inputs, and those later loads find every module current.
const INPUT_WRITING_CONFIGS = ["apps/mobile/metro.config.js"];
const CONFIG_LOAD_SECONDS = 300;

// A config that fails to load here fails again where knip or a test loads it, which reports why.
const loadConfig = Effect.fn("checkChanged.loadConfig")(function* (
  root: string,
  platform: NodeJS.Platform,
  file: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const started = yield* Clock.currentTimeMillis;
  const run = Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* endingWindowsTrees(spawner, platform, "always").spawn(
        ChildProcess.make(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            "await (await import(process.env.CHECK_CHANGED_CONFIG)).default",
          ],
          {
            cwd: root,
            extendEnv: true,
            env: {
              ...clearMetricsEnv(),
              CHECK_CHANGED_CONFIG: NodeURL.pathToFileURL(NodePath.join(root, file)).href,
            },
            forceKillAfter: "5 seconds",
          },
        ),
      );
      const [output, exitCode] = yield* Effect.all([collectBytes(handle.all), handle.exitCode], {
        concurrency: "unbounded",
      });
      return exitCode === 0 ? "" : `exited with ${exitCode}:\n${output.toString().trimEnd()}`;
    }),
  ).pipe(Effect.catch((error) => Effect.succeed(error.message)));
  const failure = yield* awakeTimeoutOption(run, CONFIG_LOAD_SECONDS);
  const seconds = (((yield* Clock.currentTimeMillis) - started) / 1000).toFixed(1);
  if (Option.isNone(failure) || failure.value !== "") {
    const reason = Option.isNone(failure)
      ? `did not finish within ${CONFIG_LOAD_SECONDS}s`
      : failure.value;
    yield* Console.warn(
      `check:changed: loading ${file} ${reason}\nknip or a mobile test may write its generated files while the tests run.`,
    );
    return;
  }
  yield* Console.log(`check:changed: loaded ${file} in ${seconds}s`);
});

const checkChangedRun = Effect.fn("checkChanged.run")(function* (
  input: {
    readonly ref: Option.Option<string>;
    readonly concurrency: Option.Option<number>;
    readonly timeout: Option.Option<number>;
    readonly suites: ReadonlyArray<string>;
  },
  metrics: {
    readonly onSlotWaitMs: (ms: number) => void;
    readonly slotWaitMs: () => number;
    readonly onFailedSteps: (steps: ReadonlyArray<FailedStep>) => void;
    readonly onCheckMode: (mode: CheckMode) => void;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const inRoot = (file: string) => path.join(root, file);
  // Runtime selection can change without a source edit, so check before accepting cached results.
  yield* Console.log(
    yield* Effect.try({
      try: () => checkNodeRuntime(),
      catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
    }),
  );
  yield* Effect.sync(() => sweepStaleTempDirs());
  // macOS counts its file cache as used, so available memory there would
  // starve a large Mac. Elsewhere availableMemory() honors a cgroup limit.
  const platform = yield* HostProcess.Platform;
  yield* Effect.sync(() => {
    const systemTmp = NodeOS.tmpdir();
    sweepStaleTempDirs();
    if (platform === "linux" && SHM_TEMP_BASE !== systemTmp) {
      sweepStaleTempDirs({ dir: SHM_TEMP_BASE });
    }
    if (platform !== "win32" && POSIX_SHORT_TEMP_BASE !== systemTmp) {
      sweepStaleTempDirs({ dir: POSIX_SHORT_TEMP_BASE });
    }
  });
  // The landing command (.github/scripts/landing-turn.cjs) gives its checks the turn it holds,
  // and sets CHECK_CHANGED_FAIL_FAST=1 for every landing check (including pre-wait and speculative).
  const shard = Option.getOrUndefined(yield* Config.option(Config.String("T3_WINDOWS_CHECK_PART")));
  const landing =
    shard !== undefined || Option.isSome(yield* Config.option(Config.String("T3_LANDING_TURN")));
  const failFast =
    landing ||
    Option.getOrElse(yield* Config.option(Config.String(CHECK_FAIL_FAST_ENV)), () => "").trim() ===
      "1";
  metrics.onCheckMode(failFast ? "fail-fast" : "full");
  const concurrency = Option.getOrElse(
    yield* override("concurrency", input.concurrency, "CHECK_CHANGED_CONCURRENCY"),
    () =>
      defaultConcurrency(
        NodeOS.availableParallelism(),
        platform === "darwin" ? NodeOS.totalmem() : process.availableMemory(),
      ),
  );
  const home = yield* HostProcess.HomeDirectory;
  const hostname = yield* HostProcess.Hostname;
  const { settings: checkPolicy } = yield* Effect.sync(() =>
    readMachineCheckPolicy(home, hostname),
  );
  const workerOptions = checkPolicy !== null ? { maxWorkers: checkPolicy.max_workers } : {};
  const timeoutOverride = yield* override("timeout", input.timeout, "CHECK_CHANGED_TIMEOUT");
  const explicitTimeout = Option.isSome(timeoutOverride);
  const timeoutSeconds = Option.getOrElse(timeoutOverride, () => 900);
  const testStepBudget = yield* override(
    "test-step-max",
    Option.none(),
    "CHECK_CHANGED_TEST_STEP_MAX",
  );
  const testStepMaxSeconds = Option.getOrElse(testStepBudget, () => TEST_STEP_MAX_SECONDS);

  if (input.suites.length > 0) {
    for (const directory of input.suites) {
      const manifest = path.join(root, directory, "package.json");
      const hasTest = yield* fs.readFileString(manifest).pipe(
        Effect.map((text) => text.includes('"test":')),
        Effect.orElseSucceed(() => false),
      );
      if (!hasTest) {
        return yield* Effect.fail(
          `check:changed: ${directory} has no package.json with a test script.`,
        );
      }
    }
    const results = yield* runSteps(
      suiteSteps(input.suites, concurrency, (directory, slots, collect) =>
        spawnVpIsolated(
          fs,
          spawner,
          platform,
          ["run", "--filter", `./${directory}`, "test"],
          root,
          { T3CODE_TEST_MAX_WORKERS: String(slots) },
          collect,
        ),
      ),
      {
        concurrency,
        ...workerOptions,
        timeoutSeconds: explicitTimeout ? timeoutSeconds : testStepMaxSeconds,
        slotDirectory: yield* hostBudgetDirectory(),
        landing,
        failFast,
        onSlotWaitMs: metrics.onSlotWaitMs,
      },
    );
    metrics.onFailedSteps(failedStepsOf(results));
    const waitedMs = metrics.slotWaitMs();
    yield* Console.log(
      [
        "\ncheck:changed suites summary",
        ...results.map((r) => `  ${r.outcome}  ${r.name}  ${r.time}`),
        ...(waitedMs >= 50 ? [`  slot wait: ${(waitedMs / 1000).toFixed(1)}s`] : []),
      ].join("\n"),
    );
    return results.every((result) => result.outcome === "pass");
  }

  // The checked tree's objects, which in the repository nothing would reference.
  const objects = yield* makeScopedTempDir(fs, "t3-check-changed-objects-", platform);
  const names = (args: ReadonlyArray<string>) => gitNames(root, objects, args);
  const paths = (command: string, ...args: Array<string>) =>
    names([command, "-z", ...args]).pipe(Effect.map((listed) => listed.filter(Boolean)));

  const { ref, base } = yield* comparisonBase(root, input.ref);

  // .vite-hooks/pre-push lets a push to main through only for a tree with a pass recorded here.
  // Read before the files are listed, and again before a pass is recorded or cached, so a pass
  // never covers a tree that differs from the one the checks selected their files from.
  const checkedTree = Effect.try({
    try: () => workingTree(root, objects),
    catch: (cause) => `check:changed cannot read the working tree: ${String(cause)}`,
  });
  const tree = yield* checkedTree;
  const changesBetween = (earlier: string, current: string) =>
    paths("diff-tree", "-r", "--no-renames", "--name-status", earlier, current).pipe(
      Effect.map((fields) =>
        fields.flatMap((status, index) =>
          index % 2 === 0 ? [{ status, path: fields[index + 1] ?? "" }] : [],
        ),
      ),
    );
  const treeUnchanged = Effect.gen(function* () {
    const current = yield* checkedTree;
    if (current === tree) return true;
    const changes = yield* changesBetween(tree, current);
    yield* Console.log(changedWhileCheckingMessage(changedPaths(changes, new Map(), new Map())));
    return false;
  });
  const recordCheckedPass = Effect.gen(function* () {
    yield* Effect.try({
      try: () => recordPass(root, tree, base),
      catch: (cause) =>
        `check:changed passed but cannot record it for the push gate: ${String(cause)}`,
    });
    const head = (yield* git(root, ["rev-parse", "HEAD^{tree}"])).toString().trim();
    yield* Console.log(
      head === tree
        ? "  push gate: recorded this pass for HEAD"
        : "  push gate: recorded this pass for the working tree, not HEAD: commit every change as it is, untracked files included, or main refuses the push",
    );
    return true;
  });
  const recordPassForPush = Effect.gen(function* () {
    if (!(yield* treeUnchanged)) return false;
    return yield* recordCheckedPass;
  });

  // The files the checked tree changes, as a commit of the checkout under Git's own settings would
  // hold them. --no-renames lists a rename as its old and new path, as CI does.
  const changedIn = (current: string, against: string) =>
    paths("diff-tree", "-r", "--name-only", "--no-renames", against, current);
  const files = (yield* changedIn(tree, base)).sort();

  if (files.length === 0) {
    yield* Console.log(`check:changed: no changes since ${base.slice(0, 12)} (${ref}).`);
    return shard === undefined ? yield* recordPassForPush : true;
  }
  yield* Console.log(`check:changed: ${files.length} files since ${base.slice(0, 12)} (${ref})`);
  const { files: workspaceFiles, regularFiles: regularWorkspaceFiles } = parseTreeEntries(
    yield* paths("ls-tree", "-r", tree),
  );
  // Where core.ignoreCase is on for a disk that tells case apart, Git can record a name the disk
  // does not hold, whose checks would then find nothing.
  const requireOnDisk = Effect.fn("checkChanged.requireOnDisk")(function* (
    candidates: Iterable<string>,
  ) {
    const missing = yield* Effect.try({
      try: () =>
        [...candidates].filter(
          (file) =>
            workspaceFiles.has(file) &&
            unlessAbsent(() => NodeFS.lstatSync(inRoot(file))) === undefined,
        ),
      catch: (cause) => `check:changed cannot read the working tree: ${String(cause)}`,
    });
    if (missing.length === 0) return;
    return yield* Effect.fail(
      `check:changed: the checked tree holds ${missing.join(", ")}, which the disk does not ` +
        "hold under that name. Git may ignore case (core.ignoreCase) on a disk that tells it apart.",
    );
  });
  yield* requireOnDisk(files);
  const invalidUncached = yield* Effect.try({
    try: () =>
      invalidUncachedTests(
        [...new Set([...uncachedTests, ...hostUncachedTests])],
        regularWorkspaceFiles,
        (file) => unlessAbsent(() => NodeFS.lstatSync(inRoot(file)))?.isFile() === true,
      ),
    catch: (cause) => `check:changed cannot read the working tree: ${String(cause)}`,
  });
  if (invalidUncached.length > 0) {
    return yield* Effect.fail(
      `check:changed: uncached test list names entries that are not regular files Git lists: ${invalidUncached.join(", ")}. ` +
        "Update uncachedTests in scripts/check-changed.ts or " +
        "hostUncachedTests in scripts/lib/cached-tests.ts when a listed test is renamed or removed.",
    );
  }

  const vp = (
    args: ReadonlyArray<string>,
    cwd = root,
    collect: (chunk: string) => void = () => {},
  ) => spawnVp(spawner, platform, args, cwd, {}, collect);

  // A rebase or pull can change pnpm-lock.yaml under an older install, so check against the
  // dependencies CI installs from it. Up to date, this takes about a second.
  const install = yield* vp(["install", "--frozen-lockfile", "--prefer-offline"]);
  if (!install.ok) {
    return yield* Effect.fail(`check:changed could not install pnpm-lock.yaml:\n${install.output}`);
  }

  for (const config of INPUT_WRITING_CONFIGS) {
    if (yield* fs.exists(inRoot(config))) yield* loadConfig(root, platform, config);
  }

  const hostCapabilities = yield* Effect.promise(probeHostCapabilities);
  const testGit = gitEnvironment();
  const testRuntime = changedTestRuntime(
    platform,
    yield* HostProcess.Architecture,
    hostCapabilities,
    testGit,
  );
  const ci = Option.getOrElse(yield* Config.option(Config.String("CI")), () => "");
  // Only uncached tasks get the provider variables this opt-in keeps for a live run.
  const keepProviderEnv =
    Option.getOrElse(
      yield* Config.option(Config.String("T3CODE_TEST_KEEP_PROVIDER_ENV")),
      () => "",
    ) === "1";
  // Hashes each file's digest and returns the digests, which name a file whose bytes changed.
  const addFiles = (hash: NodeCrypto.Hash, paths: ReadonlyArray<string>) =>
    Effect.forEach(paths, (file) =>
      Effect.gen(function* () {
        // Untracked nested repositories are listed as directories.
        const info = yield* Effect.option(fs.stat(inRoot(file)));
        const digest =
          Option.isSome(info) && info.value.type === "File"
            ? NodeCrypto.createHash("sha256")
                .update(yield* fs.readFile(inRoot(file)))
                .digest("hex")
            : "";
        hash.update(`\0${file}\0${digest}`);
        return [file, digest] as const;
      }),
    ).pipe(Effect.map((digests) => new Map(digests)));
  const sourceFingerprint = Effect.fn("checkChanged.sourceFingerprint")(function* (
    against: string,
  ) {
    const hash = NodeCrypto.createHash("sha256");
    // CI changes test behavior (vite.config.ts rejects .only under CI). The tree holds what the
    // diff and the bytes below leave out, such as an untracked file's mode.
    const current = yield* checkedTree;
    hash.update(`${testRuntime}\0${against}\0${current}\0${ci}\0`);
    hash.update(
      yield* git(root, [
        "diff",
        "--binary",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        against,
        "--",
      ]),
    );
    // The diff normalizes line endings, but the formatter reads the bytes on disk.
    const bytes = yield* addFiles(hash, yield* changedIn(current, against));
    return { hash, tree: current, bytes };
  });
  const installed = () => Effect.try({ try: () => installFingerprint(root), catch: String });
  const testInputs = Effect.fn("checkChanged.testInputs")(function* (head: string, git: string) {
    const install = yield* installed();
    const state = yield* checkoutState({ root, objects, tree: yield* checkedTree });
    const { hash, bytes: sources } = yield* sourceFingerprint(head);
    const ignored = yield* addFiles(
      NodeCrypto.createHash("sha256"),
      (yield* ignoredInputs(root)).filter(isTestInput),
    );
    const inputs: TestInputs = {
      source: hash.digest("hex"),
      sources,
      ignored,
      install,
      state,
      git,
    };
    return inputs;
  });
  const fingerprints = Effect.fn("checkChanged.fingerprints")(function* (against: string) {
    const { hash, tree: checked, bytes } = yield* sourceFingerprint(against);
    const source = hash.copy().digest("hex");
    const ignored = yield* addFiles(hash, yield* ignoredInputs(root));
    const install = yield* installed();
    return {
      source,
      tree: checked,
      bytes,
      ignored,
      install,
      inputs: hash.update(install).digest("hex"),
    };
  });
  const fingerprintStarted = yield* Clock.currentTimeMillis;
  const before = yield* fingerprints(base);
  yield* Console.log(
    `check:changed: fingerprinted inputs in ${(((yield* Clock.currentTimeMillis) - fingerprintStarted) / 1000).toFixed(1)}s`,
  );
  const key = before.inputs;
  const cachePath = inRoot("node_modules/.cache/check-changed.json");
  // A missing or unreadable cache is a miss, never a failure.
  const cached = yield* fs
    .readFileString(cachePath)
    .pipe(Effect.flatMap(decodeCacheEntry), Effect.option);
  const previousPass = Option.filter(cached, (entry) => entry.key === key);

  // `fs.exists` fails where a file stands in for a directory on the path.
  const isFile = (file: string) =>
    Effect.try({
      try: () => isFileAt(inRoot(file)),
      catch: (cause) => `check:changed cannot read ${file}: ${String(cause)}`,
    });
  // .repos holds read-only vendored references: no check reads them, and an upstream sync changes thousands.
  const present = yield* Effect.filter(
    files.filter((file) => !isReferenceRepoPath(file)),
    isFile,
  );
  const code = present.filter((file) => CODE.test(file));
  const packages = readWorkspace();
  const { affected, outputs } = decide(files, packages, false);

  // Changed test files, the test files beside a changed source file
  // (foo.ts -> foo.test.ts, foo.browser.test.tsx), and the tests that reach a
  // changed file through test code, such as a provider's replay fixtures
  // through its adapter's testkit, or through one production importer.
  const tests = adjacentTests(workspaceFiles, code);
  const dependencyInputs = ["pnpm-lock.yaml", "pnpm-workspace.yaml"];
  const baseText = (file: string) =>
    git(root, ["show", `${base}:${file}`]).pipe(
      Effect.map((stdout) => stdout.toString()),
      Effect.orElseSucceed(() => ""),
    );
  const baseTexts = new Map<string, string>();
  const afterTexts = new Map<string, string>();
  if (files.some((file) => dependencyInputs.includes(file) || file.startsWith("patches/"))) {
    for (const file of dependencyInputs) {
      baseTexts.set(file, yield* baseText(file));
      afterTexts.set(
        file,
        yield* fs.readFileString(inRoot(file)).pipe(Effect.orElseSucceed(() => "")),
      );
    }
  }
  const contents = new Map<string, string>();
  yield* Effect.forEach(
    [...workspaceFiles].filter((file) => CODE.test(file) && !isReferenceRepoPath(file)),
    (file) =>
      Effect.gen(function* () {
        // A tracked file deleted in the working tree references nothing.
        if (!(yield* isFile(file))) return;
        contents.set(file, yield* fs.readFileString(inRoot(file)).pipe(Effect.orDie));
      }),
    { concurrency: 64, discard: true },
  );
  const erasedTypeOnly = new Set<string>();
  const modifiedRegularFiles = yield* names([
    "diff-tree",
    "-r",
    "--no-renames",
    "--raw",
    "-z",
    base,
    tree,
  ]).pipe(
    Effect.map((fields) =>
      parseModifiedRegularFiles(fields).filter(
        (file) => !TEST.test(file) && !isReferenceRepoPath(file) && isErasedTypeEditCandidate(file),
      ),
    ),
    Effect.orElseSucceed(() => [] as Array<string>),
  );
  yield* Effect.forEach(
    modifiedRegularFiles,
    (file) =>
      Effect.gen(function* () {
        const beforeBytes = yield* Effect.option(git(root, ["show", `${base}:${file}`]));
        if (Option.isNone(beforeBytes)) return;
        const afterBytes = yield* Effect.option(fs.readFile(inRoot(file)));
        if (Option.isNone(afterBytes)) return;
        if (
          yield* Effect.promise(() =>
            isProvablyErasedTypeEdit({
              filePath: file,
              before: beforeBytes.value,
              after: afterBytes.value,
            }),
          )
        ) {
          erasedTypeOnly.add(file);
        }
      }),
    { concurrency: 8, discard: true },
  );
  const erasedMessage = formatErasedTypeOnlyMessage([...erasedTypeOnly]);
  if (erasedMessage !== undefined) yield* Console.log(erasedMessage);
  for (const test of testsReaching({
    changed: files,
    files: workspaceFiles,
    packages,
    read: (file) => contents.get(file) ?? "",
    erased: erasedTypeOnly,
  })) {
    tests.add(test);
  }
  const dependencyFiles = dependencyChangeFiles({
    changed: files,
    before: (file) => baseTexts.get(file) ?? "",
    after: (file) => afterTexts.get(file) ?? "",
    files: workspaceFiles,
    read: (file) => contents.get(file) ?? "",
  });
  for (const test of adjacentTests(workspaceFiles, dependencyFiles)) tests.add(test);
  for (const test of testsReaching({
    changed: dependencyFiles,
    files: workspaceFiles,
    packages,
    read: (file) => contents.get(file) ?? "",
  })) {
    tests.add(test);
  }
  for (const test of docReaderTests(files)) tests.add(test);
  // It measures tool text built across the server, which import tracing does not fully reach.
  if (affected.includes("t3")) tests.add("apps/server/src/provider/AgentContextBudget.test.ts");
  // The released phone build keeps speaking the old wire format, and its fixtures sit beside no
  // production file the change touches, so these paths select its replay tests by name.
  if (files.some((file) => PHONE_CLIENT_WIRE_PATH.test(file))) {
    tests.add("apps/server/src/orchestration-v2/PhoneClientCompat.test.ts");
    tests.add("apps/server/src/orchestration-v2/SteeringCompletion.integration.test.ts");
  }
  yield* requireOnDisk(tests);
  // A test the change deletes has nothing to run.
  const { vitestTests: selectedTests, nodeTests } = splitTests(
    yield* Effect.filter([...tests], isFile),
  );
  const vitestTests =
    shard === undefined
      ? selectedTests
      : shard === "checks"
        ? []
        : shardFiles(selectedTests, Number(shard.split("/")[0]), Number(shard.split("/")[1]));
  const vitestSet = new Set(vitestTests);
  const priorityTests = directTests({
    changed: files,
    files: workspaceFiles,
    packages,
    read: (file) => contents.get(file) ?? "",
  }).filter((file) => vitestSet.has(file));
  if (shard !== undefined)
    yield* Console.log(
      `Windows ${shard}: ${vitestTests.length} of ${selectedTests.length} selected Vitest files`,
    );
  const allVitestTests = splitTests(
    [...workspaceFiles].filter(
      (file) => CODE.test(file) && TEST.test(file) && !isReferenceRepoPath(file),
    ),
  ).vitestTests;
  if (vitestTests.length > 0 && vitestTests.length === allVitestTests.length) {
    yield* Console.log(
      `check:changed: this change selects every test file (${vitestTests.length}). The test step ` +
        `ends within ${explicitTimeout ? "--timeout" : `${testStepMaxSeconds}s`}; ` +
        "for a full run, use each package's own test script (vp run -r test).",
    );
  }

  // Web and server can pin different Chromium builds. Use each selected app's Playwright CLI.
  const browserApps = new Set(vitestTests.map((file) => BROWSER_TEST.exec(file)?.[1]));
  if (files.some(movesRenderBudget)) browserApps.add("web");
  for (const [app, cli] of CHROMIUM_INSTALLERS) {
    if (!browserApps.has(app)) continue;
    const chromium = yield* vp(["exec", "node", cli, "install", "--only-shell", "chromium"]);
    if (!chromium.ok) {
      return yield* Effect.fail(
        `check:changed could not install Chromium with ${cli}:\n${chromium.output}`,
      );
    }
  }

  // React Compiler coverage compiles every client source file, so run only the
  // changed files' cases, in one extra step: a -t filter in the main test step
  // would drop every other test. An app is skipped when the main step already
  // runs its coverage file unfiltered. File filters mirror each coverage test.
  const compilerApps = [
    {
      test: "apps/web/src/reactCompilerCoverage.test.ts",
      root: "apps/web/src/",
      // Test names keep the repo-relative path.
      name: (file: string) => file,
      compiled: (file: string) =>
        /\.tsx?$/.test(file) && !/\.(test|browser)\.tsx?$/.test(file) && !file.endsWith(".gen.ts"),
      // Web has only per-file cases.
      always: [],
    },
    {
      test: "apps/mobile/src/reactCompilerCoverage.test.ts",
      root: "apps/mobile/src/",
      name: (file: string) => file.slice("apps/mobile/".length),
      compiled: (file: string) => /\.tsx?$/.test(file) && !/\.(test\.tsx?|d\.ts)$/.test(file),
      // The Metro, cache, and stale-allowlist cases check more than one file, deletions included.
      always: ["^(?!.*compiles )"],
    },
  ].flatMap(({ test, root: appRoot, name, compiled, always }) => {
    const changed = files.filter((file) => file.startsWith(appRoot) && compiled(file));
    if (changed.length === 0 || tests.has(test)) return [];
    const names = changed
      .filter((file) => present.includes(file))
      .map((file) => `compiles ${escapeRegExp(name(file))}$`);
    const pattern = [...names, ...always];
    return pattern.length > 0 ? [{ test, names, pattern }] : [];
  });

  // knip:check cannot be scoped to a package. Any code change can leave a file,
  // export, or dependency unused (removing the last import of a helper does), so
  // it runs whenever code or a manifest changes.
  const runKnip = files.some(
    (file) => CODE.test(file) || path.basename(file) === "package.json" || file === "knip.jsonc",
  );
  // CI runs knip:check as one script of `vp run <task> && vp run <task>` passes, each a
  // cached task in vite.config.ts. The passes do not depend on each other, so they run side by
  // side here.
  const rootPackage = yield* fs
    .readFileString(inRoot("package.json"))
    .pipe(Effect.flatMap(decodeRootPackageJson), Effect.orDie);
  const knipCheck = rootPackage.scripts["knip:check"];
  const knipPasses: Array<Array<string>> = [];
  for (const command of knipCheck.split(" && ")) {
    const task = /^vp run ([\w:-]+)$/.exec(command.trim())?.[1];
    if (task === undefined) {
      return yield* Effect.fail(`check:changed cannot split knip:check: ${command}`);
    }
    knipPasses.push(["run", task]);
  }

  // A version bump can leave a patch unused, causing pnpm to reject the install
  // with ERR_PNPM_UNUSED_PATCH. Check it here as Release Smoke does in CI.
  const runPatchCheck = files.some(
    (file) =>
      file === "pnpm-workspace.yaml" ||
      file === "pnpm-lock.yaml" ||
      file === ".pnpmfile.cjs" ||
      file.startsWith("patches/") ||
      file.startsWith("apps/mobile/deps/") ||
      file.startsWith("apps/web/deps/") ||
      path.basename(file) === "package.json",
  );

  // Resolve without the lockfile in a temp copy to preserve the working tree and lockfile.
  // Copy mobile modules too: they are file: dependencies, not workspace packages.
  // Cached registry metadata limits this to patches stranded by local changes, not registry drift.
  const checkPatches = Effect.scoped(
    Effect.gen(function* () {
      const temp = yield* makeScopedTempDir(fs, "t3-patch-check-", platform);
      const copy = Effect.fnUntraced(function* (relative: string) {
        const dest = path.join(temp, relative);
        yield* fs.makeDirectory(path.dirname(dest), { recursive: true });
        yield* fs.copy(inRoot(relative), dest);
      });
      yield* copy("package.json");
      yield* copy("pnpm-workspace.yaml");
      for (const pkg of packages) yield* copy(`${pkg.dir}/package.json`);
      const modulesDir = "apps/mobile/modules";
      if (yield* fs.exists(inRoot(modulesDir))) {
        for (const entry of yield* fs.readDirectory(inRoot(modulesDir))) {
          const manifest = `${modulesDir}/${entry}/package.json`;
          if (yield* fs.exists(inRoot(manifest))) yield* copy(manifest);
        }
      }
      for (const extra of ["apps/mobile/deps", "apps/web/deps", "patches", ".pnpmfile.cjs"]) {
        if (yield* fs.exists(inRoot(extra))) yield* copy(extra);
      }
      const result = yield* vp(["install", "--lockfile-only", "--ignore-scripts"], temp);
      if (result.ok || !result.output.includes("ERR_PNPM_UNUSED_PATCH")) return result;
      return {
        ok: false,
        output:
          `${result.output}\nUnused dependency patches: remove each patch named above from ` +
          "patchedDependencies in pnpm-workspace.yaml and from patches/, " +
          "update it to the version the install resolves, " +
          "or pin the dependency that pulls it in to the patched version.",
      };
    }),
  ).pipe(Effect.catch((error) => Effect.succeed({ ok: false, output: error.message })));

  // CI's Lint job checks that generated GraphQL operations match their sources.
  const graphql = [
    "apps/server",
    "packages/issue-tracker-linear",
    "packages/source-control-github",
  ].filter((dir) => files.some((file) => file.startsWith(`${dir}/`)));
  const command = (name: string, args: ReadonlyArray<string>) => ({
    name,
    run: (_slots: number, collect: (chunk: string) => void) => vp(args, root, collect),
  });
  const isolatedCommand = (name: string, args: ReadonlyArray<string>) => ({
    name,
    run: (_slots: number, collect: (chunk: string) => void) =>
      spawnVpIsolated(fs, spawner, platform, args, root, {}, collect),
  });
  const compilerFiles = compilerApps.reduce((count, app) => count + app.names.length, 0);

  const requestUncached = keepProviderEnv
    ? vitestTests
    : shard === undefined
      ? uncachedTests
      : [...uncachedTests, "packages/provider-cursor/src/server/adapter.test.ts"];
  // Each apps/server Vitest runs one file at a time (fileParallelism in apps/server/vite.config.ts),
  // so check:changed runs up to MAX_SERVER_CHAINS independent chains concurrently when slots allow.
  const serverGroups = countServerTestGroups(
    {
      files: vitestTests,
      groupSize: CHANGED_TEST_GROUP_SIZE,
      uncached: requestUncached,
    },
    root,
    platform,
  );
  const nonServerTests =
    serverGroups === 0
      ? vitestTests.length
      : vitestTests.length - vitestTests.filter((file) => file.startsWith("apps/server/")).length;
  const serverSlots =
    serverGroups <= 1 ? serverGroups : Math.min(serverGroups, MAX_SERVER_CHAINS) * 2;
  const testWorkers = nonServerTests + serverSlots;

  const cacheDirectory = yield* budgetDirectory(root);
  const slotDirectory = yield* hostBudgetDirectory();
  const testStepLimit = (files: number) =>
    testStepTimeoutSeconds(files, timeoutSeconds, explicitTimeout, testStepBudget);
  const testStep: Step<never> = {
    name: `test (${vitestTests.length} files)`,
    run: (slots, collect) =>
      Effect.scoped(
        Effect.gen(function* () {
          const temp = yield* makeScopedTempDir(fs, "t3-check-changed-tests-", platform);
          // Keep the step TMPDIR a short sibling (in /dev/shm on Linux when room allows, or /tmp
          // on POSIX when os.tmpdir() is long) so Unix socket paths stay within sun_path.
          const stepTmp = yield* makeScopedTempDir(
            fs,
            "t3-cct-",
            platform,
            selectTestTempBase(platform),
          );
          const head = yield* gitCommit(root, "HEAD");
          const started = yield* testInputs(head, testGit);
          const { install, state } = started;
          const cache = path.join(temp, "cache");
          const { finish } = yield* stageTestCache(
            yield* testCachePartition(path.join(cacheDirectory, "tests"), install),
            cache,
            Effect.gen(function* () {
              const current = yield* gitCommit(root, "HEAD");
              if (current !== head) {
                return [`HEAD, which moved from ${head.slice(0, 12)} to ${current.slice(0, 12)}`];
              }
              const git = yield* Effect.try({ try: () => gitEnvironment(), catch: String });
              return testInputChanges(started, yield* testInputs(head, git));
            }),
          );
          const request = path.join(temp, "tests.json");
          const serverChains = serverTestChainCount(slots);
          const concurrencyLimit = Math.max(
            1,
            Math.floor(slots / 3),
            Math.min(serverGroups, serverChains),
          );
          const workers = Math.max(1, Math.floor(slots / concurrencyLimit));
          const env = {
            ...changedTestRequestEnv(request, testRuntime, workers, cache, state, head, install),
            ...hostCapabilitiesEnv(hostCapabilities),
            ...tempDirEnv(stepTmp),
          };
          yield* keepModuleCache(inRoot(`node_modules/.vitest-cache/check-changed/${install}`));
          const result = yield* runTestGroups(
            cache,
            request,
            {
              files: vitestTests,
              groupSize: CHANGED_TEST_GROUP_SIZE,
              uncached: requestUncached,
              serverChains,
              ...(priorityTests.length > 0 ? { priority: priorityTests } : {}),
            },
            concurrencyLimit,
            platform,
            (limit) =>
              noticingSleep(
                spawnVp(
                  spawner,
                  platform,
                  [
                    "run",
                    "--remote-cache",
                    "off",
                    "--concurrency-limit",
                    String(limit),
                    "test-cache",
                  ],
                  root,
                  env,
                  collect,
                ),
                awakeNow,
              ),
            { landing, failFast },
          );
          const changed = yield* finish;
          const { tests: slowTests, cleanedOutput } = extractSlowPassingTests(result.output);
          return changed.length === 0
            ? { ...result, output: cleanedOutput, slowTests }
            : { ...result, output: cleanedOutput, ok: false, note: discardedTestsNote(changed) };
        }),
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.catch((error) => Effect.succeed({ ok: false, output: String(error) })),
      ),
    workers: testWorkers,
    serial: true,
    slowTest: true,
    timeoutSeconds: testStepLimit(vitestTests.length),
  };

  const steps: Array<Step<never>> = [
    command("release notes", ["exec", "node", ".github/scripts/release-notes.cjs", "check", base]),
    ...(runPatchCheck ? [{ name: "unused patches", run: () => checkPatches }] : []),
    // The web and mobile builds stop on a shipped package without a license notice. Notices come
    // from installed packages and files the license config names anywhere, so this always runs, and
    // its task replays the last result while none of those changed.
    command("third-party licenses", ["run", "licenses:check"]),
    ...batched(present, (batch, part) =>
      command(`format${part}`, ["fmt", "--check", "--no-error-on-unmatched-pattern", ...batch]),
    ),
    ...batched(code, (batch, part) =>
      command(`lint${part}`, ["lint", "--no-error-on-unmatched-pattern", ...batch]),
    ),
    ...(present.includes("docs/operations/development.md")
      ? [command("doc lines", ["exec", "node", ".github/scripts/doc-lines.cjs"])]
      : []),
    ...(code.some((file) => TRANSLATED_SOURCE.test(file))
      ? [command("translations", ["run", "i18n:check"])]
      : []),
    ...(runKnip
      ? knipPasses.map((args, index) => command(`knip ${index + 1}/${knipPasses.length}`, args))
      : []),
    ...graphql.map((dir) =>
      command(`graphql (${dir})`, ["run", "--filter", `./${dir}`, "generate", "--check"]),
    ),
    // Vitest's module runner lets an import cycle read a binding before it is set; Node throws.
    ...(files.some((file) => file.startsWith("apps/server/") || file.startsWith("packages/"))
      ? [command("server loads", ["exec", "node", "apps/server/src/bin.ts", "--version"])]
      : []),
    // `effect-tsgo tsrs --noEmit` writes nothing another package reads, so each package checks
    // on its own and takes a budget slot as one frees, in this run or another.
    ...affected.map((name) =>
      command(`typecheck ${name}`, ["run", "--cache", "--filter", name, "typecheck"]),
    ),
    ...nodeTestSteps(
      nodeTests,
      testStepLimit,
      (batch) => (slots, collect) =>
        spawnVpIsolated(
          fs,
          spawner,
          platform,
          [
            "exec",
            "node",
            "--test",
            `--test-concurrency=${slots}`,
            "--test-reporter=spec",
            "--test-reporter-destination=stdout",
            "--test-reporter=./.github/scripts/check-test-failures.cjs",
            "--test-reporter-destination=stdout",
            ...batch,
          ],
          root,
          {},
          collect,
        ),
    ),
    ...(vitestTests.length > 0 ? [testStep] : []),
    // CI's Test Web job runs the same check; the fork's CI skips it, so the gate runs it here too.
    ...(files.some(movesRenderBudget)
      ? [
          {
            ...command("render budget", ["exec", "node", "scripts/render-metrics.ts", "check"]),
            serial: true,
            slowTest: true,
            timeoutSeconds: explicitTimeout ? timeoutSeconds : RENDER_BUDGET_SECONDS,
          },
        ]
      : []),
    ...batched(
      compilerApps.flatMap((app) => app.pattern),
      (batch, part) => ({
        ...isolatedCommand(`react compiler (${compilerFiles} files)${part}`, [
          "test",
          "run",
          "--maxWorkers",
          "1",
          ...compilerApps.map((app) => app.test),
          "-t",
          batch.join("|"),
        ]),
        serial: true,
        slowTest: true,
        // One Vitest process for every compiler file: no per-file growth, the landing's budget when it gives one.
        timeoutSeconds: testStepLimit(0),
      }),
    ),
  ];

  const stepsToRun =
    shard !== undefined
      ? steps.filter((step) => (shard === "checks" ? step !== testStep : step === testStep))
      : Option.isSome(previousPass)
        ? steps.filter((step) => step === testStep)
        : steps;
  const results = yield* runSteps(stepsToRun, {
    concurrency,
    ...workerOptions,
    timeoutSeconds,
    slotDirectory,
    landing,
    failFast,
    onSlotWaitMs: metrics.onSlotWaitMs,
  });
  metrics.onFailedSteps(failedStepsOf(results));

  const summary = ["check:changed summary"];
  for (const result of results) {
    summary.push(`  ${result.outcome}  ${result.name}  ${result.time}`);
    for (const line of result.note) summary.push(`        ${line}`);
  }
  summary.push(
    ...formatSlowPassingTestsSummary(results.flatMap((result) => result.slowTests ?? [])),
  );
  if (results.some((result) => result.outcome === "TIMEOUT")) {
    summary.push(
      "  TIMEOUT: ran past its time limit and was killed; this is not a check failure. " +
        "Raise --timeout or lower --concurrency.",
    );
  }
  if (results.some((result) => result.outcome === "STOPPED")) {
    const slowStepNames = new Set(
      stepsToRun.filter((step) => step.slowTest).map((step) => step.name),
    );
    const staticFailed = results.some(
      (result) =>
        !slowStepNames.has(result.name) &&
        (result.outcome === "FAIL" || result.outcome === "TIMEOUT"),
    );
    summary.push(
      landing
        ? "  STOPPED: the landing turn ends its checks at the first failure. " +
            "Run check:changed outside the landing to see every failure."
        : staticFailed
          ? "  STOPPED: a static check failed, so slow test steps were stopped. " +
            "Fix the static check failure and run check:changed again."
          : "  STOPPED: fail-fast mode stops remaining slow test steps after a failure while static checks finish. " +
            "Run check:changed without CHECK_CHANGED_FAIL_FAST=1 to see every failure.",
    );
  }
  const ciOnly = Object.entries({
    "full test suites": outputs.test || outputs.test_web || outputs.test_server,
    build: outputs.build,
    rust: outputs.rust,
    "mobile native lint": outputs.mobile_native,
    "release smoke": outputs.release_smoke,
  }).flatMap(([job, runs]) => (runs ? [job] : []));
  if (ciOnly.length > 0) summary.push(`  CI also runs: ${ciOnly.join(", ")}`);
  if (!runPatchCheck) summary.push("  unused patch check skipped: no dependency files changed");
  if (!runKnip) summary.push("  knip skipped: no code or manifest changed");
  const waitedMs = metrics.slotWaitMs();
  const slotWaitLine = waitedMs >= 50 ? `  slot wait: ${(waitedMs / 1000).toFixed(1)}s` : undefined;
  // A test run keeps the version of each file it loaded first, so its result
  // can mix two versions of the code, and a pass would not describe these files.
  const after = yield* fingerprints(base);
  if (
    shard === undefined &&
    Option.isSome(previousPass) &&
    after.inputs === key &&
    results.every(({ outcome }) => outcome === "pass")
  ) {
    if (!(yield* treeUnchanged)) return false;
    yield* Console.log("Checks passed with the previous run's summary.\n");
    for (const line of previousPass.value.summary) yield* Console.log(line);
    if (slotWaitLine !== undefined) yield* Console.log(slotWaitLine);
    return yield* recordCheckedPass;
  }
  yield* Console.log(`\n${[...summary, ...(slotWaitLine ? [slotWaitLine] : [])].join("\n")}`);
  if (after.source !== before.source) {
    const changes = yield* changesBetween(before.tree, after.tree);
    yield* Console.log(
      changedWhileCheckingMessage(changedPaths(changes, before.bytes, after.bytes)),
    );
    return false;
  }
  if (results.some((result) => result.outcome !== "pass")) return false;
  // The cache key was read after the install, so it can hold a file the checks never selected.
  if (!(yield* treeUnchanged)) return false;
  if (shard !== undefined) return true;
  if (after.inputs !== key) {
    // A reused pass ran only the test step, so no other check saw the new files.
    if (Option.isSome(previousPass)) {
      yield* Console.log(
        "  FAIL  generated files changed while the previous run's pass was checked. Run again.",
      );
      return false;
    }
    const changedIgnored = [...new Set([...before.ignored.keys(), ...after.ignored.keys()])]
      .filter((file) => before.ignored.get(file) !== after.ignored.get(file))
      .sort();
    if (before.install !== after.install) changedIgnored.push("node_modules install");
    const detail =
      changedIgnored.length > 0
        ? ` (${changedIgnored.slice(0, CHANGED_PATHS_SHOWN).join(", ")}${changedIgnored.length > CHANGED_PATHS_SHOWN ? `, and ${changedIgnored.length - CHANGED_PATHS_SHOWN} more` : ""})`
        : "";
    yield* Console.log(`  pass not cached: generated files changed during the run${detail}`);
    return yield* recordCheckedPass;
  }
  // Write then rename, so a concurrent run never reads half a file.
  const temp = `${cachePath}.${process.pid}`;
  yield* Effect.gen(function* () {
    yield* fs.makeDirectory(path.dirname(cachePath), { recursive: true });
    yield* fs.writeFileString(temp, yield* encodeCacheEntry({ key, summary }));
    yield* fs.rename(temp, cachePath);
  }).pipe(Effect.catch((error) => Console.warn(`  pass not cached: ${error.message}`)));
  return yield* recordCheckedPass;
}, Effect.scoped);

const checkChanged = Effect.fn("checkChanged")(function* (input: {
  readonly ref: Option.Option<string>;
  readonly concurrency: Option.Option<number>;
  readonly timeout: Option.Option<number>;
  readonly suites: ReadonlyArray<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const metricsFile = Option.filter(
    yield* Config.option(Config.String(CHECK_METRICS_FILE_ENV)),
    (value) => value.trim().length > 0,
  );
  let totalSlotWaitMs = 0;
  let failedSteps: ReadonlyArray<FailedStep> = [];
  let checkMode: CheckMode = "full";
  const recordSlotWaitMs = (ms: number) => {
    if (Number.isFinite(ms) && ms > 0) totalSlotWaitMs += ms;
  };
  const writeMetrics = Option.match(metricsFile, {
    onNone: () => Effect.void,
    onSome: (file) => {
      const temp = `${file}.${process.pid}.tmp`;
      return Effect.gen(function* () {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        const payload = yield* encodeCheckMetrics({
          schema: CHECK_METRICS_SCHEMA,
          slotWaitMs: Math.round(totalSlotWaitMs),
          failedSteps,
          checkMode,
        });
        yield* fs.writeFileString(temp, payload);
        yield* fs.rename(temp, file);
      }).pipe(
        Effect.onError(() => fs.remove(temp, { force: true }).pipe(Effect.ignore)),
        Effect.catch((error) =>
          Console.warn(`check:changed: could not write metrics to ${file}: ${String(error)}`),
        ),
      );
    },
  });
  return yield* checkChangedRun(input, {
    onSlotWaitMs: recordSlotWaitMs,
    slotWaitMs: () => totalSlotWaitMs,
    onFailedSteps: (steps) => {
      failedSteps = steps;
    },
    onCheckMode: (mode) => {
      checkMode = mode;
    },
  }).pipe(Effect.ensuring(writeMetrics));
});

export const checkChangedCommand = Command.make(
  "check-changed",
  {
    ref: Argument.String("ref").pipe(
      Argument.withDescription("Compare against the merge base with this ref."),
      Argument.optional,
    ),
    concurrency: Flag.Int("concurrency").pipe(
      Flag.withDescription(
        "Budget of parallel steps and test workers, shared by every run on this machine, in any clone or repository (slots live in the temp folder, or CHECK_CHANGED_BUDGET_DIR); also CHECK_CHANGED_CONCURRENCY. Defaults to one per two cores and per 6 GiB of available memory.",
      ),
      Flag.optional,
    ),
    timeout: Flag.Int("timeout").pipe(
      Flag.withDescription(
        "Seconds awake before a step is killed; also CHECK_CHANGED_TIMEOUT. Defaults to 900.",
      ),
      Flag.optional,
    ),
    suites: Flag.String("suites").pipe(
      Flag.withDescription(
        "Run the full test suite of this package directory (repeatable) through the shared budget instead of checking changed files, e.g. --suites apps/web --suites apps/server.",
      ),
      Flag.atLeast(0),
    ),
  },
  (input) =>
    checkChanged(input).pipe(
      Effect.catch((message) => Console.error(message).pipe(Effect.as(false))),
      // exitCode, not a failed exit: runMain calls process.exit() on failure, and
      // piped stdout is asynchronous on macOS, so it would cut off step output.
      Effect.flatMap((ok) =>
        Effect.sync(() => {
          if (!ok) process.exitCode = 1;
        }),
      ),
    ),
).pipe(Command.withDescription("Run CI's fast checks for this branch's changes."));

// A walk of a Windows process tree starts PowerShell, which takes seconds on a loaded machine, so a git
// call's tree is walked only when it is killed or a process it started still holds its output. What git
// leaves once it exited with its output closed, such as its fsmonitor or credential-cache daemon, is
// meant to outlive it, as it does on POSIX. Each step's tree is walked (spawnVp).
export const runSpawner = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  platform: NodeJS.Platform,
) => endingWindowsTrees(spawner, platform, "leftBehind");

const spawnerLayer = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return runSpawner(spawner, yield* HostProcess.Platform);
  }),
).pipe(Layer.provideMerge(NodeServices.layer));

if (import.meta.main) {
  Command.run(checkChangedCommand, { version: "0.0.0" }).pipe(
    Effect.provide(spawnerLayer),
    NodeRuntime.runMain,
  );
}
