import {
  HarnessDoctorOutput,
  HarnessError,
  HarnessFailureOutput,
  HarnessMarkOutput,
  HarnessPacketOutput,
  HarnessRunLine,
  HarnessSessionId,
  isHarnessDoctorRowReady,
  T3_PROJECT_FILE_NAME,
  type HarnessDescribeInput,
  type HarnessDescription,
  type HarnessDoctorResult,
  type HarnessDoctorRow,
  type HarnessMarkInput,
  type HarnessNetwork,
  type HarnessPacketOutcome,
  type HarnessSession,
  type HarnessSessionBy,
  type HarnessSetupState,
  type HarnessSnapshot,
  type HarnessStartInput,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import { unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import {
  isLeftoverWorktreeFolder,
  ThreadWorktreeRestore,
} from "../workspace/restoreMissingWorktree.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import * as CheckoutRemovalHooks from "../workspace/CheckoutRemovalHooks.ts";
import * as LayoutCommandApprovals from "../workspace/LayoutCommandApprovals.ts";
import type { ProjectCommands, ProjectCommandsNow } from "../workspace/TaskFolders.ts";
import * as HarnessScreen from "./HarnessScreen.ts";

/** Where the stream proxy serves a session; its stream server is told to serve under it. */
export const HARNESS_STREAM_ROUTE_PREFIX = "/api/harness/stream";

const HARNESS_SLOT_COUNT = 100;
const KEPT_SESSIONS = 5;
const RECORDING_FILE = "recording.mkv";

const VERB_TIMEOUTS = {
  doctor: "1 minute",
  setup: "3 hours",
  prepare: "30 minutes",
  mark: "30 seconds",
  packet: "15 minutes",
} as const satisfies Record<string, Duration.Input>;

// A first build of a large project is what the run may spend this on before it says ready.
const READY_TIMEOUT: Duration.Input = "30 minutes";
// How long the run has after SIGTERM to stop its game before it is killed.
const RUN_KILL_AFTER: Duration.Input = "20 seconds";
const IDLE_CHECK_INTERVAL: Duration.Input = "1 minute";
/** A person's session with no viewer connected; an agent's with no screenshot, mark or status. */
const IDLE_LIMITS = {
  person: "10 minutes",
  agent: "30 minutes",
} as const satisfies Record<HarnessSessionBy, Duration.Input>;
const OUTPUT_MAX_BYTES = 1024 * 1024;

/** What the stream proxy needs for one viewer. */
export interface HarnessStreamTarget {
  /** The session's stream server, which listens only on this Unix socket. */
  readonly socketPath: string;
  /** Upstream path the stream page lives under, ending in `/`. */
  readonly basePath: string;
  /** Completes when the viewer token stops being valid. */
  readonly revoked: Effect.Effect<void>;
  /** Wraps a viewer's open connection: a session somebody watches is not idle. */
  readonly watching: <A, E, R>(connection: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

export class HarnessService extends Context.Service<
  HarnessService,
  {
    readonly describe: (
      input: HarnessDescribeInput,
    ) => Effect.Effect<HarnessDescription, HarnessError>;
    readonly snapshot: Effect.Effect<HarnessSnapshot>;
    readonly activeCheckouts: Effect.Effect<ReadonlyArray<string>>;
    /** The snapshot now, then again after every change. */
    readonly changes: Stream.Stream<HarnessSnapshot>;
    readonly start: (input: {
      readonly projectId: ProjectId;
      /** The project folder when absent, as for a thread without its own worktree. */
      readonly worktreePath?: string | undefined;
      readonly threadId?: ThreadId | undefined;
      readonly claim?: HarnessStartInput["claim"];
      readonly by: HarnessSessionBy;
      readonly net?: HarnessNetwork | undefined;
      /** Defaults to on for an isolated session and off for a direct one. */
      readonly record?: boolean | undefined;
      readonly projectCommands: ProjectCommandsNow;
      /** Answers at once with a starting session; the snapshot carries it from there. */
    }) => Effect.Effect<HarnessSession, HarnessError, ThreadWorktreeRestore>;
    readonly stop: (input: {
      readonly sessionId: HarnessSessionId;
    }) => Effect.Effect<HarnessSession, HarnessError>;
    readonly mark: (input: HarnessMarkInput) => Effect.Effect<HarnessSession, HarnessError>;
    /** An agent looked at its session: that is use, and its own marks are counted. */
    readonly touch: (sessionId: HarnessSessionId) => Effect.Effect<void>;
    /** Mints a viewer token for a running, streamed session, valid until `invalidated` or its end. */
    readonly viewer: (input: {
      readonly sessionId: HarnessSessionId;
      readonly invalidated: Effect.Effect<void>;
    }) => Effect.Effect<{ readonly path: string }, HarnessError>;
    /** The proxy's lookup; None for an unknown session or token. */
    readonly streamTarget: (
      sessionId: string,
      token: string,
    ) => Effect.Effect<Option.Option<HarnessStreamTarget>>;
    readonly doctor: (input: {
      readonly projectId: ProjectId;
      readonly projectCommands: ProjectCommandsNow;
    }) => Effect.Effect<HarnessDoctorResult, HarnessError>;
    /** Starts `setup` in the background; its progress is in the snapshot. */
    readonly setup: (input: {
      readonly projectId: ProjectId;
      readonly projectCommands: ProjectCommandsNow;
    }) => Effect.Effect<HarnessSetupState, HarnessError>;
    /** Runs `prepare` in the background, as for a new worktree; failures are only logged. */
    readonly prepareInBackground: (input: {
      readonly projectId: ProjectId;
      readonly worktreePath: string;
      readonly projectCommands: ProjectCommandsNow;
    }) => Effect.Effect<void>;
    /** Runs `packet` and answers with the folder it assembled. */
    readonly packet: (input: {
      readonly projectId: ProjectId;
      readonly worktreePath: string;
      readonly projectCommands: ProjectCommandsNow;
    }) => Effect.Effect<{ readonly directory: string }, HarnessError>;
    /**
     * The variables a running session's verbs get, its desktop among them, for an agent running
     * the harness's own commands against it. None for a session that is not running here.
     */
    readonly commandEnv: (
      sessionId: HarnessSessionId,
    ) => Effect.Effect<Option.Option<Readonly<Record<string, string>>>>;
    /** Records what became of the packet collected after a session. */
    readonly notePacket: (
      sessionId: HarnessSessionId,
      outcome: HarnessPacketOutcome,
    ) => Effect.Effect<void>;
    /**
     * Before a checkout goes: stops the session this server started there, frees its slot and
     * deletes its output folder.
     */
    readonly releaseCheckout: (worktreePath: string) => Effect.Effect<void>;
    /** The project's own harness cache folder; null goes back to T3 Code's default. */
    readonly setCachePath: (input: {
      readonly projectId: ProjectId;
      readonly cachePath: string | null;
    }) => Effect.Effect<HarnessDescription, HarnessError>;
  }
>()("t3/harness/HarnessService") {}

const refusals: Record<Exclude<HarnessDescription["blocked"], null>, string> = {
  "not-declared": `this checkout's ${T3_PROJECT_FILE_NAME} declares no harness.`,
  "not-found": "the executable its harness path names is not a file inside the checkout.",
  "not-approved":
    "nobody has approved the project's harness as it is declared now. Approve it in the project's settings in the web or desktop app.",
  policy: "your organization's policy turns project commands off.",
  "not-permitted":
    "an agent can only have it run from a thread in Full access, and this request may not run project commands.",
};

const refuse = (blocked: keyof typeof refusals, detail?: string) =>
  new HarnessError({
    reason: blocked,
    detail: `The project's harness cannot run: ${detail ?? refusals[blocked]}`,
  });

const unavailable = (detail: string) => new HarnessError({ reason: "unavailable", detail });

const decodeJson = (text: string): Option.Option<unknown> => {
  try {
    return Option.some(JSON.parse(text) as unknown);
  } catch {
    return Option.none();
  }
};

/** A verb prints one JSON document; a harness that also prints lines first is read by its last. */
export const parseVerbJson = (stdout: string): Option.Option<unknown> => {
  const whole = decodeJson(stdout.trim());
  if (Option.isSome(whole)) return whole;
  const lines = stdout.trim().split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!.trim();
    if (line === "") continue;
    return decodeJson(line);
  }
  return Option.none();
};

const lastLines = (text: string, count: number) =>
  text.trim().split("\n").slice(-count).join("\n").slice(-600);

const failureMessage = (stdout: string, stderr: string): string => {
  const parsed = parseVerbJson(stdout).pipe(
    Option.flatMap(Schema.decodeUnknownOption(HarnessFailureOutput)),
  );
  if (Option.isSome(parsed) && parsed.value.error !== undefined) {
    return typeof parsed.value.error === "string" ? parsed.value.error : parsed.value.error.message;
  }
  const tail = lastLines(stderr, 3);
  return tail === "" ? "it printed no reason." : tail;
};

interface CheckoutContext {
  readonly projectId: ProjectId;
  readonly projectRoot: string;
  readonly checkout: string;
  readonly executable: string;
}

/** `session.json` in the session's folder, which the harness's `mark` and `packet` read. */
interface SessionFile {
  readonly id: string;
  readonly by: HarnessSessionBy;
  readonly net: HarnessNetwork;
  readonly claim: string | null;
  readonly head: string | null;
  readonly startedAt: string;
  readonly readyAt: string | null;
  readonly endedAt: string | null;
  readonly recorded: boolean;
  readonly recording: string | null;
  /** Unix seconds; a mark's time in the recording is counted from here. */
  readonly recordingStartedAt: number | null;
  readonly error: string | null;
}

interface LiveSession {
  session: HarnessSession;
  readonly context: CheckoutContext;
  /** The verbs' variables; the session's screen adds its own once it is up. */
  env: NodeJS.ProcessEnv;
  readonly sessionPath: string;
  file: SessionFile;
  /** The stream server's socket while a viewer may be let in. */
  streamSocket: string | null;
  readonly viewers: Map<string, Deferred.Deferred<void>>;
  connections: number;
  /** When it was last watched, marked or looked at, in epoch milliseconds. */
  usedAt: number;
  readonly stopRequested: Deferred.Deferred<void>;
  readonly ended: Deferred.Deferred<void>;
}

const isLive = (session: HarnessSession) =>
  session.phase === "starting" || session.phase === "running" || session.phase === "stopping";

/** One line of `session run`'s standard output, when it is one T3 Code reads. */
export const parseRunLine = (line: string): Option.Option<HarnessRunLine> =>
  decodeJson(line.trim()).pipe(Option.flatMap(Schema.decodeUnknownOption(HarnessRunLine)));

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const config = yield* ServerConfig.ServerConfig;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const approvals = yield* LayoutCommandApprovals.LayoutCommandApprovals;
  const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
  const processes = yield* ProcessRunner.ProcessRunner;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const screens = yield* HarnessScreen.HarnessScreen;
  const hostEnvironment = yield* HostProcess.Environment;
  const hostPlatform = yield* HostProcess.Platform;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const serviceScope = yield* Effect.scope;
  const commandsOffBy = ManagedPolicy.deniedBy(managedPolicy, "worktreeLayoutCommands");

  const live = new Map<string, LiveSession>();
  const claimed = new Set<string>();
  const setups = new Map<ProjectId, HarnessSetupState>();
  const checkoutLocks = yield* KeyedLock.make<string>();
  const reservations = new Set<{ projectId: ProjectId; checkout: string; slot: number }>();
  const snapshotRef = yield* SubscriptionRef.make<HarnessSnapshot>({ sessions: [], setups: [] });

  const currentSnapshot = (): HarnessSnapshot => ({
    sessions: [...live.values()].map((entry) => entry.session),
    setups: [...setups.values()],
  });
  const publish = Effect.suspend(() => SubscriptionRef.set(snapshotRef, currentSnapshot()));
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const realPath = (target: string) =>
    fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => path.resolve(target)));
  const harnessRoot = path.join(config.stateDir, "harness");
  const safeSegment = (value: string) => value.replace(/[^A-Za-z0-9_.-]/g, "_");
  const defaultCachePathFor = (projectId: ProjectId) =>
    path.join(harnessRoot, "cache", safeSegment(projectId));
  const configuredCachePath = (projectId: ProjectId) =>
    sql<{ readonly cachePath: string }>`
      SELECT cache_path AS "cachePath" FROM harness_projects WHERE project_id = ${projectId}
    `.pipe(
      Effect.map((rows) => rows[0]?.cachePath ?? null),
      Effect.mapError(() => unavailable("Could not read the project's harness cache folder.")),
    );
  // A folder the person chose, such as one the harness filled before T3 Code ran it.
  const cachePathFor = (projectId: ProjectId) =>
    Effect.map(
      configuredCachePath(projectId),
      (chosen) => chosen ?? defaultCachePathFor(projectId),
    );
  const outputPathFor = (checkout: string) =>
    digest.digest(Digest.sha256, new TextEncoder().encode(path.resolve(checkout))).pipe(
      Effect.map((bytes) => path.join(harnessRoot, "output", Hex.encode(bytes).slice(0, 16))),
      Effect.orDie,
    );

  const readProjectRoot = Effect.fnUntraced(function* (projectId: ProjectId) {
    const row = yield* projects
      .get(projectId)
      .pipe(Effect.mapError(() => unavailable("Could not read the project.")));
    if (Option.isNone(row)) return yield* unavailable(`Project ${projectId} was not found.`);
    return path.resolve(row.value.workspaceRoot);
  });

  const declaredIn = (checkout: string) =>
    fileSystem.readFileString(path.join(checkout, T3_PROJECT_FILE_NAME)).pipe(
      Effect.map((contents) => parseT3ProjectFile(contents)?.harness ?? null),
      Effect.orElseSucceed(() => null),
    );

  const isApproved = (projectId: ProjectId, declared: string) =>
    approvals.isApproved({ projectId, kind: "harness", command: declared }).pipe(
      // An approval that cannot be read is not one.
      Effect.catch((cause) => Effect.logWarning(cause.detail, { cause }).pipe(Effect.as(false))),
    );

  /** The executable when it is a file inside the checkout, symlinks resolved. */
  const executableIn = Effect.fnUntraced(function* (checkout: string, declared: string) {
    const candidate = path.resolve(checkout, declared);
    if (!isWithinRoot(path, candidate, checkout)) return null;
    const [realCandidate, realCheckout] = [yield* realPath(candidate), yield* realPath(checkout)];
    if (!isWithinRoot(path, realCandidate, realCheckout)) return null;
    const info = yield* fileSystem.stat(realCandidate).pipe(Effect.option);
    return Option.exists(info, (stat) => stat.type === "File") ? candidate : null;
  });

  /**
   * The project folder's harness plays every checkout, so a fix to it reaches old branches and
   * recorded commits at once. Only a project folder that declares none leaves it to the checkout.
   */
  const harnessFor = Effect.fnUntraced(function* (projectRoot: string, checkout: string) {
    const fromProject = yield* declaredIn(projectRoot);
    return fromProject === null
      ? { declared: yield* declaredIn(checkout), home: checkout }
      : { declared: fromProject, home: projectRoot };
  });

  /** Who asked, `t3.json`, policy and the approval, read at every run. */
  const clear = Effect.fnUntraced(function* (input: {
    readonly projectId: ProjectId;
    readonly worktreePath?: string | undefined;
    readonly projectCommands: ProjectCommandsNow;
  }) {
    const projectRoot = yield* readProjectRoot(input.projectId);
    const checkout =
      input.worktreePath === undefined ? projectRoot : path.resolve(input.worktreePath);
    const { declared, home } = yield* harnessFor(projectRoot, checkout);
    if (declared === null) return yield* refuse("not-declared");
    const asked: ProjectCommands =
      typeof input.projectCommands === "string"
        ? input.projectCommands
        : yield* input.projectCommands;
    if (asked !== "permitted") return yield* refuse("not-permitted");
    if (commandsOffBy !== undefined)
      return yield* refuse(
        "policy",
        `${commandsOffBy}'s policy turns project commands off, the harness included.`,
      );
    if (!(yield* isApproved(input.projectId, declared))) return yield* refuse("not-approved");
    const executable = yield* executableIn(home, declared);
    if (executable === null) return yield* refuse("not-found");
    return { projectId: input.projectId, projectRoot, checkout, executable } as CheckoutContext;
  });

  // Each concurrent use holds its own reservation. Overlapping verbs on one checkout
  // share the port, even if the session ends before the last verb finishes.
  // Cleanup makes its final check under the same lease. Only hold it to register the
  // reservation so other verbs and the thread can still use the checkout during play.
  const reserveSlot = ({ projectId, checkout }: CheckoutContext) =>
    withWorkspaceLease(
      checkout,
      Effect.acquireRelease(
        Effect.suspend(() => {
          const used = new Set<number>();
          let slot = 0;
          for (const active of reservations) {
            if (active.projectId !== projectId) continue;
            if (active.checkout === checkout) {
              slot = active.slot;
              break;
            }
            used.add(active.slot);
          }
          while (used.has(slot)) slot += 1;
          if (slot >= HARNESS_SLOT_COUNT) {
            return Effect.fail(
              new HarnessError({
                reason: "slots-exhausted",
                detail: `All ${HARNESS_SLOT_COUNT} harness slots for this project are in use. Stop a session or wait for a harness command to finish.`,
              }),
            );
          }
          const reservation = { projectId, checkout, slot };
          reservations.add(reservation);
          return Effect.succeed(reservation);
        }),
        (reservation) => Effect.sync(() => reservations.delete(reservation)),
      ),
    ).pipe(Effect.map(({ slot }) => slot));

  // Startup can fail before the background task exists. On success the task owns
  // startup's resources until it exits, even after the caller disconnects.
  const publishAndRun = <A, R>(
    start: Effect.Effect<{ result: A; run: Effect.Effect<void> }, HarnessError, Scope.Scope | R>,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const { result, run } = yield* restore(start).pipe(
          Scope.provide(scope),
          Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
        );
        yield* publish;
        yield* run.pipe(Scope.use(scope), Effect.forkIn(serviceScope));
        return result;
      }),
    );

  const envFor = Effect.fnUntraced(function* (context: CheckoutContext, slot: number) {
    const cachePath = yield* cachePathFor(context.projectId);
    const outputPath = yield* outputPathFor(context.checkout);
    yield* Effect.forEach([cachePath, outputPath], (folder) =>
      fileSystem
        .makeDirectory(folder, { recursive: true })
        .pipe(Effect.mapError(() => unavailable(`Could not create the harness folder ${folder}.`))),
    );
    return {
      ...hostEnvironment,
      // A `GIT_DIR` the server inherited would point the harness's Git at another repository.
      ...unsetInheritedRepositoryEnv(hostEnvironment, hostPlatform),
      T3CODE_PROJECT_ROOT: context.projectRoot,
      T3CODE_WORKTREE_PATH: context.checkout,
      T3CODE_CACHE_PATH: cachePath,
      T3CODE_OUTPUT_PATH: outputPath,
      T3CODE_SLOT: String(slot),
    } satisfies NodeJS.ProcessEnv;
  });

  /** Runs one verb and decodes its JSON answer with `schema`; exit codes other than 0 fail. */
  const runVerb = Effect.fn("HarnessService.runVerb")(function* <
    S extends Schema.Decoder<unknown>,
  >(input: {
    readonly context: CheckoutContext;
    readonly env: NodeJS.ProcessEnv;
    readonly args: ReadonlyArray<string>;
    readonly timeout: Duration.Input;
    readonly schema: S;
    /** Exit codes that still answer with a document, as `doctor` exits 1 when something is missing. */
    readonly acceptExitCodes?: ReadonlyArray<number>;
  }) {
    yield* Effect.annotateCurrentSpan({ verb: input.args.join(" ") });
    const verb = input.args.filter((arg) => !arg.startsWith("-")).join(" ");
    const result = yield* processes
      .run({
        command: input.context.executable,
        args: input.args,
        cwd: input.context.checkout,
        env: input.env,
        timeout: input.timeout,
        maxOutputBytes: OUTPUT_MAX_BYTES,
        outputMode: "truncate",
        timeoutBehavior: "timedOutResult",
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new HarnessError({
              reason: "verb-failed",
              detail: `The harness's ${verb} could not run: ${cause.message}`,
            }),
        ),
      );
    if (result.timedOut) {
      return yield* new HarnessError({
        reason: "verb-failed",
        detail: `The harness's ${verb} did not finish in ${Duration.format(Duration.fromInputUnsafe(input.timeout))}.`,
      });
    }
    const code = Number(result.code ?? -1);
    if (code !== 0 && !(input.acceptExitCodes ?? []).includes(code)) {
      return yield* new HarnessError({
        reason: "verb-failed",
        detail: `The harness's ${verb} failed (exit ${code}): ${failureMessage(result.stdout, result.stderr)}`,
      });
    }
    const decoded = parseVerbJson(result.stdout).pipe(
      Option.flatMap(Schema.decodeUnknownOption(input.schema)),
    );
    if (Option.isNone(decoded)) {
      return yield* new HarnessError({
        reason: "invalid-output",
        detail: `The harness's ${verb} did not print the JSON document T3 Code reads.`,
      });
    }
    return decoded.value as S["Type"];
  });

  const describe: HarnessService["Service"]["describe"] = Effect.fn("HarnessService.describe")(
    function* (input) {
      const projectRoot = yield* readProjectRoot(input.projectId);
      const checkout =
        input.worktreePath === undefined ? projectRoot : path.resolve(input.worktreePath);
      const { declared, home } = yield* harnessFor(projectRoot, checkout);
      const cache = {
        cachePath: yield* configuredCachePath(input.projectId),
        defaultCachePath: defaultCachePathFor(input.projectId),
      };
      if (declared === null)
        return {
          declared,
          approved: false,
          blocked: "not-declared",
          policyBy: null,
          ...cache,
        } as const;
      const approved = yield* isApproved(input.projectId, declared);
      const blocked =
        commandsOffBy !== undefined
          ? ("policy" as const)
          : !approved
            ? ("not-approved" as const)
            : (yield* executableIn(home, declared)) === null
              ? ("not-found" as const)
              : null;
      return { declared, approved, blocked, policyBy: commandsOffBy ?? null, ...cache };
    },
  );

  const update = (entry: LiveSession, patch: Partial<HarnessSession>) =>
    Effect.suspend(() => {
      entry.session = { ...entry.session, ...patch };
      return publish;
    });

  const endViewers = (entry: LiveSession) =>
    Effect.forEach(entry.viewers.values(), (revoked) => Deferred.succeed(revoked, undefined), {
      discard: true,
    }).pipe(Effect.andThen(Effect.sync(() => entry.viewers.clear())));

  // Written whole and renamed, so the harness's `mark` never reads half of it.
  const writeSessionFile = (entry: LiveSession) => {
    const target = path.join(entry.sessionPath, "session.json");
    return fileSystem
      .writeFileString(`${target}.part`, `${JSON.stringify(entry.file, null, 1)}\n`)
      .pipe(
        Effect.andThen(fileSystem.rename(`${target}.part`, target)),
        Effect.catchCause((cause) =>
          Effect.logWarning("could not write the harness session's session.json", { cause }),
        ),
      );
  };

  /** The marks the harness has written for this session; None when it has written none yet. */
  const countMarks = (entry: LiveSession) =>
    fileSystem.readFileString(path.join(entry.sessionPath, "marks.jsonl")).pipe(
      Effect.map((text) => text.split("\n").filter((line) => line.trim() !== "").length),
      Effect.option,
    );

  const finish = Effect.fnUntraced(function* (
    entry: LiveSession,
    patch: Partial<HarnessSession> & Pick<HarnessSession, "phase">,
  ) {
    entry.streamSocket = null;
    yield* endViewers(entry);
    const endedAt = yield* nowIso;
    const recorded = entry.file.recordingStartedAt !== null;
    entry.file = {
      ...entry.file,
      endedAt,
      recorded,
      recording: recorded ? entry.file.recording : null,
      error: patch.phase === "failed" ? (patch.error ?? null) : null,
    };
    yield* writeSessionFile(entry);
    const { progress: _progress, ...session } = entry.session;
    const counted = yield* countMarks(entry);
    entry.session = {
      ...session,
      ...patch,
      viewable: false,
      markCount: Option.getOrElse(counted, () => session.markCount),
      endedAt,
    };
    yield* publish;
  });

  const sessionEntry = (sessionId: string) => {
    for (const entry of live.values()) if (entry.session.id === sessionId) return entry;
    return undefined;
  };
  const requireEntry = (sessionId: string) =>
    Effect.suspend(() => {
      const entry = sessionEntry(sessionId);
      return entry === undefined
        ? Effect.fail(
            new HarnessError({
              reason: "session-not-found",
              detail: "T3 Code has no harness session with that id.",
            }),
          )
        : Effect.succeed(entry);
    });

  const start: HarnessService["Service"]["start"] = Effect.fn("HarnessService.start")(
    function* (input) {
      const context = yield* clear(input);
      const existing = live.get(context.checkout);
      // Checked and claimed in one step, so two starts of one checkout cannot both pass.
      if (claimed.has(context.checkout) || (existing !== undefined && isLive(existing.session))) {
        return yield* new HarnessError({
          reason: "session-running",
          detail: "This checkout already has a harness session. Stop it first.",
        });
      }
      claimed.add(context.checkout);
      return yield* startClaimed(input, context).pipe(
        Effect.ensuring(Effect.sync(() => claimed.delete(context.checkout))),
      );
    },
  );

  /** Keeps a checkout's newest session folders; a packet reads what is left. */
  const pruneSessions = Effect.fnUntraced(function* (sessionsPath: string) {
    const names = yield* fileSystem.readDirectory(sessionsPath);
    const dated = yield* Effect.forEach(names, (name) =>
      fileSystem.stat(path.join(sessionsPath, name)).pipe(
        Effect.map((info) => ({
          name,
          at: Option.match(info.mtime, { onNone: () => 0, onSome: (time) => time.getTime() }),
        })),
      ),
    );
    yield* Effect.forEach(
      dated.toSorted((a, b) => b.at - a.at).slice(KEPT_SESSIONS),
      ({ name }) => fileSystem.remove(path.join(sessionsPath, name), { recursive: true }),
      { discard: true },
    );
  });

  type Ended =
    | { readonly by: "run"; readonly code: number | null }
    | { readonly by: "stop" }
    | { readonly by: "idle" }
    | { readonly by: "screen"; readonly reason: string }
    | { readonly by: "never-ready" };

  /** Ends a running session nobody uses: it holds the GPU and a core for as long as it lives. */
  const untilIdle = Effect.fnUntraced(function* (entry: LiveSession, screen: HarnessScreen.Screen) {
    const limit = Duration.toMillis(Duration.fromInputUnsafe(IDLE_LIMITS[entry.session.by]));
    while (true) {
      yield* Effect.sleep(IDLE_CHECK_INTERVAL);
      const now = yield* Clock.currentTimeMillis;
      if (entry.connections > 0) entry.usedAt = now;
      const shot = yield* screen.lastScreenshotAt;
      if (Option.isSome(shot)) entry.usedAt = Math.max(entry.usedAt, shot.value);
      if (now - entry.usedAt >= limit) return { by: "idle" } as const satisfies Ended;
    }
  });

  /** A session from its desktop to its last process, as one scope: leaving it stops everything. */
  const playSession = Effect.fnUntraced(function* (entry: LiveSession, record: boolean) {
    const { context, sessionPath } = entry;
    const { id, by, net, streamed, claimId } = entry.session;
    yield* writeSessionFile(entry);
    // A `prepare` of this checkout that is still building finishes first.
    yield* checkoutLocks.withLock(context.checkout, Effect.void);
    // On a busy machine the desktop takes a while, and the harness says nothing until it is up.
    yield* update(entry, { progress: "Starting the session's desktop" });
    const screen = yield* screens.open({
      sessionId: id,
      sessionPath,
      streamPath: streamed ? `${HARNESS_STREAM_ROUTE_PREFIX}/${id}/` : null,
    });
    entry.env = { ...entry.env, ...screen.env };

    const log = yield* fileSystem
      .open(path.join(sessionPath, "run.log"), { flag: "a" })
      .pipe(Effect.mapError(() => unavailable("Could not open the session's run.log.")));
    const keep = (chunk: Uint8Array) => Effect.ignore(log.writeAll(chunk));
    const run = [context.executable, "session", "run", "--by", by, "--net", net].concat(
      claimId === undefined ? [] : ["--claim", claimId],
    );
    // `setpriv` has the kernel end the run if T3 Code dies without stopping it.
    const [command, ...args] =
      hostPlatform === "linux" ? ["setpriv", "--pdeathsig", "TERM", ...run] : run;
    const child = yield* spawner
      .spawn(
        ChildProcess.make(command!, args, {
          cwd: context.checkout,
          env: entry.env,
          extendEnv: true,
          stdin: "ignore",
          forceKillAfter: RUN_KILL_AFTER,
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new HarnessError({
              reason: "verb-failed",
              detail: `The harness's session run could not start: ${cause.message}`,
            }),
        ),
      );

    const ready = yield* Deferred.make<void>();
    const said = { error: null as string | null, log: [] as Array<string> };
    const remember = (line: string) =>
      Effect.sync(() => {
        if (line.trim() === "") return;
        said.log.push(line);
        if (said.log.length > 20) said.log.shift();
      });
    const errorLines = yield* child.stderr.pipe(
      Stream.tap(keep),
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach(remember),
      Effect.ignore,
      Effect.forkScoped,
    );
    const outputLines = yield* child.stdout.pipe(
      Stream.tap(keep),
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((text) => {
        const line = parseRunLine(text);
        if (Option.isNone(line)) return remember(text);
        if (typeof line.value.error === "string") said.error = line.value.error;
        if (line.value.ready === true) return Deferred.succeed(ready, undefined);
        return typeof line.value.phase === "string" && entry.session.phase === "starting"
          ? update(entry, { progress: line.value.phase.slice(0, 200) })
          : Effect.void;
      }),
      Effect.ignore,
      Effect.forkScoped,
    );

    const interrupted: Effect.Effect<Ended> = child.exitCode.pipe(
      Effect.map((code): Ended => ({ by: "run", code: Number(code) })),
      Effect.orElseSucceed((): Ended => ({ by: "run", code: null })),
      Effect.raceFirst(Effect.map(screen.failed, (reason): Ended => ({ by: "screen", reason }))),
      Effect.raceFirst(Effect.as(Deferred.await(entry.stopRequested), { by: "stop" } as const)),
    );
    const early = yield* Deferred.await(ready).pipe(
      Effect.andThen(screen.streamReady),
      Effect.as(null),
      Effect.timeoutOrElse({
        duration: READY_TIMEOUT,
        orElse: () => Effect.succeed<Ended>({ by: "never-ready" }),
      }),
      Effect.raceFirst(interrupted),
    );
    const ended =
      early ??
      (yield* Effect.gen(function* () {
        const recordingStartedAt = record ? yield* screen.record : null;
        entry.file = { ...entry.file, readyAt: yield* nowIso, recordingStartedAt };
        yield* writeSessionFile(entry);
        entry.streamSocket = screen.streamSocket;
        entry.usedAt = yield* Clock.currentTimeMillis;
        const { progress: _progress, ...session } = entry.session;
        entry.session = {
          ...session,
          phase: "running",
          viewable: streamed,
          recorded: record,
          recording: record ? path.join(sessionPath, RECORDING_FILE) : null,
        };
        yield* publish;
        return yield* Effect.raceFirst(interrupted, untilIdle(entry, screen));
      }));

    entry.streamSocket = null;
    yield* endViewers(entry);
    yield* update(entry, { phase: "stopping", viewable: false });
    if (ended.by === "run") {
      // Its last lines, the reason among them, can still be in the pipe when it exits.
      yield* Fiber.join(outputLines).pipe(
        Effect.andThen(Fiber.join(errorLines)),
        Effect.timeout("2 seconds"),
        Effect.ignore,
      );
    }
    return { ended, said };
  });

  const runSession = (entry: LiveSession, record: boolean) =>
    Effect.scoped(playSession(entry, record)).pipe(
      Effect.flatMap(({ ended, said }) => {
        const logs = `Its logs are in ${entry.sessionPath}.`;
        switch (ended.by) {
          case "stop":
            return finish(entry, { phase: "stopped" });
          case "idle":
            return finish(entry, {
              phase: "stopped",
              error:
                entry.session.by === "person"
                  ? "Stopped because nobody was watching it."
                  : "Stopped because it was not used for a while.",
            });
          case "screen":
            return finish(entry, {
              phase: "failed",
              error: `The session's screen failed: ${ended.reason}. ${logs}`,
            });
          case "never-ready":
            return finish(entry, {
              phase: "failed",
              error: `The harness did not say the game was ready within ${Duration.format(Duration.fromInputUnsafe(READY_TIMEOUT))}. ${logs}`,
            });
          case "run": {
            const wasReady = entry.file.readyAt !== null;
            if (ended.code === 0 && wasReady) {
              return finish(entry, { phase: "stopped", error: "The session ended on its own." });
            }
            const reason =
              said.error ??
              (said.log.slice(-3).join("\n").slice(-600) ||
                (ended.code === 0
                  ? "it ended before the game was ready."
                  : "it printed no reason."));
            return finish(entry, {
              phase: "failed",
              error: `The harness's session run failed${ended.code === null || ended.code === 0 ? "" : ` (exit ${ended.code})`}: ${reason}`,
            });
          }
        }
      }),
      Effect.catchTags({
        HarnessError: (error) => finish(entry, { phase: "failed", error: error.detail }),
      }),
      // The server going down ends the session like a stop; anything else is T3 Code's own fault.
      Effect.onExit((exit) =>
        Exit.isSuccess(exit)
          ? Effect.void
          : Exit.hasInterrupts(exit)
            ? finish(entry, { phase: "stopped" })
            : Effect.logError("a harness session failed unexpectedly", { cause: exit.cause }).pipe(
                Effect.andThen(
                  finish(entry, { phase: "failed", error: "T3 Code could not run the session." }),
                ),
              ),
      ),
      Effect.ignoreCause,
      Effect.ensuring(Deferred.succeed(entry.ended, undefined)),
      Effect.withSpan("HarnessService.runSession"),
    );

  const startClaimed = Effect.fnUntraced(function* (
    input: Parameters<HarnessService["Service"]["start"]>[0],
    context: CheckoutContext,
  ) {
    const slot = yield* reserveSlot(context);
    if (
      input.threadId !== undefined &&
      input.worktreePath !== undefined &&
      (!(yield* fileSystem
        .exists(context.checkout)
        .pipe(Effect.mapError(() => unavailable("Could not check the branch's worktree.")))) ||
        (yield* isLeftoverWorktreeFolder(fileSystem, path, context.checkout)))
    ) {
      const thread = yield* threads
        .getThreadShell(input.threadId)
        .pipe(Effect.mapError(() => unavailable("Could not read the thread's worktree.")));
      if (
        thread === null ||
        thread.projectId !== context.projectId ||
        thread.worktreePath !== context.checkout ||
        thread.branch === null
      ) {
        return yield* unavailable("The thread no longer has this worktree.");
      }
      const worktrees = yield* ThreadWorktreeRestore;
      yield* worktrees
        .restore(thread, "fail")
        .pipe(Effect.mapError((error) => unavailable(error.message)));
      if (
        !(yield* fileSystem
          .exists(path.join(context.checkout, ".git"))
          .pipe(Effect.orElseSucceed(() => false)))
      ) {
        return yield* unavailable("Could not restore the thread's worktree.");
      }
    }
    const id = HarnessSessionId.make(yield* random.uuidV4());
    const net = input.net ?? (input.by === "person" ? "direct" : "isolated");
    const record = input.record ?? net === "isolated";
    const env = yield* envFor(context, slot);
    const head = yield* processes
      .run({
        command: "git",
        args: ["rev-parse", "--verify", "HEAD"],
        cwd: context.checkout,
        env,
        timeout: "5 seconds",
        maxOutputBytes: 1024,
      })
      .pipe(
        Effect.map((result) => (result.code === 0 ? result.stdout.trim() : null)),
        Effect.orElseSucceed(() => null),
      );
    if (input.claim !== undefined && head !== input.claim.head) {
      return yield* new HarnessError({
        reason: "wrong-revision",
        detail: "The checkout no longer matches this review packet's revision.",
      });
    }
    const sessionsPath = path.join(env.T3CODE_OUTPUT_PATH, "sessions");
    const sessionPath = path.join(sessionsPath, id);
    yield* fileSystem
      .makeDirectory(sessionPath, { recursive: true })
      .pipe(
        Effect.mapError(() => unavailable(`Could not create the session folder ${sessionPath}.`)),
      );
    yield* Effect.ignore(pruneSessions(sessionsPath));
    const startedAt = yield* nowIso;
    const entry: LiveSession = {
      session: {
        id,
        projectId: context.projectId,
        worktreePath: context.checkout,
        threadId: input.threadId ?? null,
        ...(input.claim === undefined ? {} : { claimId: input.claim.id }),
        by: input.by,
        net,
        phase: "starting",
        outbound: net === "direct",
        streamed: input.by === "person",
        viewable: false,
        recorded: false,
        recording: null,
        markCount: 0,
        slot,
        startedAt,
        endedAt: null,
        error: null,
        packet: null,
      },
      context,
      env: { ...env, T3CODE_SESSION_PATH: sessionPath, SWAYSOCK: undefined, XAUTHORITY: undefined },
      sessionPath,
      file: {
        id,
        by: input.by,
        net,
        claim: input.claim?.id ?? null,
        head,
        startedAt,
        readyAt: null,
        endedAt: null,
        recorded: record,
        recording: record ? RECORDING_FILE : null,
        recordingStartedAt: null,
        error: null,
      },
      streamSocket: null,
      viewers: new Map(),
      connections: 0,
      usedAt: 0,
      stopRequested: yield* Deferred.make<void>(),
      ended: yield* Deferred.make<void>(),
    };
    live.set(context.checkout, entry);
    return { result: entry.session, run: runSession(entry, record) };
  }, publishAndRun);

  const stopEntry = (entry: LiveSession) =>
    Deferred.succeed(entry.stopRequested, undefined).pipe(
      Effect.andThen(Deferred.await(entry.ended)),
      Effect.andThen(Effect.sync(() => entry.session)),
    );

  const stop: HarnessService["Service"]["stop"] = Effect.fn("HarnessService.stop")(
    function* (input) {
      return yield* stopEntry(yield* requireEntry(input.sessionId));
    },
  );

  const noteUse = Effect.fnUntraced(function* (entry: LiveSession) {
    entry.usedAt = yield* Clock.currentTimeMillis;
    const counted = yield* countMarks(entry);
    if (Option.isSome(counted) && counted.value !== entry.session.markCount) {
      yield* update(entry, { markCount: counted.value });
    }
    return counted;
  });

  const mark: HarnessService["Service"]["mark"] = Effect.fn("HarnessService.mark")(function* (
    input,
  ) {
    const entry = yield* requireEntry(input.sessionId);
    if (entry.session.phase !== "running") {
      return yield* new HarnessError({
        reason: "session-not-found",
        detail: "The session is not running, so there is nothing to mark.",
      });
    }
    yield* reserveSlot(entry.context);
    yield* runVerb({
      context: entry.context,
      env: entry.env,
      args: [
        "mark",
        ...(input.lastSeconds === undefined ? [] : ["--last", String(input.lastSeconds)]),
        "--",
        input.note,
      ],
      timeout: VERB_TIMEOUTS.mark,
      schema: HarnessMarkOutput,
    });
    const before = entry.session.markCount;
    // A harness that keeps its marks elsewhere still gets this one counted.
    if (Option.isNone(yield* noteUse(entry))) yield* update(entry, { markCount: before + 1 });
    return entry.session;
  }, Effect.scoped);

  const touch: HarnessService["Service"]["touch"] = (sessionId) =>
    Effect.suspend(() => {
      const entry = sessionEntry(sessionId);
      return entry === undefined || entry.session.phase !== "running"
        ? Effect.void
        : Effect.asVoid(noteUse(entry));
    });

  const viewer: HarnessService["Service"]["viewer"] = Effect.fn("HarnessService.viewer")(
    function* (input) {
      const entry = yield* requireEntry(input.sessionId);
      if (entry.session.phase !== "running" || entry.streamSocket === null) {
        return yield* new HarnessError({
          reason: "not-streamed",
          detail: entry.session.streamed
            ? "The session's stream is not running."
            : "This session is not streamed.",
        });
      }
      const token = Hex.encode(yield* random.randomBytes(32));
      const revoked = yield* Deferred.make<void>();
      entry.viewers.set(token, revoked);
      yield* input.invalidated.pipe(
        Effect.raceFirst(Deferred.await(revoked)),
        Effect.andThen(
          Effect.sync(() => entry.viewers.delete(token)).pipe(
            Effect.andThen(Deferred.succeed(revoked, undefined)),
          ),
        ),
        Effect.forkIn(serviceScope),
      );
      return { path: `${HARNESS_STREAM_ROUTE_PREFIX}/${entry.session.id}/${token}/` };
    },
  );

  const streamTarget: HarnessService["Service"]["streamTarget"] = (sessionId, token) =>
    Effect.sync(() => {
      const entry = sessionEntry(sessionId);
      const revoked = entry?.viewers.get(token);
      if (entry === undefined || revoked === undefined || entry.streamSocket === null)
        return Option.none();
      return Option.some({
        socketPath: entry.streamSocket,
        basePath: `${HARNESS_STREAM_ROUTE_PREFIX}/${entry.session.id}/`,
        revoked: Deferred.await(revoked),
        watching: (connection) =>
          Effect.acquireUseRelease(
            Effect.sync(() => {
              entry.connections += 1;
            }),
            () => connection,
            () =>
              Effect.map(Clock.currentTimeMillis, (now) => {
                entry.connections -= 1;
                entry.usedAt = now;
              }),
          ),
      });
    });

  const doctor: HarnessService["Service"]["doctor"] = Effect.fn("HarnessService.doctor")(function* (
    input,
  ) {
    const context = yield* clear(input);
    const output = yield* runVerb({
      context,
      env: yield* envFor(context, yield* reserveSlot(context)),
      args: ["doctor", "--json"],
      timeout: VERB_TIMEOUTS.doctor,
      schema: HarnessDoctorOutput,
      acceptExitCodes: [1],
    });
    const rows: ReadonlyArray<HarnessDoctorRow> = Array.isArray(output)
      ? output
      : "rows" in output
        ? (output as { readonly rows: ReadonlyArray<HarnessDoctorRow> }).rows
        : (output as { readonly dependencies: ReadonlyArray<HarnessDoctorRow> }).dependencies;
    const all = [...(yield* screens.doctor), ...rows];
    return { rows: all, ready: all.every(isHarnessDoctorRowReady) };
  }, Effect.scoped);

  const setup: HarnessService["Service"]["setup"] = Effect.fn("HarnessService.setup")(
    function* (input) {
      const context = yield* clear(input);
      const running = setups.get(context.projectId);
      if (running?.phase === "running") return running;
      return yield* startSetup(context);
    },
  );

  const startSetup = Effect.fnUntraced(function* (context: CheckoutContext) {
    const env = yield* envFor(context, yield* reserveSlot(context));
    const state: HarnessSetupState = {
      projectId: context.projectId,
      phase: "running",
      startedAt: yield* nowIso,
      endedAt: null,
      error: null,
    };
    setups.set(context.projectId, state);
    const settle = Effect.fn("HarnessService.settleSetup")(function* (error: string | null) {
      setups.set(context.projectId, {
        ...state,
        phase: error === null ? "succeeded" : "failed",
        endedAt: yield* nowIso,
        error,
      });
      yield* publish;
    });
    const run = screens.setup.pipe(
      Effect.andThen(
        runVerb({
          context,
          env,
          args: ["setup"],
          timeout: VERB_TIMEOUTS.setup,
          schema: Schema.Unknown,
        }),
      ),
      Effect.matchEffect({
        onSuccess: () => settle(null),
        onFailure: (error) => settle(error.detail),
      }),
      Effect.onInterrupt(() => settle("The setup was interrupted.")),
    );
    return { result: state, run };
  }, publishAndRun);

  const prepareNow = Effect.fn("HarnessService.prepare")(function* (
    input: Parameters<HarnessService["Service"]["prepareInBackground"]>[0],
  ) {
    const context = yield* clear(input);
    const env = yield* envFor(context, yield* reserveSlot(context));
    yield* checkoutLocks.withLock(
      context.checkout,
      runVerb({
        context,
        env,
        args: ["prepare"],
        timeout: VERB_TIMEOUTS.prepare,
        schema: Schema.Unknown,
      }),
    );
  }, Effect.scoped);
  const prepareInBackground: HarnessService["Service"]["prepareInBackground"] = (input) =>
    prepareNow(input).pipe(
      Effect.catchTags({
        HarnessError: (error) =>
          // A project without a harness, or one nobody approved, simply gets no prepare.
          error.reason === "not-declared" || error.reason === "not-approved"
            ? Effect.void
            : Effect.logWarning("the harness's prepare failed", { detail: error.detail }),
      }),
      Effect.forkIn(serviceScope),
      Effect.asVoid,
    );

  const packet: HarnessService["Service"]["packet"] = Effect.fn("HarnessService.packet")(function* (
    input,
  ) {
    const context = yield* clear(input);
    const env = yield* envFor(context, yield* reserveSlot(context));
    const output = yield* checkoutLocks.withLock(
      context.checkout,
      runVerb({
        context,
        env,
        args: ["packet"],
        timeout: VERB_TIMEOUTS.packet,
        schema: HarnessPacketOutput,
      }),
    );
    const named = output.packet ?? output.directory ?? output.path ?? null;
    const outputPath = env.T3CODE_OUTPUT_PATH;
    // The harness may name packet.json itself rather than its folder.
    const resolved =
      named === null
        ? path.join(outputPath, "packet")
        : path.resolve(
            context.checkout,
            named.endsWith("packet.json") ? path.dirname(named) : named,
          );
    return { directory: resolved };
  }, Effect.scoped);

  const commandEnv: HarnessService["Service"]["commandEnv"] = (sessionId) =>
    Effect.sync(() => {
      const entry = sessionEntry(sessionId);
      if (entry === undefined || entry.session.phase !== "running") return Option.none();
      const vars: Record<string, string> = {};
      for (const [name, value] of Object.entries(entry.env)) {
        const named =
          name.startsWith("T3CODE_") || name === "DISPLAY" || name === "WAYLAND_DISPLAY";
        if (named && value !== undefined) vars[name] = value;
      }
      return Option.some(vars);
    });

  const notePacket: HarnessService["Service"]["notePacket"] = (sessionId, outcome) =>
    Effect.suspend(() => {
      const entry = sessionEntry(sessionId);
      return entry === undefined ? Effect.void : update(entry, { packet: outcome });
    });

  const setCachePath: HarnessService["Service"]["setCachePath"] = Effect.fn(
    "HarnessService.setCachePath",
  )(function* (input) {
    yield* readProjectRoot(input.projectId);
    if (input.cachePath === null) {
      yield* sql`DELETE FROM harness_projects WHERE project_id = ${input.projectId}`.pipe(
        Effect.mapError(() => unavailable("Could not reset the project's harness cache folder.")),
      );
    } else {
      const chosen = path.resolve(expandHomePath(input.cachePath, homeDirectory));
      if (!path.isAbsolute(expandHomePath(input.cachePath, homeDirectory))) {
        return yield* new HarnessError({
          reason: "invalid-cache-path",
          detail: "The harness cache folder must be an absolute path.",
        });
      }
      const info = yield* fileSystem.stat(chosen).pipe(Effect.option);
      if (Option.isSome(info) && info.value.type !== "Directory") {
        return yield* new HarnessError({
          reason: "invalid-cache-path",
          detail: `${chosen} is not a folder.`,
        });
      }
      yield* sql`
        INSERT INTO harness_projects (project_id, cache_path) VALUES (${input.projectId}, ${chosen})
        ON CONFLICT (project_id) DO UPDATE SET cache_path = excluded.cache_path
      `.pipe(
        Effect.mapError(() => unavailable("Could not save the project's harness cache folder.")),
      );
    }
    return yield* describe({ projectId: input.projectId });
  });

  const releaseCheckout: HarnessService["Service"]["releaseCheckout"] = Effect.fn(
    "HarnessService.releaseCheckout",
  )(function* (worktreePath) {
    const checkout = path.resolve(worktreePath);
    const entry = live.get(checkout);
    if (entry !== undefined) {
      yield* stopEntry(entry);
      live.delete(checkout);
      yield* publish;
    }
    const outputPath = yield* outputPathFor(checkout);
    yield* fileSystem.remove(outputPath, { recursive: true, force: true }).pipe(Effect.ignoreCause);
  });

  // Every removal of a checkout, by whichever code, stops its session first.
  const removalHooks = yield* Effect.serviceOption(CheckoutRemovalHooks.CheckoutRemovalHooks);
  if (Option.isSome(removalHooks)) yield* removalHooks.value.register(releaseCheckout);

  return HarnessService.of({
    describe,
    snapshot: Effect.sync(currentSnapshot),
    activeCheckouts: Effect.sync(() => [
      ...new Set(Array.from(reservations, (entry) => entry.checkout)),
    ]),
    changes: SubscriptionRef.changes(snapshotRef),
    start,
    stop,
    mark,
    touch,
    viewer,
    streamTarget,
    doctor,
    setup,
    prepareInBackground,
    packet,
    commandEnv,
    notePacket,
    releaseCheckout,
    setCachePath,
  });
});

export const layer = Layer.effect(HarnessService, make);

/**
 * One instance for the whole server: the worktree setup hook and the routes both use it, and
 * layer memoization shares it only when they name this same value.
 */
export const layerLive = layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      LayoutCommandApprovals.layer,
      ManagedPolicy.layer,
      ProjectStore.layer,
      ProjectionStore.layer,
      ProcessRunner.layer,
      HarnessScreen.layer.pipe(Layer.provide(ProcessRunner.layer)),
    ),
  ),
);
