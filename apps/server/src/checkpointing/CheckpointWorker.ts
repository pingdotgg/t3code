import { CheckpointRef } from "@t3tools/contracts/baseSchemas";
import { ProjectTrackedFolder } from "@t3tools/contracts/project";
import { VcsError } from "@t3tools/contracts/vcs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import type { VcsCaptureCheckpointInput, VcsCheckpointRange } from "../vcs/VcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";

const Range = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
  fromCapturedAt: Schema.String,
  startHead: Schema.String,
  endHead: Schema.String,
  unchanged: Schema.Boolean,
});
const Refs = {
  cwd: Schema.String,
  fromCheckpointRef: CheckpointRef,
  toCheckpointRef: CheckpointRef,
  range: Schema.optionalKey(Range),
};

const Cwd = Schema.Struct({ cwd: Schema.String });
const CaptureInput = Schema.Struct({
  cwd: Schema.String,
  checkpointRef: CheckpointRef,
  previousCheckpointRef: Schema.optionalKey(CheckpointRef),
  excludePaths: Schema.optionalKey(Schema.Array(Schema.String)),
});
const DiffInput = Schema.Struct({
  ...Refs,
  fallbackFromToHead: Schema.Boolean,
  ignoreWhitespace: Schema.Boolean,
  format: Schema.Literals(["patch", "numstat"]),
  excludePaths: Schema.optionalKey(Schema.Array(Schema.String)),
});
const AuthoredPathsInput = Schema.Struct(Refs);

const Request = Schema.Union([
  Schema.TaggedStruct("captureCheckpoint", { id: Schema.Number, input: CaptureInput }),
  // Runs what the last capture of `cwd` that timed out while staging left to prepare.
  Schema.TaggedStruct("prepareObjects", { id: Schema.Number, input: Cwd }),
  Schema.TaggedStruct("diffCheckpoints", { id: Schema.Number, input: DiffInput }),
  Schema.TaggedStruct("listAuthoredPaths", { id: Schema.Number, input: AuthoredPathsInput }),
  Schema.TaggedStruct("discoverFolders", { id: Schema.Number, input: Cwd }),
  Schema.TaggedStruct("cancel", { id: Schema.Number }),
]);
export type Request = typeof Request.Type;

const Result = Schema.Union([
  Schema.TaggedStruct("range", { value: Schema.NullOr(Range) }),
  Schema.TaggedStruct("done", {}),
  Schema.TaggedStruct("diff", { value: Schema.String }),
  Schema.TaggedStruct("paths", { value: Schema.NullOr(Schema.Array(Schema.String)) }),
  Schema.TaggedStruct("folders", { value: Schema.Array(ProjectTrackedFolder) }),
]);
export type Result = typeof Result.Type;

const WorkerSpan = Schema.Struct({
  id: Schema.String,
  parent: Schema.NullOr(Schema.String),
  name: Schema.String,
  start: Schema.BigIntFromString,
  end: Schema.BigIntFromString,
  attributes: Schema.Record(Schema.String, Schema.Json),
  outcome: Schema.Literals(["success", "failure", "interrupt"]),
});
export type WorkerSpan = typeof WorkerSpan.Type;

const Response = Schema.Union([
  Schema.TaggedStruct("ready", {}),
  Schema.TaggedStruct("exit", {
    id: Schema.Number,
    exit: Schema.Exit(Result, VcsError, Schema.Defect()),
    /** The capture left work for `prepareObjects`. */
    prepare: Schema.Boolean,
    spans: Schema.Array(WorkerSpan),
  }),
]);

const RequestLine = Schema.fromJsonString(Request);
const ResponseLine = Schema.fromJsonString(Schema.toCodecJson(Response));
const encodeRequest = Schema.encodeEffect(RequestLine);
const decodeResponse = Schema.decodeEffect(ResponseLine);
export const decodeRequest = Schema.decodeEffect(RequestLine);
export const encodeResponse = Schema.encodeEffect(ResponseLine);

type Operation = Exclude<Request, { readonly _tag: "cancel" }>;
type OperationInput = Operation extends infer O
  ? O extends Operation
    ? Omit<O, "id">
    : never
  : never;

/** The worker is not running, or stopped before it answered. */
class CheckpointWorkerUnavailable extends Schema.TaggedError<CheckpointWorkerUnavailable>()(
  "CheckpointWorkerUnavailable",
  {},
) {}

export interface CheckpointWorkerShape {
  /** Starts the worker in the background, so it is ready when the turn ends. */
  readonly warm: Effect.Effect<void>;
  // Each runs `local`, the same work in this process, while there is no worker.
  readonly captureCheckpoint: (
    input: VcsCaptureCheckpointInput,
    local: Effect.Effect<VcsCheckpointRange | null, VcsError>,
  ) => Effect.Effect<VcsCheckpointRange | null, VcsError>;
  readonly diffCheckpoints: (
    input: typeof DiffInput.Type,
    local: Effect.Effect<string, VcsError>,
  ) => Effect.Effect<string, VcsError>;
  readonly listAuthoredPaths: (
    input: typeof AuthoredPathsInput.Type,
    local: Effect.Effect<ReadonlySet<string> | null, VcsError>,
  ) => Effect.Effect<ReadonlySet<string> | null, VcsError>;
  readonly discoverFolders: (
    workspaceRoot: string,
    local: Effect.Effect<ReadonlyArray<ProjectTrackedFolder>>,
  ) => Effect.Effect<ReadonlyArray<ProjectTrackedFolder>>;
}

/**
 * Runs a turn-end checkpoint's Git commands and file reads in a process of its own. Each needs
 * several event loop turns to start, read and finish, and a busy server's turns are long, so a
 * checkpoint run here waits for hundreds of them. The worker's loop is free, and the server only
 * waits for its answers.
 */
export const CheckpointWorker = Context.Reference<CheckpointWorkerShape>(
  "t3/checkpointing/CheckpointWorker",
  {
    defaultValue: () => ({
      warm: Effect.void,
      captureCheckpoint: (_input, local) => local,
      diffCheckpoints: (_input, local) => local,
      listAuthoredPaths: (_input, local) => local,
      discoverFolders: (_workspaceRoot, local) => local,
    }),
  },
);

// The worker has no exporter of its own, so its spans and Git metrics are recorded here.
const recordSpans = Effect.fnUntraced(function* (spans: ReadonlyArray<WorkerSpan>) {
  const parent = yield* Effect.option(Effect.currentSpan);
  const tracer = yield* Tracer.Tracer;
  const recorded = new Map<string, Tracer.Span>();
  for (const span of spans) {
    const operation = span.attributes["git.operation"];
    if (span.name === VcsProcess.GIT_SPAN && typeof operation === "string") {
      yield* VcsProcess.recordGitCommand(
        operation,
        span.attributes["git.failed"] === true ? "failure" : span.outcome,
        Duration.nanos(span.end - span.start),
      );
    }
    if (Option.isNone(parent)) continue;
    const copy = tracer.span({
      name: span.name,
      parent: Option.some(
        (span.parent === null ? undefined : recorded.get(span.parent)) ?? parent.value,
      ),
      annotations: Context.empty(),
      links: [],
      startTime: span.start,
      kind: "internal",
      root: false,
      sampled: parent.value.sampled,
    });
    recorded.set(span.id, copy);
    for (const [key, value] of Object.entries(span.attributes)) copy.attribute(key, value);
    copy.end(
      span.end,
      span.outcome === "success"
        ? Exit.void
        : span.outcome === "interrupt"
          ? Exit.interrupt()
          : Exit.fail("Failed in the checkpoint worker."),
    );
  }
});

type Answer = Extract<typeof Response.Type, { readonly _tag: "exit" }>;
interface Running {
  readonly requests: Queue.Queue<string>;
  readonly pending: Map<number, Deferred.Deferred<Answer, CheckpointWorkerUnavailable>>;
}

const make = Effect.gen(function* () {
  if ((yield* HostProcess.Platform) !== "linux") return CheckpointWorker.defaultValue();
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const environment = yield* HostProcess.Environment;
  const executable = yield* HostProcess.ExecutablePath;
  const scope = yield* Effect.scope;
  const fromSource = import.meta.url.endsWith(".ts");
  // A single executable hosts the worker itself; it has no sibling script.
  const args = (yield* HostProcess.IsExecutable)
    ? ["__checkpoint-worker"]
    : [
        yield* path.fromFileUrl(
          new URL(
            fromSource ? "../checkpoint-worker.ts" : "./checkpoint-worker.mjs",
            import.meta.url,
          ),
        ),
      ];

  let starting = false;
  let running: Running | undefined;
  let nextId = 0;

  const host = Effect.gen(function* () {
    const requests = yield* Queue.unbounded<string>();
    const worker: Running = { requests, pending: new Map() };
    const child = yield* spawner.spawn(
      ChildProcess.make(executable, args, {
        env: {
          ...VcsProcess.ceilingDirectoriesEnv(environment, baseDir, "linux"),
          ELECTRON_RUN_AS_NODE: "1",
          NODE_OPTIONS: undefined,
          WATCH_REPORT_DEPENDENCIES: undefined,
        },
        extendEnv: true,
        stdin: Stream.fromQueue(requests).pipe(Stream.encodeText),
        stderr: "inherit",
        forceKillAfter: "5 seconds",
      }),
    );
    yield* child.stdout.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.mapEffect((line) => decodeResponse(line)),
      Stream.runForEach((response) => {
        if (response._tag === "ready") {
          running = worker;
          return Effect.void;
        }
        const answer = worker.pending.get(response.id);
        worker.pending.delete(response.id);
        return answer === undefined ? Effect.void : Deferred.succeed(answer, response);
      }),
      Effect.ensuring(
        Effect.suspend(() => {
          running = undefined;
          return Effect.forEach(
            worker.pending.values(),
            (answer) => Deferred.fail(answer, new CheckpointWorkerUnavailable()),
            { discard: true },
          );
        }),
      ),
    );
  }).pipe(
    Effect.scoped,
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.void
        : Effect.logWarning("The checkpoint worker stopped; checkpoints run in the server.", {
            cause,
          }),
    ),
    Effect.ensuring(
      Effect.sync(() => {
        starting = false;
      }),
    ),
    Effect.withTracerEnabled(false),
  );

  const warm = Effect.suspend(() => {
    if (starting) return Effect.void;
    starting = true;
    return Effect.asVoid(Effect.forkIn(host, scope));
  });

  const request = Effect.fn("CheckpointWorker.request")(function* (operation: OperationInput) {
    const worker = running;
    if (worker === undefined) return yield* new CheckpointWorkerUnavailable();
    const id = nextId++;
    const line = yield* encodeRequest({ ...operation, id }).pipe(Effect.orDie);
    const cancel = yield* encodeRequest({ _tag: "cancel", id }).pipe(Effect.orDie);
    const answer = yield* Deferred.make<Answer, CheckpointWorkerUnavailable>();
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        if (running !== worker) return Effect.fail(new CheckpointWorkerUnavailable());
        worker.pending.set(id, answer);
        Queue.offerUnsafe(worker.requests, `${line}\n`);
        return restore(Deferred.await(answer)).pipe(
          // The caller holds the folder's lock, so it leaves only once the worker is done with it.
          Effect.onInterrupt(() => {
            Queue.offerUnsafe(worker.requests, `${cancel}\n`);
            return Effect.ignore(Deferred.await(answer));
          }),
        );
      }),
    ).pipe(Effect.tap(({ spans }) => recordSpans(spans)));
  });

  /** The result with `tag`, which the operation always answers with, or `local`'s. */
  const run = <K extends Result["_tag"], A, E>(
    operation: OperationInput,
    tag: K,
    local: Effect.Effect<A, E>,
    use: (result: Extract<Result, { readonly _tag: K }>) => A,
    onAnswer: (answer: Answer) => void = () => {},
  ): Effect.Effect<A, E | VcsError> =>
    request(operation).pipe(
      Effect.tap((answer) => Effect.sync(() => onAnswer(answer))),
      Effect.asSome,
      Effect.catchTags({ CheckpointWorkerUnavailable: () => Effect.succeedNone }),
      Effect.flatMap((answer): Effect.Effect<A, E | VcsError> =>
        Option.isNone(answer)
          ? local
          : Effect.flatMap(answer.value.exit, (result) =>
              result._tag === tag
                ? Effect.succeed(use(result as Extract<Result, { readonly _tag: K }>))
                : Effect.die(new Error(`The checkpoint worker answered with ${result._tag}.`)),
            ),
      ),
    );

  return {
    warm,
    captureCheckpoint: ({ onStagingTimeout, ...input }, local) =>
      run(
        { _tag: "captureCheckpoint", input },
        "range",
        local,
        ({ value }) => value,
        ({ prepare }) => {
          if (!prepare) return;
          onStagingTimeout?.(
            // Interrupted rather than done, so the folder's next capture may prepare again.
            run(
              { _tag: "prepareObjects", input: { cwd: input.cwd } },
              "done",
              Effect.interrupt,
              () => undefined,
            ),
          );
        },
      ),
    diffCheckpoints: (input, local) =>
      run({ _tag: "diffCheckpoints", input }, "diff", local, ({ value }) => value),
    listAuthoredPaths: (input, local) =>
      run({ _tag: "listAuthoredPaths", input }, "paths", local, ({ value }) =>
        value === null ? null : new Set(value),
      ),
    discoverFolders: (workspaceRoot, local) =>
      run(
        { _tag: "discoverFolders", input: { cwd: workspaceRoot } },
        "folders",
        local,
        ({ value }) => value,
      ).pipe(Effect.catch(() => local)),
  } satisfies CheckpointWorkerShape;
});

export const layer = Layer.effect(CheckpointWorker, make);
