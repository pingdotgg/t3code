import { ForkUpdaterStage, NonNegativeInt, type ForkUpdaterProgress } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";

export const ForkUpdateStatusStage = Schema.Struct({
  id: ForkUpdaterStage,
  startedAt: Schema.Number,
  finishedAt: Schema.NullOr(Schema.Number),
});

export const ForkUpdateStatus = Schema.Struct({
  version: Schema.Literal(1),
  runId: Schema.String,
  pid: Schema.Int,
  pgid: Schema.Int,
  command: Schema.String,
  logPath: Schema.String,
  startedAt: Schema.Number,
  finishedAt: Schema.NullOr(Schema.Number),
  result: Schema.Literals(["running", "succeeded", "failed", "cancelled"]),
  error: Schema.NullOr(Schema.String),
  detail: Schema.NullOr(Schema.String),
  builtSha: Schema.NullOr(Schema.String),
  stages: Schema.Array(ForkUpdateStatusStage),
});
export type ForkUpdateStatus = typeof ForkUpdateStatus.Type;

const decodeForkUpdateStatus = Schema.decodeUnknownEffect(Schema.fromJsonString(ForkUpdateStatus));

export const forkUpdateStageOrder = [
  "merge",
  "build",
  "prepare",
  "package",
  "install",
  "relaunch",
] as const;
export const forkUpdateStageWeights = {
  merge: 3,
  build: 26,
  prepare: 5,
  package: 81,
  install: 8,
  relaunch: 3,
} as const;
const totalStageWeight = Object.values(forkUpdateStageWeights).reduce(
  (total, weight) => total + weight,
  0,
);

export function progressFor(status: ForkUpdateStatus, nowMillis: number): ForkUpdaterProgress {
  const current = status.stages.at(-1);
  const stage = current?.id ?? "merge";
  const stageIndex = Math.max(0, forkUpdateStageOrder.indexOf(stage));
  const before = forkUpdateStageOrder
    .slice(0, stageIndex)
    .reduce((total, id) => total + forkUpdateStageWeights[id], 0);
  const elapsedSeconds = current ? Math.max(0, nowMillis / 1000 - current.startedAt) : 0;
  const weight = forkUpdateStageWeights[stage];
  return {
    stage,
    stageIndex: NonNegativeInt.make(stageIndex),
    stageCount: NonNegativeInt.make(forkUpdateStageOrder.length),
    fraction: (before + Math.min(elapsedSeconds, weight * 0.95)) / totalStageWeight,
  };
}

export function forkUpdateProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

export const readForkUpdateStatus = Effect.fn("forkUpdateStatus.readForkUpdateStatus")(
  function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const home = yield* HostProcess.HomeDirectory;
    const environment = yield* HostProcess.Environment;
    const statusPath = environment.T3_FORK_UPDATE_STATUS ?? `${home}/.t3/fork-update-status.json`;
    const raw = yield* fileSystem.readFileString(statusPath).pipe(Effect.option);
    if (Option.isNone(raw)) return null;
    return yield* decodeForkUpdateStatus(raw.value).pipe(Effect.orElseSucceed(() => null));
  },
);
