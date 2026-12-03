import * as NodeOS from "node:os";

import {
  NonNegativeInt,
  PositiveInt,
  RefereeBlocking,
  refereeModeKind,
  type RefereeStatus,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { ProcessRunner } from "../processRunner.ts";

const MEM_STEP_BYTES = 256 * 1024 * 1024;
const MAX_VISIBLE_JOBS = 8;

const JobFields = {
  id: Schema.String,
  kind: Schema.String,
  session_id: Schema.String,
};

const StartedAt = Schema.String.check(
  Schema.makeFilter((value) => Number.isFinite(Date.parse(value)), { expected: "a timestamp" }),
);
const RunningJob = Schema.Struct({
  ...JobFields,
  state: Schema.Literal("running"),
  started_at: StartedAt,
});
const NonRunningJob = Schema.Struct({
  state: Schema.String.check(Schema.makeFilter((state) => state !== "running")),
});

const StatusDocument = Schema.Struct({
  referee: Schema.Struct({ advisory: Schema.optionalKey(Schema.Boolean) }),
  mode: Schema.Struct({
    mode: Schema.String,
    setting: Schema.String,
    held: Schema.optionalKey(Schema.Boolean),
    reason: Schema.String,
    advisory: Schema.optionalKey(Schema.Boolean),
    limits: Schema.Struct({ admit_jobs: Schema.Boolean }),
  }),
  budget: Schema.Struct({
    agents_memory_bytes: NonNegativeInt,
    free_bytes: NonNegativeInt,
  }),
  jobs: Schema.optionalKey(Schema.Array(Schema.Union([RunningJob, NonRunningJob]))),
  queue: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        ...JobFields,
        position: PositiveInt,
        blocking: Schema.String,
        reason: Schema.String,
        enqueued_at: Schema.String,
      }),
    ),
  ),
  sessions: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ session_id: Schema.String, label: Schema.String, cwd: Schema.String }),
    ),
  ),
});

const decodeStatusDocument = Schema.decodeUnknownOption(StatusDocument);
const parseOutput = Schema.decodeOption(Schema.fromJsonString(Schema.Unknown));
const isRunning = Schema.is(RunningJob);
const isKnownBlocking = Schema.is(RefereeBlocking);
const unreadable = { status: "unreadable" } as const;

export class RefereeReader extends Context.Service<
  RefereeReader,
  { readonly changes: Stream.Stream<RefereeStatus> }
>()("t3/referee/RefereeReader") {}

export const unavailable: RefereeReader["Service"] = { changes: Stream.succeed(unreadable) };

// Go timestamps can differ below the millisecond that Date.parse preserves.
const compareStartedAt = (left: typeof RunningJob.Type, right: typeof RunningJob.Type) =>
  Date.parse(left.started_at) - Date.parse(right.started_at) ||
  Number(left.started_at.match(/\.\d+/)?.[0] ?? 0) -
    Number(right.started_at.match(/\.\d+/)?.[0] ?? 0);

const floorMemory = (bytes: number) => Math.floor(bytes / MEM_STEP_BYTES) * MEM_STEP_BYTES;

export function trimRefereeStatus(document: unknown): RefereeStatus {
  const decoded = decodeStatusDocument(document);
  if (Option.isNone(decoded)) return unreadable;
  const { referee, mode, budget, sessions = [], jobs = [], queue = [] } = decoded.value;
  if (referee.advisory || mode.advisory)
    return { status: "absent", reason: "unsupported-platform" };

  const sessionsById = new Map(sessions.map((session) => [session.session_id, session]));
  const sessionFields = (id: string) => {
    const session = sessionsById.get(id);
    return { sessionLabel: session?.label ?? "", cwd: session?.cwd ?? "" };
  };
  const running = jobs.filter(isRunning);
  return {
    status: "present",
    mode: {
      name: mode.mode,
      kind: refereeModeKind(mode.mode),
      held: mode.held ?? mode.setting !== "auto",
      reason: mode.reason,
      admitJobs: mode.limits.admit_jobs,
    },
    memory: {
      budgetBytes: floorMemory(budget.agents_memory_bytes),
      freeBytes: floorMemory(budget.free_bytes),
    },
    runningCount: running.length,
    runningGateCount: running.filter((job) => job.kind === "gate").length,
    running: running
      .toSorted(compareStartedAt)
      .slice(0, MAX_VISIBLE_JOBS)
      .map((job) => ({
        id: job.id,
        kind: job.kind,
        ...sessionFields(job.session_id),
        startedAt: job.started_at,
      })),
    queuedCount: queue.length,
    queue: queue
      .toSorted((left, right) => left.position - right.position)
      .slice(0, MAX_VISIBLE_JOBS)
      .map((job) => ({
        id: job.id,
        kind: job.kind,
        ...sessionFields(job.session_id),
        position: job.position,
        blocking: isKnownBlocking(job.blocking) ? job.blocking : "other",
        reason: job.reason,
        enqueuedAt: job.enqueued_at,
      })),
  };
}

export const make = Effect.fn("RefereeReader.make")(function* (options?: {
  readonly interval?: Duration.Input;
}): Effect.fn.Return<RefereeReader["Service"], never, ProcessRunner | Scope.Scope> {
  const platform = yield* HostProcess.Platform;
  if (platform !== "linux") {
    return RefereeReader.of({
      changes: Stream.succeed({
        status: "absent",
        reason: platform === "darwin" ? "mac" : "unsupported-platform",
      }),
    });
  }

  const runner = yield* ProcessRunner;
  let lastKind: string | undefined;
  const read = Effect.gen(function* () {
    const status = yield* runner
      .run({
        command: "dp",
        args: ["referee", "status", "--json"],
        cwd: NodeOS.homedir(),
        timeout: "4 seconds",
        maxOutputBytes: 1024 * 1024,
      })
      .pipe(
        Effect.match({
          onFailure: (error): RefereeStatus =>
            error._tag === "ProcessSpawnError"
              ? { status: "absent", reason: "dp-missing" }
              : unreadable,
          onSuccess: (output): RefereeStatus => {
            if (output.timedOut) return unreadable;
            if (output.code === 69) return { status: "absent", reason: "not-running" };
            if (output.code !== 0 || output.stdoutInvalidUtf8) return unreadable;

            const document = parseOutput(output.stdout);
            return Option.isNone(document) ? unreadable : trimRefereeStatus(document.value);
          },
        }),
      );
    const kind = status.status === "absent" ? status.reason : status.status;
    if (kind !== lastKind && (lastKind !== undefined || kind !== "present")) {
      yield* Effect.logWarning("Dispatch referee status changed", { status: kind });
    }
    lastKind = kind;
    return status;
  });

  const changes = yield* Stream.fromEffectSchedule(
    read,
    Schedule.spaced(options?.interval ?? "5 seconds"),
  ).pipe(
    Stream.changesWith((previous, next) => JSON.stringify(previous) === JSON.stringify(next)),
    Stream.share({ capacity: 1, strategy: "sliding", replay: 1 }),
  );
  return RefereeReader.of({ changes });
});

export const layer = Layer.effect(RefereeReader, make());
