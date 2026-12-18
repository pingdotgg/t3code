// oxlint-disable effecttsgo/node-builtin-import -- shipments, logs and outputs are files on this host.
/**
 * WorktreeForks - runs agents' heavy commands in throwaway Modal copies of their worktree, on a
 * self-hosted server with its own Modal token in worktree-forks.json. A failure before the command's
 * banner lets the caller run it itself (exit 75); after it, a lost copy is exit 70.
 *
 * @module WorktreeForks
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  type FleetForkBatch,
  type FleetForkCancelInput,
  type FleetForkJobState,
  type FleetForkRunInput,
  type FleetForkStatusInput,
  OrchestratorMcpFailure,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import { ServerConfig } from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { e2bMissingSnapshotFiles, othersOf } from "../environmentControl/ForkMachines.ts";
import {
  hasRoomNow,
  makeSlots,
  NO_ROOM_RETRY,
  withSharedRoom,
} from "../environmentControl/forkSlots.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { type ForkExecRequest, portableEnvironment } from "./forkExecProtocol.ts";
import { makeE2bForkSandboxes } from "./e2bForkSandboxes.ts";
import { makeLocalAdmission, readPressureFor, type ReadPressure } from "./localFirst.ts";
import { makeModalForkSandboxes } from "./modalForkSandboxes.ts";
import { type Bases, type ForkBase, makeBases } from "./worktreeForkBases.ts";
import {
  COPY_PURPOSE,
  type ForkPlatform,
  type ForkSandboxes,
  platformLabel,
  readWorktreeForksConfig,
  SandboxesBusy,
  type SandboxSize,
  type WorktreeForksHost,
} from "./worktreeForksConfig.ts";
import {
  makeUploadCache,
  memoryScratchRoot,
  type Upload,
  type UploadFailed,
} from "./worktreeForkCache.ts";
import {
  applyArgv,
  type Checkout,
  type CheckoutRefused,
  inputsTooLarge,
  inputUploads,
  inspectCheckout,
  sandboxEnvironment,
  type Shipment,
  shipState,
} from "./worktreeForkShip.ts";
import {
  type BatchRecord,
  claimCopyBack,
  type JobRecord,
  jobDir,
  jobsRoot,
  readBatch,
  readJobs,
  removeJobDir,
  writeBatch,
  writeJob,
} from "./worktreeForkJobs.ts";
import { placeOutputs, refusedPath } from "./worktreeForkPaths.ts";
import { type CopySizes, KILLED, makeCopySizes } from "./worktreeForkSizes.ts";

/** Time a copy keeps beyond its job's timeout for applying, services and outputs. */
const SETUP_MS = 20 * 60_000;
const SERVICES_TIMEOUT_MS = 10 * 60_000;
const STEP_TIMEOUT_MS = 10 * 60_000;
const FINISHED_BATCH_TTL_MS = 6 * 3_600_000;
const RESULTS_TTL_MS = 24 * 3_600_000;
const MAX_RUNNING_BATCHES_PER_OWNER = 4;
const TAIL_CHARS = 4_000;
const ARCHIVE = "/tmp/t3-state.tar";
const inputArchive = (index: number) => `/tmp/t3-inputs-${index}.tgz`;
const OUTPUTS = "/tmp/t3-outputs.tgz";
/** Where a copy keeps its command's output and exit code. */
const JOB_FILES = "/tmp/t3-job";
/**
 * How long a restarted server waits for an adopted `t3 fork-exec` caller to re-attach, which
 * retries for ten minutes, and keeps a finished job's outcome for it.
 */
const ATTACH_WINDOW_MS = 11 * 60_000;

export type OutputSink = (stream: "stdout" | "stderr", text: string) => void;

export interface ExecObserver {
  /** The command is about to run, so the caller may print its banner. Called at most once. */
  readonly started: (jobId: string) => Effect.Effect<void>;
  readonly output: OutputSink;
}

/** A job's observer inside this module, which may also hear its result before its copy ends. */
interface JobObserver extends ExecObserver {
  readonly exited?: (exited: Exited) => Effect.Effect<void>;
}

export type ExecOutcome =
  | {
      readonly _tag: "Exited";
      readonly exitCode: number;
      readonly timedOut: boolean;
      readonly durationMs: number;
    }
  /** Nothing of the command ran: the caller may run it itself. */
  | { readonly _tag: "NotStarted"; readonly message: string }
  /** This host kept the command for the caller to run itself, which is no failure to report. */
  | { readonly _tag: "Local" }
  /** Nothing of the command ran, and the caller must not run it itself. */
  | { readonly _tag: "Refused"; readonly message: string }
  /** The command started and its copy was lost: it may have run partly. */
  | { readonly _tag: "Lost"; readonly message: string };

export class WorktreeForks extends Context.Service<
  WorktreeForks,
  {
    /** This host runs its own copies. Transports keep their old path when false. */
    readonly enabled: boolean;
    /** The bun shim's settings, or null when this host has none. */
    readonly bunShim: WorktreeForksHost["bunShim"];
    /** One command for `t3 fork-exec`. Interrupting it ends its copy. */
    readonly exec: (request: ForkExecRequest, observer: ExecObserver) => Effect.Effect<ExecOutcome>;
    /**
     * Joins a `t3 fork-exec` job a previous run started, sending its output past what the caller
     * has `seen`, then its outcome; null when this run has no such job. Interrupting it ends the
     * copy, as a caller going away does.
     */
    readonly attach: (
      jobId: string,
      seen: { readonly stdout: number; readonly stderr: number },
      output: OutputSink,
    ) => Effect.Effect<ExecOutcome | null>;
    /**
     * This server is shutting down: a job interrupted from now on keeps its copy and record for
     * the next run to adopt, instead of ending.
     */
    readonly pause: Effect.Effect<void>;
    /** Starts a batch for `owner` and answers at once with every job queued. */
    readonly run: (
      owner: ThreadId,
      input: FleetForkRunInput,
    ) => Effect.Effect<FleetForkBatch, OrchestratorMcpFailure>;
    readonly status: (
      owner: ThreadId,
      input: FleetForkStatusInput,
    ) => Effect.Effect<FleetForkBatch, OrchestratorMcpFailure>;
    /** Ends the batch's named jobs, or all of them; a job already finished stays as it ended. */
    readonly cancel: (
      owner: ThreadId,
      input: FleetForkCancelInput,
    ) => Effect.Effect<FleetForkBatch, OrchestratorMcpFailure>;
  }
>()("t3/home/WorktreeForks") {}

/**
 * Nothing of the command ran. `reason` is what the caller is told; when a repository's service
 * failed it carries that service's last 2,000 characters of output, since the agent that asked
 * needs them to see why, as with DeviceBootError's diagnostics.
 */
class NotStarted extends Schema.TaggedError<NotStarted>()("NotStarted", {
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
  /** The platform had no room for the copy for now, which created nothing, so starting it may be retried. */
  busy: Schema.optional(Schema.Boolean),
}) {
  override get message(): string {
    return this.reason;
  }
}

/** The command started and its copy stopped answering. */
class Lost extends Schema.TaggedError<Lost>()("Lost", {
  provider: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Its ${this.provider} sandbox stopped answering.`;
  }
}

const isBusy = Schema.is(SandboxesBusy);

const SHIM_ROOM_WAIT = Duration.seconds(60);
const ROOM_WAIT = Duration.minutes(30);

/** A call to this host's own disk or sandbox platform that is logged or swallowed, never matched on. */
class ForkHostCallError extends Schema.TaggedError<ForkHostCallError>()("ForkHostCallError", {
  operation: Schema.Literals([
    "read usage",
    "save batch",
    "copy outputs back",
    "list sandboxes",
    "count sandboxes",
    "end sandbox",
    "prune images",
  ]),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Could not ${this.operation}.`;
  }
}

const notStarted = (error: { readonly message: string }) =>
  new NotStarted({ reason: error.message, cause: error });

/**
 * Which path sent a job: the bun shim, a `light` command (typecheck, hook check, regen), another
 * `t3 fork-exec` call, or t3_fork_run.
 */
type ForkCaller = "bun-shim" | "light" | "fork-exec" | "fork-run";

/** Callers that run here while the host is calm and take a copy only when it is busy. */
const isLocalFirst = (caller: ForkCaller) => caller === "bun-shim" || caller === "light";

export const laneForUnnamedJob = <L extends { readonly startsNow: boolean }>(
  lanes: readonly [L, ...Array<L>],
): L => lanes.find((lane) => lane.startsNow) ?? lanes[0];

/** An unknown value is `fork-exec`, so callers and servers of different versions still work together. */
const callerOf = (request: ForkExecRequest): ForkCaller => {
  const named = request.environment.T3CODE_FORK_CALLER;
  return named === "bun-shim" || named === "light" ? named : "fork-exec";
};

/** The command on one log line, with the value of every `NAME=value` word left out. */
const commandSummary = (command: string) => {
  const summary = command
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(^| )([A-Za-z_]\w*)=('[^']*'|"[^"]*"|\S*)/g, "$1$2=…");
  return summary.length <= 160 ? summary : `${summary.slice(0, 159)}…`;
};

/** One configured platform's port, and the bases and uploads kept on it. */
interface Lane {
  readonly kind: ForkPlatform["kind"];
  readonly sandboxes: ForkSandboxes;
  /** The account's running sandboxes that are not this host's copies; null where copies share no limit. */
  readonly othersRunning: Effect.Effect<number, ForkHostCallError> | null;
  readonly bases: Bases;
  readonly cache: Effect.Success<ReturnType<typeof makeUploadCache>>;
  /** Where each copy is billed for its own size; null where every copy has one size. */
  readonly sizes: CopySizes | null;
}

interface CopyJob {
  readonly id: string;
  readonly lane: Lane;
  readonly caller: ForkCaller;
  readonly command: string;
  readonly cwd: string;
  /** Already mapped for the copy. */
  readonly environment: Readonly<Record<string, string>>;
  readonly size: SandboxSize;
  readonly timeoutMs: number;
  /** Host paths for the copy to unpack at the same paths, each its own archive. */
  readonly inputs: ReadonlyArray<Upload>;
  /**
   * Paths under `root` in the copy that come back under `into` here, through `archive`. With
   * `place`, `into` only stages them, and each then replaces its own host path (placeOutputs).
   */
  readonly outputs: JobRecord["outputs"];
  readonly batch: JobRecord["batch"];
  readonly logs: JobRecord["logs"];
  readonly before?: JobRecord["before"];
}

/** A checkout's state shipped against the base its copies boot from. */
interface Target {
  readonly shipment: Shipment;
  readonly base: ForkBase;
}

/** Where one batch job runs: its directory as the copy sees it, and its checkout's target. */
interface JobTarget {
  readonly cwd: string;
  readonly target: Deferred.Deferred<Target, NotStarted>;
}

interface Exited {
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly copiedTo?: string;
  readonly outputsProblem?: string;
}

/**
 * Moves the copy's checkout to the worktree's own path, so pwd, git and stack traces all agree,
 * and leaves the base's path as a symlink to it. A bind mount would also show the path, but Linux
 * refuses rename(2) across mount points, so a test moving a file into /tmp failed with EXDEV.
 */
const PLACE_SCRIPT = `mkdir -p "$(dirname "$1")" && mv "$2" "$1" && ln -s "$1" "$2"`;

/** Unpacks each input's archive at its host path, once the checkout sits at its own. */
const INPUTS_SCRIPT = `for archive in "$@"; do tar -xzf "$archive" --no-same-owner -C / || exit; done`;

/**
 * Starts the command detached from the exec that launches it, with output and exit code in files of
 * the copy, so a restarted server can follow it (FOLLOW_SCRIPT). It runs as a child subreaper:
 * Modal's agent is PID 1 in a copy and never reaps, so a killed orphan stayed a zombie that still
 * answered kill(pid, 0). Its code is the command's, or 128 plus the signal.
 */
const LAUNCH_SCRIPT = `import ctypes, os, subprocess, sys
d = "${JOB_FILES}"
os.makedirs(d)
out, err = open(d + "/stdout", "wb"), open(d + "/stderr", "wb")
if os.fork():
    os._exit(0)
os.setsid()
os.dup2(os.open(os.devnull, os.O_RDONLY), 0)
os.dup2(out.fileno(), 1)
os.dup2(err.fileno(), 2)
ctypes.CDLL(None).prctl(36, 1, 0, 0, 0)
child = subprocess.Popen(sys.argv[2:])
while True:
    pid, status = os.wait()
    if pid == child.pid:
        code = os.waitstatus_to_exitcode(status)
        break
with open(d + "/exit.part", "w") as f:
    f.write(str(code if code >= 0 else 128 - code))
os.rename(d + "/exit.part", d + "/exit")`;

/** Exits 0 once the launched command has exited. */
const EXITED_SCRIPT = `test -e ${JOB_FILES}/exit`;

/** Streams the launched command's output from its start, then exits with its code. */
const FOLLOW_SCRIPT = `import os, sys, time
d = "${JOB_FILES}"
streams = [(open(d + "/stdout", "rb", 0), sys.stdout.buffer), (open(d + "/stderr", "rb", 0), sys.stderr.buffer)]
while True:
    done = os.path.exists(d + "/exit")
    moved = False
    for source, sink in streams:
        chunk = source.read(65536)
        if chunk:
            sink.write(chunk)
            sink.flush()
            moved = True
    if done and not moved:
        sys.exit(int(open(d + "/exit").read()))
    if not moved:
        time.sleep(0.2)`;

/**
 * Runs each service command to its end, as a chat's copy does; one that leaves a daemon behind
 * must not hold the exec's output open, so output goes to a log whose tail explains a failure.
 */
const SERVICES_SCRIPT = `for service in "$@"; do
  bash -lc "$service" >> /tmp/t3-services.log 2>&1 < /dev/null || { code=$?; tail -c 2000 /tmp/t3-services.log; exit "$code"; }
done`;

/** Packs $3... (relative to $1) into one archive under $2 bytes; names missing ones on stdout. */
const OUTPUTS_SCRIPT = `cd "$1" && max=$2 && shift 2 && : > /tmp/t3-outputs.list
for path in "$@"; do
  if [ -e "$path" ]; then printf '%s\\0' "$path" >> /tmp/t3-outputs.list; else printf '%s\\0' "$path"; fi
done
tar -czf ${OUTPUTS} --null -T /tmp/t3-outputs.list 2>/dev/null || exit 3
size=$(wc -c < ${OUTPUTS})
[ "$size" -le "$max" ] || { echo "$size" >&2; exit 4; }`;

const sum = (numbers: ReadonlyArray<number>) => numbers.reduce((total, n) => total + n, 0);

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

const unfinished = (job: FleetForkJobState) => job.state === "queued" || job.state === "running";

interface Batch {
  readonly id: string;
  readonly owner: ThreadId;
  readonly jobs: Array<FleetForkJobState>;
  readonly cancels: ReadonlyArray<Deferred.Deferred<void>>;
  readonly done: Deferred.Deferred<void>;
  readonly resultsDir: string;
  finishedAt: number | null;
}

/** Keeps the batch on disk, so t3_fork_status answers across a restart. */
const saveBatch = (batch: Batch) =>
  Effect.try({
    try: () =>
      writeBatch(batch.resultsDir, {
        owner: batch.owner,
        jobs: batch.jobs,
        finishedAt: batch.finishedAt,
      } satisfies BatchRecord),
    catch: (cause) => new ForkHostCallError({ operation: "save batch", cause }),
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("worktree fork batch could not be saved", { batch: batch.id, cause }),
    ),
  );

/** Records a job's next state. Exited, failed and cancelled are final. */
const setJob = (batch: Batch, next: FleetForkJobState) =>
  Effect.suspend(() => {
    if (!unfinished(batch.jobs[next.index]!)) return Effect.void;
    batch.jobs[next.index] = next;
    return saveBatch(batch);
  });

/** The last bytes of a log, as a job's tail. */
const tailOf = (path: string) => {
  try {
    const fd = NodeFS.openSync(path, "r");
    try {
      const size = NodeFS.fstatSync(fd).size;
      const tail = Buffer.alloc(Math.min(size, TAIL_CHARS));
      NodeFS.readSync(fd, tail, 0, tail.length, size - tail.length);
      return tail.toString("utf8");
    } finally {
      NodeFS.closeSync(fd);
    }
  } catch {
    return "";
  }
};

/** A batch job's final state once its command exited, with its logs in `dir`. */
const exitedJob = (index: number, exited: Exited, dir: string): FleetForkJobState => ({
  index,
  state: "exited",
  ...exited,
  stdoutTail: tailOf(NodePath.join(dir, "stdout.log")),
  stderrTail: tailOf(NodePath.join(dir, "stderr.log")),
  logsUri: `${dir}/`,
});

const readLog = (path: string) => {
  try {
    return NodeFS.readFileSync(path);
  } catch {
    return Buffer.alloc(0);
  }
};

/** A `t3 fork-exec` job this run adopted, kept for its caller to re-attach. */
interface Adopted {
  readonly logs: string;
  readonly before: NonNullable<JobRecord["before"]>;
  readonly listeners: Set<OutputSink>;
  readonly outcome: Deferred.Deferred<ExecOutcome>;
  readonly cancel: Deferred.Deferred<void>;
  attached: boolean;
}

const view = (batch: Batch): FleetForkBatch => ({
  batchId: batch.id,
  state: batch.finishedAt === null ? "running" : "finished",
  jobs: [...batch.jobs],
});

const disabled = WorktreeForks.of({
  enabled: false,
  bunShim: null,
  exec: Effect.fn("WorktreeForks.exec")(function () {
    return Effect.succeed({
      _tag: "NotStarted",
      message: "This host has no worktree forks set up.",
    });
  }),
  attach: Effect.fn("WorktreeForks.attach")(function () {
    return Effect.succeed(null);
  }),
  pause: Effect.void,
  run: Effect.fn("WorktreeForks.run")(function () {
    return Effect.fail(failure("environment_unavailable", "This host has no worktree forks."));
  }),
  status: Effect.fn("WorktreeForks.status")(function () {
    return Effect.fail(failure("environment_unavailable", "This host has no worktree forks."));
  }),
  cancel: Effect.fn("WorktreeForks.cancel")(function () {
    return Effect.fail(failure("environment_unavailable", "This host has no worktree forks."));
  }),
});

/** The service over `host`'s configuration and each configured platform's port. */
export const make = Effect.fn("WorktreeForks.make")(function* (
  host: WorktreeForksHost,
  sandboxesOf: (platform: ForkPlatform) => ForkSandboxes,
  readPressure?: ReadPressure,
) {
  const { stateDir, baseDir: t3Home } = yield* ServerConfig;
  const hostTag = (yield* (yield* ServerEnvironment.ServerEnvironment).getDescriptor).environmentId;
  const hostHome = yield* HostProcess.HomeDirectory;
  const hostPlatform = yield* HostProcess.Platform;
  const memoryRoot = memoryScratchRoot(hostPlatform, yield* HostProcess.UserId, stateDir);
  const serverEnvironment = yield* HostProcess.Environment;
  const runner = yield* ProcessRunner.ProcessRunner;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const scope = yield* Effect.scope;
  // Batch and adopted jobs run in a scope that closes only once `closing` is set, so a server
  // shutting down leaves their copies and records for the next run instead of ending them. A
  // killed server never gets here, and its records stay just the same.
  const jobsScope = Scope.makeUnsafe();
  let closing = false;
  yield* Effect.addFinalizer((exit) =>
    Effect.sync(() => (closing = true)).pipe(Effect.andThen(Scope.close(jobsScope, exit))),
  );
  const slots = makeSlots(host.maxConcurrent);
  /**
   * This host's E2B copies, held from before their start until they end. Its size is the room every
   * other running sandbox on the account leaves, so a copy starting now is counted once, by its slot,
   * however the account's listing lags.
   */
  const e2bSlots = makeSlots(Math.min(host.maxConcurrent, Math.max(0, host.e2bRoom)));
  /** Job tags whose sandboxes are this run's to keep; the sweep ends every other one. */
  const live = new Set<string>();
  /** Jobs with a record on disk, which a shutdown leaves running for the next run. */
  const recorded = new Set<string>();
  const adopted = new Map<string, Adopted>();
  const lanes = new Map<ForkPlatform["kind"], Lane>();
  for (const platform of host.platforms) {
    const sandboxes = sandboxesOf(platform);
    const { accountRunning } = sandboxes;
    lanes.set(platform.kind, {
      kind: platform.kind,
      sandboxes,
      // Every job waiting for room asks; one listing answers all of them for a few seconds.
      othersRunning:
        accountRunning === null
          ? null
          : yield* Effect.cachedWithTTL(
              Effect.tryPromise({
                try: accountRunning,
                catch: (cause) => new ForkHostCallError({ operation: "count sandboxes", cause }),
              }).pipe(Effect.map((running) => othersOf(hostTag, running, COPY_PURPOSE))),
              "10 seconds",
            ),
      bases: yield* makeBases(host, platform, sandboxes, hostTag, live),
      cache: yield* makeUploadCache(platform, sandboxes, stateDir, memoryRoot),
      sizes:
        sandboxes.sizing === null
          ? null
          : makeCopySizes(
              NodePath.join(stateDir, "worktree-forks", `copy-sizes.${platform.kind}.json`),
              sandboxes.sizing,
            ),
    });
  }
  const defaultLane = lanes.get(host.platforms[0].kind)!;
  const localAdmission =
    host.localFirst === null
      ? null
      : makeLocalAdmission(host.localFirst, readPressure ?? readPressureFor(hostPlatform));
  const e2bRoomLeft = (others: number) =>
    Math.min(host.maxConcurrent, Math.max(0, host.e2bRoom - others));
  /**
   * Runs `effect` once the lane's copy fits: at once where copies share no limit, else in its turn
   * for an E2B slot. The wait is bounded, so a local-first caller, which can run its command here,
   * gives up quickly and a job that can only run in a copy waits much longer.
   */
  const withRoom = <A, E, R>(lane: Lane, caller: ForkCaller, effect: Effect.Effect<A, E, R>) =>
    withSharedRoom(e2bSlots, e2bRoomLeft, lane.othersRunning ?? Effect.succeed(null), effect, {
      after: isLocalFirst(caller) ? SHIM_ROOM_WAIT : ROOM_WAIT,
      fail: new NotStarted({
        reason: `${platformLabel(lane.kind)} has no room for another copy right now.`,
      }),
    });
  const laneList: readonly [Lane, ...Array<Lane>] = [
    defaultLane,
    ...[...lanes.values()].filter((lane) => lane !== defaultLane),
  ];
  const unnamedLane = Effect.fn("WorktreeForks.unnamedLane")(function* (checkout: Checkout) {
    const candidates = yield* Effect.forEach(laneList, (lane) =>
      Effect.gen(function* () {
        const hasRoom = yield* hasRoomNow(
          e2bSlots,
          e2bRoomLeft,
          lane.othersRunning ?? Effect.succeed(null),
        );
        const startsNow =
          hasRoom && (lane === defaultLane || (yield* lane.bases.hasBase(checkout)));
        return { lane, startsNow };
      }),
    );
    return laneForUnnamedJob(candidates).lane;
  });
  /** What a copy already running holds in the pool, however full it is. */
  const holdRoom = <A, E, R>(lane: Lane, effect: Effect.Effect<A, E, R>) =>
    lane.othersRunning === null ? effect : e2bSlots.withSlotNow(effect);
  /** A record from before records named their platform ran on the host's only one. */
  const kindOf = (record: JobRecord) => record.platform ?? defaultLane.kind;
  const batches = new Map<string, Batch>();
  const scratchRoot = NodePath.join(stateDir, "worktree-forks", "tmp");
  const resultsRoot = NodePath.join(stateDir, "fork-results");
  const jobsDir = jobsRoot(stateDir);
  yield* Effect.sync(() => {
    for (const root of [scratchRoot, memoryRoot])
      if (root !== null) NodeFS.rmSync(root, { recursive: true, force: true });
  });

  /** A job cut short by this server shutting down, which the next run adopts. */
  const paused = (exit: Exit.Exit<unknown, unknown>) => closing && Exit.hasInterrupts(exit);
  const endSandbox = (
    lane: Lane,
    jobId: string,
    sandboxId: string,
    exit: Exit.Exit<unknown, unknown>,
  ) =>
    paused(exit) && recorded.has(jobId)
      ? Effect.void
      : Effect.promise(() => lane.sandboxes.terminate(sandboxId).catch(() => undefined)).pipe(
          Effect.ensuring(Effect.sync(() => live.delete(jobId))),
        );
  /** Ends a job's record once the job has ended, so no later run adopts it. */
  const endRecord = (jobId: string, exit: Exit.Exit<unknown, unknown> = Exit.void) =>
    Effect.sync(() => {
      if (paused(exit)) return;
      recorded.delete(jobId);
      removeJobDir(jobsDir, jobId);
    });

  /** Fails as "the copy could not <what>", so nothing of the command ran. */
  const couldNot = (what: string) => (cause: unknown) =>
    new NotStarted({ reason: `The copy could not ${what}.`, cause });
  const placeFailure =
    (what: string) =>
    <A, R>(placing: Effect.Effect<A, CheckoutRefused | UploadFailed, R>) =>
      placing.pipe(
        Effect.catchTags({
          CheckoutRefused: (error) => Effect.fail(notStarted(error)),
          UploadFailed: (error) => Effect.fail(couldNot(what)(error.cause)),
        }),
      );

  // Steps of one job, inside its prepare or outputs span.
  const step = Effect.fnUntraced(function* (
    lane: Lane,
    sandboxId: string,
    argv: ReadonlyArray<string>,
    what: string,
    options: {
      readonly env?: Readonly<Record<string, string>>;
      readonly workdir?: string;
      readonly timeoutMs?: number;
    } = {},
  ) {
    return yield* Effect.tryPromise({
      try: () => lane.sandboxes.exec(sandboxId, argv, { timeoutMs: STEP_TIMEOUT_MS, ...options }),
      catch: couldNot(what),
    });
  });
  const stepSucceeds: typeof step = Effect.fnUntraced(
    function* (lane, sandboxId, argv, what, options) {
      const result = yield* step(lane, sandboxId, argv, what, options);
      if (result.exitCode !== 0)
        return yield* couldNot(what)(
          new Error(
            `exited ${result.exitCode}: ${`${result.stdout}${result.stderr}`.slice(-2000)}`,
          ),
        );
      return result;
    },
  );

  const inspect = (cwd: string) =>
    inspectCheckout(cwd, host.repositories).pipe(
      Effect.mapError(notStarted),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
    );
  /**
   * The checkout's state as the job is sent, packed now unless the cache holds it, for as long as
   * the scope lasts.
   */
  const ship = (lane: Lane, checkout: Checkout, base: ForkBase) =>
    shipState(checkout, base.sha).pipe(
      Effect.tap((shipment) => lane.cache.prepack(shipment.state)),
      Effect.mapError(notStarted),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
    );

  /** Everything before the command: any failure here means nothing of it ran. */
  const prepare = Effect.fn("WorktreeForks.prepare")(function* (
    job: CopyJob,
    shipment: Shipment,
    imageId: string,
  ) {
    const { checkout } = shipment;
    const { lane } = job;
    const sandboxId = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => {
          live.add(job.id);
          return lane.sandboxes.createCopy({
            imageId,
            size: job.size,
            lifetimeMs: job.timeoutMs + SETUP_MS,
            tags: { purpose: COPY_PURPOSE, host: hostTag, job: job.id },
          });
        },
        catch: (cause) =>
          new NotStarted({
            reason: `${platformLabel(lane.kind)} could not start a copy.`,
            cause,
            ...(isBusy(cause) ? { busy: true } : {}),
          }),
      }).pipe(
        Effect.tapError(({ cause }) =>
          e2bMissingSnapshotFiles(cause) ? lane.bases.invalidate(checkout, imageId) : Effect.void,
        ),
      ),
      (id, exit) => endSandbox(lane, job.id, id, exit),
    ).pipe(Effect.onError(() => Effect.sync(() => live.delete(job.id))));
    const state = yield* lane.cache
      .place(sandboxId, shipment.state, ARCHIVE)
      .pipe(placeFailure("receive this worktree's state"));
    yield* stepSucceeds(
      lane,
      sandboxId,
      applyArgv(shipment, state.path),
      "apply this worktree's state",
      { env: job.environment },
    );
    yield* stepSucceeds(
      lane,
      sandboxId,
      ["sh", "-c", PLACE_SCRIPT, "t3-place", checkout.root, checkout.repository.workDir],
      "move its checkout to this worktree's path",
    );
    const inputs = yield* Effect.forEach(job.inputs, (input, index) =>
      lane.cache
        .place(sandboxId, input, inputArchive(index))
        .pipe(placeFailure("receive the command's inputs")),
    );
    if (inputs.length > 0) {
      const tooLarge = inputsTooLarge(inputs.map((input) => input.bytes));
      if (tooLarge !== null) return yield* notStarted(tooLarge);
      yield* stepSucceeds(
        lane,
        sandboxId,
        ["sh", "-c", INPUTS_SCRIPT, "t3-inputs", ...inputs.map((input) => input.path)],
        "unpack the command's inputs",
      );
    }
    if (checkout.repository.services.length > 0) {
      const services = yield* step(
        lane,
        sandboxId,
        ["sh", "-c", SERVICES_SCRIPT, "t3-services", ...checkout.repository.services],
        "start this repository's services",
        { env: job.environment, workdir: checkout.root, timeoutMs: SERVICES_TIMEOUT_MS },
      );
      if (services.exitCode !== 0)
        return yield* new NotStarted({
          reason: `A service of this repository exited ${services.exitCode} in the copy:\n${services.stdout.slice(-2000)}`,
        });
    }
    return {
      sandboxId,
      shippedBytes: state.bytes,
      inputBytes: inputs.length === 0 ? undefined : sum(inputs.map((input) => input.bytes)),
      // What this host sent, which the upload cache keeps to one per content.
      uploadedBytes: state.uploadedBytes + sum(inputs.map((input) => input.uploadedBytes)),
    };
  });

  /** Brings listed outputs back under `into`. Never fails: a problem is reported instead. */
  const collectOutputs = Effect.fn("WorktreeForks.collectOutputs")(function* (
    lane: Lane,
    jobId: string,
    sandboxId: string,
    outputs: NonNullable<CopyJob["outputs"]>,
  ) {
    const packed = yield* step(
      lane,
      sandboxId,
      [
        "sh",
        "-c",
        OUTPUTS_SCRIPT,
        "t3-outputs",
        outputs.root,
        String(host.maxCopyBackBytes),
        ...outputs.paths,
      ],
      "pack its outputs",
    ).pipe(Effect.option);
    if (Option.isNone(packed)) return { outputsProblem: "Packing the outputs failed." };
    const { exitCode, stdout, stderr } = packed.value;
    if (exitCode === 4)
      return {
        outputsProblem: `The outputs are ${Math.ceil(Number(stderr.trim()) / 1048576)} MiB compressed, over the ${Math.floor(host.maxCopyBackBytes / 1048576)} MiB copy-back limit.`,
      };
    if (exitCode !== 0) return { outputsProblem: "Packing the outputs failed." };
    const local = outputs.archive;
    const download = yield* Effect.tryPromise({
      try: () => lane.sandboxes.download(sandboxId, OUTPUTS, local),
      catch: (cause) => new ForkHostCallError({ operation: "copy outputs back", cause }),
    }).pipe(Effect.option);
    if (Option.isNone(download)) {
      yield* Effect.sync(() => NodeFS.rmSync(local, { force: true }));
      return { outputsProblem: "Copying the outputs back failed." };
    }
    // Claimed only once the outputs are here, so a run killed mid-download leaves them in the copy
    // for the run that adopts it, and still only one ever writes them to this host.
    if (!claimCopyBack(jobsDir, jobId)) {
      yield* Effect.sync(() => NodeFS.rmSync(local, { force: true }));
      return {
        outputsProblem:
          "T3 Code restarted while the outputs were coming back, so they were not copied again.",
      };
    }
    const unpacked = yield* Effect.sync(() =>
      NodeFS.mkdirSync(outputs.into, { recursive: true }),
    ).pipe(
      Effect.andThen(runner.run({ command: "tar", args: ["-xzf", local, "-C", outputs.into] })),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(local, { force: true }))),
      Effect.option,
    );
    if (Option.isNone(unpacked) || Number(unpacked.value.code) !== 0)
      return { outputsProblem: "Copying the outputs back failed." };
    if (outputs.place) {
      const placed = yield* Effect.try({
        try: () => placeOutputs(outputs.into, outputs.paths, NodeCrypto.randomUUID()),
        catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
      }).pipe(Effect.result);
      if (Result.isFailure(placed)) return { outputsProblem: placed.failure };
    }
    const missing = stdout.split("\0").filter((path) => path !== "");
    return {
      copiedTo: outputs.into,
      ...(missing.length === 0 ? {} : { outputsProblem: `Not found: ${missing.join(", ")}.` }),
    };
  });

  /**
   * Starts the command and records the job, so a run that follows a restart adopts it. A failure
   * here leaves the caller to run the command, and the copy ends with whatever it started.
   */
  const launch = Effect.fn("WorktreeForks.launch")(function* (
    sandboxId: string,
    job: CopyJob,
    repository: string,
  ) {
    yield* stepSucceeds(
      job.lane,
      sandboxId,
      ["python3", "-c", LAUNCH_SCRIPT, "t3-launch", "bash", "-lc", job.command],
      "start the command",
      { env: job.environment, workdir: job.cwd },
    );
    const record: JobRecord = {
      id: job.id,
      sandboxId,
      platform: job.lane.kind,
      caller: job.caller,
      command: job.command,
      cwd: job.cwd,
      repository,
      size: { cpu: job.size.cpu, memoryMiB: job.size.memoryMiB },
      batch: job.batch,
      startedAt: yield* Clock.currentTimeMillis,
      timeoutMs: job.timeoutMs,
      outputs: job.outputs,
      logs: job.logs,
      ...(job.before === undefined ? {} : { before: job.before }),
    };
    yield* Effect.acquireRelease(
      Effect.try({
        try: () => {
          writeJob(jobsDir, record);
          recorded.add(record.id);
        },
        catch: couldNot("record its job"),
      }),
      (_, exit) => endRecord(record.id, exit),
    );
    return record;
  });

  /**
   * From the launch on, in the run that launched the command or one that adopted it: follows it to
   * its end and brings its outputs back, never twice. Any failure here means it may have partly run.
   */
  const finish = Effect.fn("WorktreeForks.finish")(function* (
    lane: Lane,
    record: JobRecord,
    output: OutputSink,
  ) {
    const left = Math.max(
      0,
      record.startedAt + record.timeoutMs - (yield* Clock.currentTimeMillis),
    );
    // At the deadline the command times out unless it has already exited, as one may have while
    // the server was down, or while its output replays to a run that adopted it.
    const deadline = Effect.sleep(Duration.millis(left)).pipe(
      Effect.andThen(
        step(
          lane,
          record.sandboxId,
          ["sh", "-c", EXITED_SCRIPT, "t3-exited"],
          "check its command",
        ).pipe(
          Effect.map((result) => result.exitCode === 0),
          Effect.orElseSucceed(() => false),
        ),
      ),
      Effect.flatMap((exited) => (exited ? Effect.never : Effect.succeed(Option.none<number>()))),
    );
    // Host-side, since Modal counts an exec's timeout in whole seconds; its own is a backstop.
    const exitCode = yield* Effect.raceFirst(
      Effect.tryPromise({
        try: () =>
          lane.sandboxes.execStream(
            record.sandboxId,
            ["python3", "-c", FOLLOW_SCRIPT, "t3-follow"],
            { timeoutMs: left + 60_000, onOutput: output },
          ),
        catch: (cause) => new Lost({ provider: platformLabel(lane.kind), cause }),
      }).pipe(Effect.asSome),
      deadline,
    );
    const durationMs = (yield* Clock.currentTimeMillis) - record.startedAt;
    if (Option.isNone(exitCode))
      return { exitCode: 124, timedOut: true, durationMs } satisfies Exited;
    const outputs =
      record.outputs === null
        ? {}
        : yield* collectOutputs(lane, record.id, record.sandboxId, record.outputs);
    return { exitCode: exitCode.value, timedOut: false, durationMs, ...outputs } satisfies Exited;
  });

  /** Off the job's path: the copy's samples outlive it, and a failed read only skips one lesson. */
  const learnSize = (job: CopyJob, sandboxId: string, exited: Exited) => {
    const { sizes, sandboxes } = job.lane;
    if (sizes === null || sandboxes.sizing === null) return Effect.void;
    if (exited.timedOut || exited.exitCode === KILLED)
      return Effect.sync(() => sizes.observe(job.command, null, exited.exitCode));
    const { usage } = sandboxes.sizing;
    return Effect.tryPromise({
      try: () => usage(sandboxId),
      catch: (cause) => new ForkHostCallError({ operation: "read usage", cause }),
    }).pipe(
      Effect.tap((used) => Effect.sync(() => sizes.observe(job.command, used, exited.exitCode))),
      Effect.ignore,
      Effect.forkIn(scope),
      Effect.asVoid,
    );
  };

  /** One copy: waits for a slot, prepares, announces the start, runs. Its sandbox always ends. */
  const runJob = Effect.fn("WorktreeForks.runJob")(function* (
    job: CopyJob,
    shipment: Shipment,
    base: ForkBase,
    observer: JobObserver,
  ) {
    const queuedAt = yield* Clock.currentTimeMillis;
    return yield* withRoom(
      job.lane,
      job.caller,
      slots
        .withSlot(
          Effect.scoped(
            Effect.gen(function* () {
              const setupAt = yield* Clock.currentTimeMillis;
              const prepared = yield* prepare(job, shipment, base.imageId);
              const record = yield* launch(
                prepared.sandboxId,
                job,
                shipment.checkout.repository.repository,
              );
              yield* observer.started(job.id);
              const commandAt = yield* Clock.currentTimeMillis;
              const exited = yield* finish(job.lane, record, observer.output);
              // Before the copy and record end, so a restart from here on cannot lose the result.
              if (observer.exited) yield* observer.exited(exited);
              // One line per finished copy, so this host's offload use can be read from its log.
              yield* Effect.logInfo("worktree fork job finished", {
                job: job.id,
                caller: job.caller,
                platform: job.lane.kind,
                command: commandSummary(job.command),
                repository: shipment.checkout.repository.repository,
                cpu: job.size.cpu,
                memoryMiB: job.size.memoryMiB,
                shippedBytes: prepared.shippedBytes,
                inputBytes: prepared.inputBytes,
                uploadedBytes: prepared.uploadedBytes,
                exitCode: exited.exitCode,
                timedOut: exited.timedOut,
                queuedMs: setupAt - queuedAt,
                setupMs: commandAt - setupAt,
                commandMs: exited.durationMs,
              });
              yield* learnSize(job, prepared.sandboxId, exited);
              return exited;
            }),
          ),
        )
        .pipe(
          // A refused start created nothing, so only it is retried, and the retry gives up the
          // host-wide slot while it waits, which Modal jobs share. Cancelling the job or shutting
          // down the host interrupts the wait.
          Effect.retry({
            while: (error) => error._tag === "NotStarted" && error.busy === true,
            schedule: NO_ROOM_RETRY,
          }),
        ),
    );
  });

  /** Logged where an outcome is decided, so a refusal before any copy exists says why too. */
  const logFailure = (error: NotStarted | Lost, job: Pick<CopyJob, "cwd" | "caller" | "command">) =>
    Effect.logWarning(
      error._tag === "Lost" ? "worktree fork copy lost" : "worktree fork copy did not start",
      {
        cwd: job.cwd,
        caller: job.caller,
        command: commandSummary(job.command),
        reason: error.message,
        cause: error.cause,
      },
    );

  const sizeOf = (name: string | undefined) => host.sizes.get(name ?? host.defaultSize);
  const unknownSize = (name: string | undefined) =>
    `This host has no size ${name}; it has ${[...host.sizes.keys()].join(", ")}.`;
  const timeoutOf = (seconds: number | undefined) =>
    Math.min((seconds ?? Infinity) * 1000, host.maxJobMs);

  /** What `t3 fork-exec` hears of an exited job, with any problem bringing its outputs back. */
  const execOutcome = (exited: Exited, outputs: boolean, output: OutputSink): ExecOutcome => {
    if (outputs) {
      const problem = exited.timedOut
        ? "The command timed out, so its outputs were not copied back."
        : exited.copiedTo === undefined
          ? `The outputs were not copied back: ${exited.outputsProblem}`
          : exited.outputsProblem;
      if (problem !== undefined) output("stderr", `[t3] ${problem}\n`);
    }
    return {
      _tag: "Exited",
      exitCode: exited.exitCode,
      timedOut: exited.timedOut,
      durationMs: exited.durationMs,
    };
  };

  const exec: WorktreeForks["Service"]["exec"] = Effect.fn("WorktreeForks.exec")(
    function* (request, observer) {
      // Only the bun shim and `light` commands are local-first; a caller that names a platform or
      // runs fork-exec itself asked for a copy.
      const caller = callerOf(request);
      if (localAdmission !== null && request.platform === undefined && isLocalFirst(caller)) {
        const admission = yield* localAdmission;
        if (admission.local) {
          yield* Effect.logInfo("worktree fork job kept local", {
            caller,
            cwd: request.cwd,
            command: commandSummary(request.command),
            ...admission.pressure,
          });
          return { _tag: "Local" } satisfies ExecOutcome;
        }
      }
      const requested = lanes.get(request.platform ?? defaultLane.kind);
      if (requested === undefined) {
        const message = `This host has no ${request.platform} platform for fork jobs; it has ${[...lanes.keys()].join(", ")}.`;
        yield* Effect.logWarning("worktree fork job refused", { cwd: request.cwd, message });
        return { _tag: "Refused", message } satisfies ExecOutcome;
      }
      const asked = sizeOf(request.size);
      if (asked === undefined) return yield* new NotStarted({ reason: unknownSize(request.size) });
      const checkout = yield* inspect(request.cwd);
      const lane = request.platform === undefined ? yield* unnamedLane(checkout) : requested;
      if (lane !== requested)
        yield* Effect.logInfo("worktree fork job overflowed", {
          caller,
          from: requested.kind,
          to: lane.kind,
          cwd: request.cwd,
          command: commandSummary(request.command),
        });
      const size =
        lane.sizes === null
          ? asked
          : lane.sizes.sizeFor(request.command, asked, request.size !== undefined);
      const refused = [
        ...(request.inputs ?? []).map((path) =>
          refusedPath(path, "input", t3Home, hostHome, checkout.root),
        ),
        ...(request.outputs ?? []).map((path) =>
          refusedPath(path, "output", t3Home, hostHome, checkout.root),
        ),
      ].find((reason) => reason !== null);
      if (refused !== undefined) return yield* new NotStarted({ reason: refused });
      // The first base takes minutes; this run goes back to the caller rather than wait for it.
      const base = yield* lane.bases.current(checkout, false).pipe(Effect.mapError(notStarted));
      const shipment = yield* ship(lane, checkout, base);
      const inputs = yield* inputUploads(request.inputs ?? []).pipe(
        Effect.tap(Effect.forEach((input) => lane.cache.prepack(input), { discard: true })),
        Effect.mapError(notStarted),
        Effect.provideService(ProcessRunner.ProcessRunner, runner),
      );
      const id = NodeCrypto.randomUUID();
      const runAt = (
        jobSize: SandboxSize,
        jobObserver: JobObserver,
        before?: NonNullable<JobRecord["before"]>,
      ) =>
        runJob(
          {
            id,
            lane,
            caller,
            command: request.command,
            cwd: checkout.cwd,
            environment: sandboxEnvironment(request.environment, checkout.root, hostHome),
            size: jobSize,
            timeoutMs: timeoutOf(request.timeoutSeconds),
            inputs,
            // Absolute paths, so they pack from the copy's root and unpack at this host's. They
            // stage in the job's own directory, so a run that adopts the job stages them there too.
            outputs:
              (request.outputs ?? []).length === 0
                ? null
                : {
                    paths: request.outputs!,
                    root: "/",
                    into: NodePath.join(jobDir(jobsDir, id), "outputs"),
                    archive: NodePath.join(jobDir(jobsDir, id), "outputs.tgz"),
                    place: true,
                  },
            batch: null,
            logs: NodePath.join(scratchRoot, `job-${id}`),
            ...(before === undefined ? {} : { before }),
          },
          shipment,
          base,
          jobObserver,
        );
      // What the caller got, so a re-attach to a rerun counts on from it.
      const sent = { stdout: 0, stderr: 0 };
      const counted: JobObserver = {
        ...observer,
        output: (stream, text) => {
          sent[stream] += Buffer.byteLength(text, "utf8");
          observer.output(stream, text);
        },
      };
      let exited = yield* runAt(size, counted);
      const ceiling = lane.sandboxes.sizing?.ceiling;
      // Copies start small, so one killed for memory runs once more, as the same job, at the most.
      if (
        exited.exitCode === KILLED &&
        ceiling !== undefined &&
        size.memoryMiB < ceiling.memoryMiB
      ) {
        counted.output(
          "stderr",
          "[t3] The copy ran out of memory, so the command runs again in a larger one.\n",
        );
        exited = yield* runAt(
          { ...ceiling, cpuRequest: ceiling.cpu, memoryRequestMiB: ceiling.memoryMiB },
          { ...observer, started: () => Effect.void },
          { ...sent },
        );
      }
      return execOutcome(exited, (request.outputs ?? []).length > 0, observer.output);
    },
    (effect, request) =>
      effect.pipe(
        Effect.scoped,
        Effect.tapError((error) => logFailure(error, { ...request, caller: callerOf(request) })),
        Effect.catchTags({
          NotStarted: (error) =>
            Effect.succeed<ExecOutcome>({ _tag: "NotStarted", message: error.message }),
          Lost: (error) => Effect.succeed<ExecOutcome>({ _tag: "Lost", message: error.message }),
        }),
      ),
  );

  const prune = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const [id, batch] of batches)
      if (batch.finishedAt !== null && now - batch.finishedAt > FINISHED_BATCH_TTL_MS)
        batches.delete(id);
  });

  /** Where a thread's jobs run when they name no cwd: its worktree, else its project's root. */
  const defaultCwd = Effect.fn("WorktreeForks.defaultCwd")(function* (owner: ThreadId) {
    const shell = yield* threads.getThreadShell(owner).pipe(Effect.orElseSucceed(() => null));
    if (shell === null) return null;
    if (shell.worktreePath !== null) return shell.worktreePath;
    const project = yield* projects
      .getById(shell.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    return Option.isSome(project) ? project.value.workspaceRoot : null;
  });

  /** A job's stdout.log and stderr.log in `dir`, open for the scope. */
  const openLogs = (dir: string, flags: "a" | "w") =>
    Effect.acquireRelease(
      Effect.sync(() => {
        NodeFS.mkdirSync(dir, { recursive: true });
        return {
          stdout: NodeFS.openSync(NodePath.join(dir, "stdout.log"), flags),
          stderr: NodeFS.openSync(NodePath.join(dir, "stderr.log"), flags),
        };
      }),
      (opened) =>
        Effect.sync(() => {
          NodeFS.closeSync(opened.stdout);
          NodeFS.closeSync(opened.stderr);
        }),
    );

  /** One batch job's copy, with its output in log files and its outcome in the batch. */
  const runBatchJob = Effect.fn("WorktreeForks.runBatchJob")(
    function* (batch: Batch, input: FleetForkRunInput, index: number, target: JobTarget) {
      if (batch.jobs[index]!.state === "cancelled") return;
      const job = input.jobs[index]!;
      const { shipment, base } = yield* Deferred.await(target.target);
      const dir = NodePath.join(batch.resultsDir, `job-${index}`);
      const files = yield* openLogs(dir, "a");
      yield* runJob(
        {
          id: `${batch.id}-${index}`,
          lane: defaultLane,
          caller: "fork-run",
          command: job.command,
          cwd: target.cwd,
          environment: sandboxEnvironment(
            portableEnvironment(serverEnvironment),
            shipment.checkout.root,
            hostHome,
          ),
          size: sizeOf(job.size)!,
          timeoutMs: timeoutOf(job.timeoutSeconds),
          inputs: [],
          outputs:
            (job.outputs ?? []).length === 0
              ? null
              : {
                  paths: job.outputs!,
                  root: target.cwd,
                  into: NodePath.join(dir, "outputs"),
                  archive: NodePath.join(dir, "outputs.tgz"),
                },
          batch: { id: batch.id, owner: batch.owner, index },
          logs: dir,
        },
        shipment,
        base,
        {
          started: () => setJob(batch, { index, state: "running" }),
          output: (stream, text) => void NodeFS.writeSync(files[stream], text),
          exited: (exited) => setJob(batch, exitedJob(index, exited, dir)),
        },
      );
    },
    (effect, batch, input, index, target) =>
      effect.pipe(
        Effect.scoped,
        Effect.tapError((error) =>
          logFailure(error, {
            cwd: target.cwd,
            caller: "fork-run",
            command: input.jobs[index]!.command,
          }),
        ),
        Effect.catchTags({
          NotStarted: (error) => setJob(batch, { index, state: "failed", message: error.message }),
          Lost: (error) => setJob(batch, lostJob(index, error)),
        }),
      ),
  );

  const lostJob = (index: number, error: Lost): FleetForkJobState => ({
    index,
    state: "failed",
    message: `The copy running the job was lost: ${error.message}`,
  });

  /** Marks the batch finished once its last job has ended; a shutdown leaves it for the next run. */
  const finishBatchUnlessClosing = Effect.fn("WorktreeForks.finishBatch")(function* (batch: Batch) {
    if (closing) return;
    batch.finishedAt = yield* Clock.currentTimeMillis;
    yield* saveBatch(batch);
    yield* Deferred.succeed(batch.done, undefined);
  });

  const runBatch = Effect.fn("WorktreeForks.runBatch")(
    function* (batch: Batch, input: FleetForkRunInput, fallbackCwd: string | null) {
      // Every job of a checkout sees the same state, shipped once as the batch starts. The wait
      // for a first base and the shipping run beside the jobs, so cancelling a job ends its wait.
      const byRoot = new Map<string, Deferred.Deferred<Target, NotStarted>>();
      // Within this batch's span; the forked shipping has the base and ship spans of its own.
      const shipOnce = Effect.fnUntraced(function* (checkout: Checkout) {
        const known = byRoot.get(checkout.root);
        if (known !== undefined) return known;
        const target = Deferred.makeUnsafe<Target, NotStarted>();
        byRoot.set(checkout.root, target);
        yield* Effect.gen(function* () {
          const base = yield* defaultLane.bases
            .current(checkout, true)
            .pipe(Effect.mapError(notStarted));
          const shipment = yield* ship(defaultLane, checkout, base);
          return { shipment, base };
        }).pipe(
          Effect.exit,
          Effect.flatMap((exit) => Deferred.done(target, exit)),
          Effect.forkScoped,
        );
        return target;
      });
      const byCwd = new Map<string, JobTarget>();
      const targets = yield* Effect.forEach(input.jobs, (job) => {
        const cwd = job.cwd ?? fallbackCwd!;
        const known = byCwd.get(cwd);
        if (known !== undefined) return Effect.succeed(known);
        return inspect(cwd).pipe(
          Effect.matchEffect({
            onFailure: (error) => {
              const target = Deferred.makeUnsafe<Target, NotStarted>();
              return Deferred.fail(target, error).pipe(Effect.as({ cwd, target }));
            },
            onSuccess: (checkout) =>
              shipOnce(checkout).pipe(Effect.map((target) => ({ cwd: checkout.cwd, target }))),
          }),
          Effect.tap((target) => Effect.sync(() => byCwd.set(cwd, target))),
        );
      });
      yield* Effect.forEach(
        input.jobs.map((_, index) => index),
        (index) =>
          Effect.raceFirst(
            runBatchJob(batch, input, index, targets[index]!),
            Deferred.await(batch.cancels[index]!),
          ),
        {
          concurrency: Math.min(input.concurrency ?? host.maxConcurrent, host.maxConcurrent),
          discard: true,
        },
      );
    },
    (effect, batch) => effect.pipe(Effect.scoped, Effect.ensuring(finishBatchUnlessClosing(batch))),
  );

  const run: WorktreeForks["Service"]["run"] = Effect.fn("WorktreeForks.run")(
    function* (owner, input) {
      for (const job of input.jobs) {
        if (job.cwd !== undefined && !job.cwd.startsWith("/"))
          return yield* failure("invalid_request", "A job's cwd must be an absolute path.");
        if ((job.outputs ?? []).some((path) => path.split("/").includes("..")))
          return yield* failure("invalid_request", "Output paths cannot contain '..'.");
        if (sizeOf(job.size) === undefined)
          return yield* failure("invalid_request", unknownSize(job.size));
      }
      const fallbackCwd = input.jobs.every((job) => job.cwd !== undefined)
        ? null
        : yield* defaultCwd(owner);
      if (fallbackCwd === null && input.jobs.some((job) => job.cwd === undefined))
        return yield* failure(
          "invalid_request",
          "This thread has no checkout to run in; give each job a cwd.",
        );
      yield* prune;
      const running = [...batches.values()].filter(
        (batch) => batch.owner === owner && batch.finishedAt === null,
      );
      if (running.length >= MAX_RUNNING_BATCHES_PER_OWNER)
        return yield* failure(
          "invalid_request",
          `This chat already has ${running.length} fork batches running (${running.map((batch) => batch.id).join(", ")}). Wait for one with t3_fork_status, then start the next.`,
        );
      const id = NodeCrypto.randomUUID();
      const batch: Batch = {
        id,
        owner,
        jobs: input.jobs.map((_, index) => ({ index, state: "queued" as const })),
        cancels: input.jobs.map(() => Deferred.makeUnsafe<void>()),
        done: Deferred.makeUnsafe<void>(),
        resultsDir: NodePath.join(resultsRoot, id),
        finishedAt: null,
      };
      batches.set(id, batch);
      yield* saveBatch(batch);
      yield* runBatch(batch, input, fallbackCwd).pipe(Effect.forkIn(jobsScope));
      return view(batch);
    },
  );

  const owned = Effect.fn("WorktreeForks.owned")(function* (owner: ThreadId, batchId: string) {
    yield* prune;
    const batch = batches.get(batchId);
    if (batch === undefined || batch.owner !== owner)
      return yield* failure(
        "invalid_request",
        `No fork batch ${batchId} for this chat. Finished batches are kept six hours.`,
      );
    return batch;
  });

  const status: WorktreeForks["Service"]["status"] = Effect.fn("WorktreeForks.status")(
    function* (owner, input) {
      const batch = yield* owned(owner, input.batchId);
      yield* Deferred.await(batch.done).pipe(
        Effect.timeoutOption(Duration.seconds(input.waitSeconds ?? 0)),
      );
      return view(batch);
    },
  );

  const cancel: WorktreeForks["Service"]["cancel"] = Effect.fn("WorktreeForks.cancel")(
    function* (owner, input) {
      const batch = yield* owned(owner, input.batchId);
      const indexes = input.jobs ?? batch.jobs.map((job) => job.index);
      const missing = indexes.find((index) => index >= batch.jobs.length);
      if (missing !== undefined)
        return yield* failure("invalid_request", `Fork batch ${batch.id} has no job ${missing}.`);
      const ending = indexes.filter((index) => unfinished(batch.jobs[index]!));
      // Every job is marked before any is interrupted, so a slot one frees cannot start another.
      for (const index of ending) batch.jobs[index] = { index, state: "cancelled" };
      yield* saveBatch(batch);
      for (const index of ending) yield* Deferred.succeed(batch.cancels[index]!, undefined);
      return view(batch);
    },
  );

  /**
   * Takes over a job a previous run launched: its copy, record and a slot are this run's from here
   * on, and it ends as one that never restarted would. Its output starts over from the beginning.
   */
  const adopt = Effect.fn("WorktreeForks.adopt")(function* (
    lane: Lane,
    record: JobRecord,
    observer: Omit<JobObserver, "started">,
  ) {
    live.add(record.id);
    recorded.add(record.id);
    return yield* holdRoom(
      lane,
      slots.withSlot(
        Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.addFinalizer((exit) =>
              endSandbox(lane, record.id, record.sandboxId, exit),
            );
            yield* Effect.addFinalizer((exit) => endRecord(record.id, exit));
            const exited = yield* finish(lane, record, observer.output);
            if (observer.exited) yield* observer.exited(exited);
            yield* Effect.logInfo("worktree fork job finished", {
              job: record.id,
              caller: record.caller,
              platform: lane.kind,
              command: commandSummary(record.command),
              repository: record.repository,
              cpu: record.size.cpu,
              memoryMiB: record.size.memoryMiB,
              exitCode: exited.exitCode,
              timedOut: exited.timedOut,
              commandMs: exited.durationMs,
              adopted: true,
            });
            return exited;
          }),
        ),
      ),
    );
  });

  const goneMessage = (kind: ForkPlatform["kind"]) =>
    `Its ${platformLabel(kind)} sandbox ended while T3 Code restarted.`;

  /**
   * Adopts a `t3 fork-exec` job and keeps it for its caller to re-attach. A caller that does not
   * come back within the window, or goes away again, ends the copy as it would have before.
   */
  const adoptExec = Effect.fn("WorktreeForks.adoptExec")(function* (
    record: JobRecord,
    running: Lane | null,
  ) {
    const entry: Adopted = {
      logs: record.logs,
      before: record.before ?? { stdout: 0, stderr: 0 },
      listeners: new Set(),
      outcome: Deferred.makeUnsafe(),
      cancel: Deferred.makeUnsafe(),
      attached: false,
    };
    adopted.set(record.id, entry);
    const follow = Effect.gen(function* () {
      if (running === null) {
        yield* endRecord(record.id);
        return { _tag: "Lost", message: goneMessage(kindOf(record)) } satisfies ExecOutcome;
      }
      const files = yield* openLogs(record.logs, "w");
      const output: OutputSink = (stream, text) => {
        NodeFS.writeSync(files[stream], text);
        for (const listener of entry.listeners) listener(stream, text);
      };
      return yield* adopt(running, record, { output }).pipe(
        Effect.map((exited) => execOutcome(exited, record.outputs !== null, output)),
        Effect.catchTags({
          Lost: (error) => Effect.succeed<ExecOutcome>({ _tag: "Lost", message: error.message }),
        }),
      );
    }).pipe(Effect.scoped);
    const unattached = Effect.sleep(ATTACH_WINDOW_MS).pipe(
      Effect.andThen(Effect.suspend(() => (entry.attached ? Effect.never : Effect.void))),
    );
    yield* Effect.raceFirst(
      follow,
      Effect.raceFirst(Deferred.await(entry.cancel), unattached).pipe(
        Effect.as<ExecOutcome>({ _tag: "Lost", message: "Its caller went away." }),
      ),
    ).pipe(
      Effect.flatMap((outcome) => Deferred.succeed(entry.outcome, outcome)),
      Effect.andThen(Effect.sleep(ATTACH_WINDOW_MS)),
      Effect.ensuring(
        Effect.sync(() => {
          adopted.delete(record.id);
          NodeFS.rmSync(record.logs, { recursive: true, force: true });
        }),
      ),
      Effect.forkIn(jobsScope),
    );
  });

  const attach: WorktreeForks["Service"]["attach"] = Effect.fn("WorktreeForks.attach")(
    function* (jobId, seen, output) {
      const entry = adopted.get(jobId);
      if (entry === undefined) return null;
      // Counted in bytes of the job's logs: how much each holds, and how much the caller has.
      const logged = { stdout: 0, stderr: 0 };
      const sent = { ...seen };
      /** Sends what the caller lacks of `bytes`, which start `at` bytes into the stream's log. */
      const send = (stream: "stdout" | "stderr", bytes: Buffer, at: number) => {
        const from = Math.max(0, sent[stream] - at);
        if (from >= bytes.length) return;
        output(stream, bytes.subarray(from).toString("utf8"));
        sent[stream] = at + bytes.length;
      };
      const listener: OutputSink = (stream, text) => {
        const bytes = Buffer.from(text, "utf8");
        send(stream, bytes, logged[stream]);
        logged[stream] += bytes.length;
      };
      return yield* Effect.acquireUseRelease(
        // One step, so no output lands between the replay and the listener.
        Effect.sync(() => {
          entry.attached = true;
          for (const stream of ["stdout", "stderr"] as const) {
            const log = readLog(NodePath.join(entry.logs, `${stream}.log`));
            send(stream, log, entry.before[stream]);
            logged[stream] = entry.before[stream] + log.length;
          }
          entry.listeners.add(listener);
        }),
        () => Deferred.await(entry.outcome),
        () =>
          Effect.sync(() => {
            entry.listeners.delete(listener);
            if (!Deferred.isDoneUnsafe(entry.outcome))
              Deferred.doneUnsafe(entry.cancel, Effect.void);
          }),
      );
    },
  );

  /** A batch job a previous run launched, adopted into its restored batch. */
  const adoptBatchJob = Effect.fn("WorktreeForks.adoptBatchJob")(
    function* (batch: Batch, index: number, lane: Lane, record: JobRecord) {
      const files = yield* openLogs(record.logs, "w");
      yield* adopt(lane, record, {
        output: (stream, text) => void NodeFS.writeSync(files[stream], text),
        exited: (exited) => setJob(batch, exitedJob(index, exited, record.logs)),
      });
    },
    (effect, batch, index) =>
      effect.pipe(
        Effect.scoped,
        Effect.catchTags({ Lost: (error) => setJob(batch, lostJob(index, error)) }),
      ),
  );

  /**
   * Picks up what the previous run left: each job whose command it launched is adopted while its
   * sandbox runs and fails otherwise, and each batch answers t3_fork_status again. Runs before the
   * first sweep, which ends every sandbox not adopted here.
   */
  const restore = Effect.gen(function* () {
    const { records, unreadable } = readJobs(jobsDir);
    for (const path of unreadable)
      yield* Effect.logWarning("worktree fork job record could not be read", { path });
    const listed = new Set<string>();
    for (const lane of records.length === 0 ? [] : lanes.values())
      for (const sandboxId of yield* Effect.tryPromise({
        try: () => lane.sandboxes.list({ purpose: COPY_PURPOSE, host: hostTag }),
        catch: (cause) => new ForkHostCallError({ operation: "list sandboxes", cause }),
      }).pipe(
        Effect.map((found) => found.map((sandbox) => sandbox.sandboxId)),
        // Unable to tell, it adopts them all; one whose sandbox is gone is lost as it follows.
        Effect.orElseSucceed(() =>
          records.filter((record) => kindOf(record) === lane.kind).map((r) => r.sandboxId),
        ),
      ))
        listed.add(sandboxId);
    /** The lane a record's sandbox still runs on, or null; one on a platform no longer configured is gone. */
    const running = (record: JobRecord) => {
      const lane = lanes.get(kindOf(record));
      return lane !== undefined && listed.has(record.sandboxId) ? lane : null;
    };
    const byId = new Map(records.map((record) => [record.id, record]));
    for (const id of NodeFS.existsSync(resultsRoot) ? NodeFS.readdirSync(resultsRoot) : []) {
      const resultsDir = NodePath.join(resultsRoot, id);
      const saved = readBatch(resultsDir);
      if (saved === null) continue;
      const batch: Batch = {
        id,
        owner: saved.owner,
        jobs: [...saved.jobs],
        cancels: saved.jobs.map(() => Deferred.makeUnsafe<void>()),
        done: Deferred.makeUnsafe<void>(),
        resultsDir,
        finishedAt: saved.finishedAt,
      };
      batches.set(id, batch);
      if (batch.finishedAt !== null) {
        yield* Deferred.succeed(batch.done, undefined);
        continue;
      }
      const adopting: Array<readonly [number, Lane, JobRecord]> = [];
      for (const job of saved.jobs.filter(unfinished)) {
        const record = byId.get(`${id}-${job.index}`);
        byId.delete(`${id}-${job.index}`);
        const lane = record === undefined ? null : running(record);
        if (job.state === "running" && record !== undefined && lane !== null) {
          adopting.push([job.index, lane, record]);
          continue;
        }
        if (record !== undefined) yield* endRecord(record.id);
        batch.jobs[job.index] = {
          index: job.index,
          state: "failed",
          message:
            job.state === "queued"
              ? "T3 Code restarted before this job's copy started."
              : goneMessage(record === undefined ? defaultLane.kind : kindOf(record)),
        };
      }
      yield* saveBatch(batch);
      yield* Effect.forEach(
        adopting,
        ([index, lane, record]) =>
          Effect.raceFirst(
            adoptBatchJob(batch, index, lane, record),
            Deferred.await(batch.cancels[index]!),
          ),
        { concurrency: "unbounded", discard: true },
      ).pipe(Effect.ensuring(finishBatchUnlessClosing(batch)), Effect.forkIn(jobsScope));
    }
    for (const record of byId.values()) {
      // A batch job whose batch kept no record has no one to report to.
      if (record.batch !== null) yield* endRecord(record.id);
      else yield* adoptExec(record, running(record));
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("worktree fork jobs could not be picked up", { cause }),
    ),
  );
  yield* restore;

  /**
   * Ends a platform's sandboxes of this host that no running job or build owns, its bases no record
   * holds and its unused uploads, then refreshes its active repositories' bases. Each platform
   * prunes only against its own records.
   */
  const sweepLane = Effect.fn("WorktreeForks.sweepLane")(
    function* (lane: Lane) {
      yield* lane.cache.evict();
      const found = yield* Effect.tryPromise({
        try: () => lane.sandboxes.list({ purpose: COPY_PURPOSE, host: hostTag }),
        catch: (cause) => new ForkHostCallError({ operation: "list sandboxes", cause }),
      });
      for (const sandbox of found)
        if (!live.has(sandbox.tags.job ?? ""))
          yield* Effect.tryPromise({
            try: () => lane.sandboxes.terminate(sandbox.sandboxId),
            catch: (cause) => new ForkHostCallError({ operation: "end sandbox", cause }),
          }).pipe(Effect.ignore);
      // After the sandboxes end, since a platform may refuse to delete an image one still runs from.
      yield* lane.bases.kept.pipe(
        Effect.flatMap((keep) =>
          Effect.tryPromise({
            try: () => lane.sandboxes.pruneImages(keep),
            catch: (cause) => new ForkHostCallError({ operation: "prune images", cause }),
          }),
        ),
        Effect.catch((cause) =>
          Effect.logWarning("old worktree fork bases could not be pruned", {
            platform: lane.kind,
            cause,
          }),
        ),
      );
      yield* lane.bases.refreshActive;
    },
    (effect, lane) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("worktree forks could not be swept", { platform: lane.kind, cause }),
        ),
      ),
  );
  /** Sweeps every platform, then old results. */
  const sweep = Effect.gen(function* () {
    yield* Effect.forEach(lanes.values(), sweepLane, { discard: true });
    const now = yield* Clock.currentTimeMillis;
    yield* Effect.sync(() => {
      for (const entry of NodeFS.existsSync(resultsRoot) ? NodeFS.readdirSync(resultsRoot) : []) {
        const path = NodePath.join(resultsRoot, entry);
        if (!batches.has(entry) && now - NodeFS.statSync(path).mtimeMs > RESULTS_TTL_MS)
          NodeFS.rmSync(path, { recursive: true, force: true });
      }
    });
  });
  yield* sweep.pipe(Effect.repeat(Schedule.spaced("10 minutes")), Effect.forkIn(scope));

  return WorktreeForks.of({
    enabled: true,
    bunShim: host.bunShim,
    exec,
    attach,
    pause: Effect.sync(() => {
      closing = true;
    }),
    run,
    status,
    cancel,
  });
});

/**
 * Reads worktree-forks.json once. A cloud box keeps its manager's forks, and a host without the
 * file, or with one that does not decode, has none.
 */
export const layer = Layer.effect(
  WorktreeForks,
  Effect.gen(function* () {
    if ((yield* HostProcess.Environment).T3CODE_USAGE_HOST_ID?.trim()) return disabled;
    const host = yield* readWorktreeForksConfig((yield* ServerConfig).stateDir).pipe(
      Effect.catchTags({
        WorktreeForksConfigError: (error) =>
          Effect.logError("worktree forks stay off: worktree-forks.json is invalid", {
            path: error.path,
            cause: error.cause,
          }).pipe(Effect.as(null)),
      }),
    );
    if (host === null) return disabled;
    const hostTag = (yield* (yield* ServerEnvironment.ServerEnvironment).getDescriptor)
      .environmentId;
    return yield* make(host, (platform) =>
      platform.kind === "modal"
        ? makeModalForkSandboxes(platform)
        : makeE2bForkSandboxes(platform, hostTag),
    );
  }),
);
