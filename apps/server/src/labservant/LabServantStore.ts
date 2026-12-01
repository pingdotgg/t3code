// @effect-diagnostics nodeBuiltinImport:off - Lock files name process ids; liveness is a signal-0 probe.
import * as NodeOS from "node:os";

import { LabServantRefusal } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as LabServantExec from "./LabServantExec.ts";

// ── State on disk (LS Manager's version 4 format, plus `importedFrom` and `quarantine`) ──

export type StoredEnvironmentStatus = "creating" | "ready" | "failed" | "removing" | "removed";

export interface StoredEnvironment {
  id: string;
  name: string;
  path: string;
  client: string;
  /** Branch to clone while setup has not finished; afterwards Git is the record. */
  setupBranch?: string;
  database: string;
  testDatabase: string;
  /** Every database this record created; removal only ever drops these. */
  ownedDatabases: string[];
  status: StoredEnvironmentStatus;
  createdAt: string;
  linked: boolean;
  sourceDatabase: string;
  /** Database being swapped in by a client switch. */
  pendingDatabase?: string;
  /** Suffixed database whose tables are moving to the fixed name. */
  movingFrom?: string;
  cloneProfile?: "development" | "full";
  setup?: { completed: string[]; cloneReady?: boolean; complete?: boolean };
  pinned?: boolean;
  notes?: string;
  php?: string;
  /** A return to master that has not finished; blocks Git actions that move the checkout. */
  pendingReturn?: { commit: string; rebuildTests: boolean; migrate?: boolean };
  /** Failed path, marker or database checks; every repair pass skips this record. */
  quarantine?: { reason: string; at: string };
}

export type StoredStepStatus = "running" | "done" | "failed" | "skipped";

export interface StoredStep {
  message: string;
  time: string;
  finishedAt?: string;
  status?: StoredStepStatus;
  output?: string;
  detail?: string;
}

export type StoredJobStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export interface StoredJob {
  id: string;
  /** An environment record id or `"source"`; LS Manager's field name. */
  environmentId: string;
  title: string;
  kind?: string;
  status: StoredJobStatus;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  steps: StoredStep[];
  cancelRequested?: boolean;
  cancellable?: boolean;
  interruptible?: boolean;
  error?: string;
  summary?: string;
}

export interface LabServantState {
  version?: number;
  environments: StoredEnvironment[];
  jobs: StoredJob[];
  /** False after a source update stopped part-way. */
  sourceReady?: boolean;
  importedFrom?: { path: string; version: number; at: string };
  /** LS Manager's settings, kept as they were; Labs holds LabServant's own. */
  settings?: unknown;
}

/** What one write changed, so live updates send only those records. */
export interface StoreChange {
  readonly environments?: ReadonlyArray<string>;
  readonly jobs?: ReadonlyArray<string>;
  readonly removedJobs?: ReadonlyArray<string>;
  readonly source?: boolean;
}

const STATE_VERSION = 4;
const MAX_JOBS = 250;
const WRITE_DELAY = "200 millis";
export const INTERRUPTED_JOB_ERROR =
  "T3 Code stopped during this job. Inspect the environment before running another action.";

export class LabServantStoreError extends Schema.TaggedError<LabServantStoreError>()(
  "LabServantStoreError",
  {
    operation: Schema.Literals(["read", "write", "lock"]),
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not ${this.operation} LabServant state at ${this.path}.`;
  }
}

// ── Pure state rules ─────────────────────────────────────────────────────────

/** Version 3 records that still hold a test slot, which may hold the saved master database. */
function assertNoHeldSlots(state: LabServantState) {
  const held = (state.environments as Array<StoredEnvironment & { slot?: unknown }>).filter(
    (env) => env.slot !== undefined && env.slot !== null && env.status !== "removed",
  );
  if (held.length > 0)
    throw new LabServantRefusal({
      reason: "held-test-slot",
      environmentName: held.map((env) => env.name).join(", "),
    });
}

/**
 * Brings LS Manager state older than version 4 up to date in place and returns the
 * version it had. Version 3 stopped storing a branch per environment (unfinished
 * setups keep theirs as `setupBranch`); version 4 drops test slots after checking
 * none is held. Newer versions are refused.
 */
export function migrateState(state: LabServantState): number {
  const from = state.version ?? 1;
  if (from > STATE_VERSION) throw new LabServantRefusal({ reason: "state-too-new" });
  if (from === STATE_VERSION) return from;
  assertNoHeldSlots(state);
  for (const env of state.environments as Array<
    StoredEnvironment & { branch?: string; slot?: unknown }
  >) {
    if (env.branch !== undefined) {
      if (
        env.branch &&
        env.branch !== "master" &&
        !env.setup?.complete &&
        (env.status === "creating" || env.status === "failed")
      )
        env.setupBranch = env.branch;
      delete env.branch;
    }
    delete env.slot;
  }
  state.version = STATE_VERSION;
  return from;
}

const isActive = (job: StoredJob) => job.status === "running" || job.status === "queued";

/**
 * Jobs that were running when the server stopped are failed, never resumed. A started
 * client switch leaves its environment failed; a started source update leaves the source
 * not ready. Native state and imported LS Manager state both go through this.
 */
export function recoverInterruptedJobs(
  state: LabServantState,
  now: string,
  which: (job: StoredJob) => boolean = isActive,
): StoreChange {
  const jobs: string[] = [];
  const environments = new Set<string>();
  let source = false;
  for (const job of state.jobs) {
    if (!which(job)) continue;
    const started = job.steps.length > 0;
    job.status = "failed";
    job.finishedAt = now;
    for (const step of job.steps)
      if (step.status === "running") {
        step.status = "failed";
        step.finishedAt = now;
      }
    job.error = INTERRUPTED_JOB_ERROR;
    jobs.push(job.id);
    const env = state.environments.find((candidate) => candidate.id === job.environmentId);
    const switchingClient = job.kind === "switch-client" || job.title.startsWith("switch-client:");
    if (
      env !== undefined &&
      env.status !== "removed" &&
      (env.status !== "ready" || (switchingClient && started))
    ) {
      env.status = "failed";
      environments.add(env.id);
    }
    const updatingSource = job.kind === "source-update" || job.title === "Update source master";
    if (job.environmentId === "source" && updatingSource && started) {
      state.sourceReady = false;
      source = true;
    }
  }
  // A full recovery also catches records whose job was never saved: a stop between
  // committing a new environment and enqueuing its job leaves it "creating" forever.
  if (which === isActive)
    for (const env of state.environments)
      if (
        (env.status === "creating" || env.status === "removing") &&
        !state.jobs.some((job) => job.environmentId === env.id && isActive(job))
      ) {
        env.status = "failed";
        environments.add(env.id);
      }
  return { jobs, environments: [...environments], ...(source ? { source } : {}) };
}

/** Drops the oldest finished jobs past the limit and returns their ids. */
function pruneJobs(state: LabServantState): ReadonlyArray<string> {
  const excess = state.jobs.length - MAX_JOBS;
  if (excess <= 0) return [];
  const removable = new Set(
    state.jobs
      .filter((job) => !isActive(job))
      .slice(0, excess)
      .map((job) => job.id),
  );
  state.jobs = state.jobs.filter((job) => !removable.has(job.id));
  return [...removable];
}

const emptyState = (): LabServantState => ({
  version: STATE_VERSION,
  environments: [],
  jobs: [],
});

const isoNow = DateTime.now.pipe(Effect.map(DateTime.formatIso));

// ── Service ──────────────────────────────────────────────────────────────────

export class LabServantStore extends Context.Service<
  LabServantStore,
  {
    readonly directory: string;
    /**
     * Takes the state folder's lock and loads and recovers the state, once per server.
     * Later calls return at once.
     */
    readonly acquire: Effect.Effect<void, LabServantRefusal | LabServantStoreError>;
    /** True while LS Manager's own lock names a live LS Manager process. */
    readonly lsManagerRunning: Effect.Effect<boolean>;
    /** The live state; fails `not-configured` before `acquire`. */
    readonly read: Effect.Effect<LabServantState, LabServantRefusal>;
    /** Changes the state in memory; the file is written within 200 ms with any others. */
    readonly update: <A>(
      changed: StoreChange,
      change: (state: LabServantState) => A,
    ) => Effect.Effect<A, LabServantRefusal>;
    /**
     * Changes the state and waits until it is on disk. Use it for intent that must
     * survive a crash before the checkout, `.env` or a database changes. A failed
     * write puts the changed records back as they were.
     */
    readonly commit: <A>(
      changed: StoreChange,
      change: (state: LabServantState) => A,
    ) => Effect.Effect<A, LabServantRefusal | LabServantStoreError>;
    readonly flush: Effect.Effect<void, LabServantStoreError>;
    /** Subscribes now; the stream holds every change after this point. */
    readonly subscribeChanges: Effect.Effect<Stream.Stream<StoreChange>, never, Scope.Scope>;
  }
>()("t3/labservant/LabServantStore") {}

export interface StoreOptions {
  /** LS Manager data folders whose `manager.lock` blocks LabServant. */
  readonly lsManagerDataDirs: ReadonlyArray<string>;
}

const processAlive = (pid: number) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const snapshotRecords = (state: LabServantState, changed: StoreChange) => ({
  environments: new Map(
    (changed.environments ?? []).map((id) => [
      id,
      structuredClone(state.environments.find((env) => env.id === id)),
    ]),
  ),
  jobs: new Map(
    (changed.jobs ?? []).map((id) => [
      id,
      structuredClone(state.jobs.find((job) => job.id === id)),
    ]),
  ),
  top: {
    sourceReady: state.sourceReady,
    importedFrom: structuredClone(state.importedFrom),
  },
});

const restoreInPlace = <T extends { id: string }>(
  list: T[],
  saved: ReadonlyMap<string, T | undefined>,
): T[] => {
  let next = list;
  for (const [id, before] of saved) {
    const current = next.find((item) => item.id === id);
    if (before === undefined) next = next.filter((item) => item.id !== id);
    else if (current === undefined) next = [...next, before];
    else {
      for (const key of Object.keys(current)) delete (current as Record<string, unknown>)[key];
      Object.assign(current, before);
    }
  }
  return next;
};

// The state file keeps LS Manager's indented layout; parsing keeps unknown fields as they are.
const encodeState = (state: LabServantState) => JSON.stringify(state, null, 2);
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeLockRecord = Schema.decodeOption(
  Schema.fromJsonString(Schema.Struct({ pid: Schema.Number })),
);
const encodeLock = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ pid: Schema.Number, startedAt: Schema.String })),
);
const lockOwner = (text: string) =>
  Option.match(decodeLockRecord(text), {
    onNone: () => 0,
    onSome: (record) => record.pid,
  });

const makeWith = Effect.fn("LabServantStore.make")(function* (options: StoreOptions) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const exec = yield* LabServantExec.LabServantExec;
  const scope = yield* Effect.scope;
  const directory = path.join(config.stateDir, "labservant");
  const statePath = path.join(directory, "state.json");
  const lockPath = path.join(directory, "labservant.lock");
  const changes = yield* PubSub.unbounded<StoreChange>();
  const writes = yield* Semaphore.make(1);
  const acquiring = yield* Semaphore.make(1);
  let state: LabServantState | undefined;
  let writeScheduled = false;

  const fail = (operation: "read" | "write" | "lock", target: string) => (cause: unknown) =>
    new LabServantStoreError({ operation, path: target, cause });

  const lsManagerLockAlive = Effect.fn("LabServantStore.lsManagerLockAlive")(function* (
    dataDir: string,
  ) {
    const text = yield* fileSystem
      .readFileString(path.join(dataDir, "manager.lock"))
      .pipe(Effect.orElseSucceed(() => ""));
    const pid = Number(text.trim());
    if (!processAlive(pid) || pid === process.pid) return false;
    const command = yield* exec
      .run(["ps", "-o", "command=", "-p", String(pid)], { cwd: "/" })
      .pipe(Effect.orElseSucceed(() => ""));
    return /bun|ls-manager|server\/index/.test(command);
  });

  const lsManagerRunning = Effect.forEach(options.lsManagerDataDirs, lsManagerLockAlive).pipe(
    Effect.map((alive) => alive.some(Boolean)),
  );

  const writeFile = Effect.fn("LabServantStore.write")(function* () {
    if (state === undefined) return;
    const removedJobs = pruneJobs(state);
    const json = encodeState(state);
    const temporary = `${statePath}.tmp`;
    yield* fileSystem
      .writeFileString(temporary, json, { mode: 0o600 })
      .pipe(
        Effect.andThen(fileSystem.rename(temporary, statePath)),
        Effect.mapError(fail("write", statePath)),
      );
    if (removedJobs.length > 0) yield* PubSub.publish(changes, { removedJobs });
  });

  const flush = writes.withPermits(1)(
    Effect.suspend(() => {
      writeScheduled = false;
      return writeFile();
    }),
  );

  const scheduleWrite = Effect.suspend(() => {
    if (writeScheduled) return Effect.void;
    writeScheduled = true;
    return Effect.sleep(WRITE_DELAY).pipe(
      Effect.andThen(flush),
      Effect.catchTags({
        LabServantStoreError: (error) => Effect.logWarning(error.message, error.cause),
      }),
      Effect.forkIn(scope),
      Effect.asVoid,
    );
  });

  const current = Effect.suspend(() =>
    state === undefined
      ? Effect.fail(new LabServantRefusal({ reason: "not-configured" }))
      : Effect.succeed(state),
  );

  const takeLock = Effect.fn("LabServantStore.takeLock")(function* () {
    const startedAt = yield* isoNow;
    const record = encodeLock({ pid: process.pid, startedAt });
    const created = yield* fileSystem
      .writeFileString(lockPath, record, { flag: "wx", mode: 0o600 })
      .pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
    if (!created) {
      const existing = yield* fileSystem
        .readFileString(lockPath)
        .pipe(Effect.orElseSucceed(() => ""));
      const pid = lockOwner(existing);
      if (pid !== process.pid && processAlive(pid))
        return yield* new LabServantRefusal({ reason: "owned-elsewhere" });
      // The previous owner is gone; its lock is stale.
      yield* fileSystem
        .writeFileString(lockPath, record, { mode: 0o600 })
        .pipe(Effect.mapError(fail("lock", lockPath)));
    }
    yield* Scope.addFinalizer(scope, fileSystem.remove(lockPath).pipe(Effect.ignore));
  });

  const load = Effect.fn("LabServantStore.load")(function* () {
    const read = yield* fileSystem.readFileString(statePath).pipe(
      Effect.asSome,
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeedNone,
      ),
      Effect.mapError(() => new LabServantRefusal({ reason: "state-unreadable" })),
    );
    if (Option.isNone(read)) return emptyState();
    const text = read.value;
    const decoded = yield* decodeJson(text).pipe(
      Effect.mapError(() => new LabServantRefusal({ reason: "state-unreadable" })),
    );
    if (!Predicate.isObject(decoded) || Array.isArray(decoded))
      return yield* new LabServantRefusal({ reason: "state-unreadable" });
    const parsed = decoded as unknown as LabServantState;
    parsed.environments ??= [];
    parsed.jobs ??= [];
    const from = parsed.version ?? 1;
    if (from < STATE_VERSION) {
      yield* Effect.try({
        try: () => assertNoHeldSlots(parsed),
        catch: (error) => error as LabServantRefusal,
      });
      // Keep the file exactly as the older version wrote it, never replacing an earlier backup.
      const base = path.join(directory, `state.v${from}.json`);
      const taken = yield* fileSystem.exists(base).pipe(Effect.orElseSucceed(() => true));
      const backup = taken
        ? path.join(directory, `state.v${from}-${yield* Clock.currentTimeMillis}.json`)
        : base;
      yield* fileSystem
        .writeFileString(backup, text, { flag: "wx", mode: 0o600 })
        .pipe(Effect.mapError(fail("write", backup)));
    }
    yield* Effect.try({
      try: () => migrateState(parsed),
      catch: (error) => error as LabServantRefusal,
    });
    return parsed;
  });

  const acquire = acquiring.withPermits(1)(
    Effect.gen(function* () {
      if (state !== undefined) return;
      yield* fileSystem
        .makeDirectory(directory, { recursive: true, mode: 0o700 })
        .pipe(Effect.mapError(fail("lock", directory)));
      yield* takeLock();
      const loaded = yield* load();
      const recovered = recoverInterruptedJobs(loaded, yield* isoNow);
      state = loaded;
      yield* flush;
      yield* PubSub.publish(changes, recovered);
    }),
  );

  const update = <A>(changed: StoreChange, change: (value: LabServantState) => A) =>
    current.pipe(
      Effect.map(change),
      Effect.tap(() => PubSub.publish(changes, changed)),
      Effect.tap(() => scheduleWrite),
    );

  const commit = <A>(changed: StoreChange, change: (value: LabServantState) => A) =>
    current.pipe(
      Effect.flatMap((value) => {
        const saved = snapshotRecords(value, changed);
        const result = change(value);
        return flush.pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              value.environments = restoreInPlace(value.environments, saved.environments);
              value.jobs = restoreInPlace(value.jobs, saved.jobs);
              if (saved.top.sourceReady === undefined) delete value.sourceReady;
              else value.sourceReady = saved.top.sourceReady;
              if (saved.top.importedFrom === undefined) delete value.importedFrom;
              else value.importedFrom = saved.top.importedFrom;
            }),
          ),
          Effect.tap(() => PubSub.publish(changes, changed)),
          Effect.as(result),
        );
      }),
    );

  yield* Scope.addFinalizer(scope, flush.pipe(Effect.ignore));

  return LabServantStore.of({
    directory,
    acquire,
    lsManagerRunning,
    read: current,
    update,
    commit,
    flush,
    subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
  });
});

const defaultLsManagerDataDirs = (home = NodeOS.homedir()) => [
  `${home}/Library/Application Support/LS Manager`,
  `${home}/Library/Application Support/LS Manager Projects`,
];

export const layerWith = (options: StoreOptions) =>
  Layer.effect(LabServantStore, makeWith(options));

export const layer = layerWith({ lsManagerDataDirs: defaultLsManagerDataDirs() });
