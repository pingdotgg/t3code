// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import * as Schema from "effect/Schema";
import { NonNegativeInt, PositiveInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const SWARM_MAX_TASKS = 100;
export const SWARM_MAX_CONCURRENT_WORKERS = 8;
export const SWARM_DEFAULT_CONCURRENT_WORKERS = 4;
export const SWARM_DEFAULT_USAGE_STOP_PERCENT = 80;
export const SWARM_MAX_PROBE_TASKS = 10;

const Target = Schema.Struct({ instanceId: ProviderInstanceId, model: TrimmedNonEmptyString });
const Title = TrimmedNonEmptyString.check(Schema.isMaxLength(240));
const Task = Schema.Struct({
  title: Title,
  prompt: TrimmedNonEmptyString.check(Schema.isMaxLength(16_000)),
  target: Target,
  probe: Schema.optionalKey(Schema.Boolean),
});
const Concurrency = PositiveInt.check(Schema.isLessThanOrEqualTo(SWARM_MAX_CONCURRENT_WORKERS));
const Ceiling = PositiveInt.check(Schema.isLessThanOrEqualTo(100));

export const SwarmPlan = Schema.Struct({
  title: Title,
  tasks: Schema.Array(Task).check(Schema.isMinLength(1), Schema.isMaxLength(SWARM_MAX_TASKS)),
  verifier: Schema.optionalKey(Target),
  maxConcurrentWorkers: Schema.optionalKey(Concurrency),
  usageStopPercent: Schema.optionalKey(Ceiling),
});
export type SwarmPlan = typeof SwarmPlan.Type;

export const SwarmTask = Schema.Struct({
  id: TrimmedNonEmptyString,
  ...Task.fields,
  probe: Schema.Boolean,
  state: Schema.Literals([
    "queued",
    "starting",
    "working",
    "awaitingVerification",
    "verifying",
    "completed",
    "failed",
    "cancelled",
  ]),
  workerThreadId: Schema.optionalKey(ThreadId),
  verifierThreadId: Schema.optionalKey(ThreadId),
  detail: Schema.optionalKey(Schema.String),
});
export type SwarmTask = typeof SwarmTask.Type;

export const SwarmSummary = Schema.Struct({
  id: TrimmedNonEmptyString,
  threadId: ThreadId,
  title: Title,
  status: Schema.Literals([
    "proposed",
    "running",
    "paused",
    "cancelling",
    "cancelled",
    "completed",
  ]),
});
export const Swarm = Schema.Struct({
  ...SwarmSummary.fields,
  tasks: Schema.Array(SwarmTask),
  verifier: Schema.optionalKey(Target),
  maxConcurrentWorkers: Concurrency,
  usageStopPercent: Ceiling,
  unmetered: Schema.Array(ProviderInstanceId),
  held: Schema.Array(ProviderInstanceId),
  acknowledgedProbeFailures: NonNegativeInt,
});
export type Swarm = typeof Swarm.Type;

export const SwarmView = Schema.Struct({
  ...Swarm.fields,
  tasks: Schema.Array(
    Schema.Struct({ ...SwarmTask.fields, prompt: Schema.optionalKey(Task.fields.prompt) }),
  ),
});
export type SwarmView = typeof SwarmView.Type;
export function failedProbes(swarm: SwarmView) {
  return swarm.tasks.filter((task) => task.probe && task.state === "failed").length;
}

export const SwarmAction = Schema.Literals(["start", "pause", "resume", "cancel"]);
export type SwarmAction = typeof SwarmAction.Type;
export const SwarmControl = Schema.Struct({ id: TrimmedNonEmptyString, action: SwarmAction });
export type SwarmControl = typeof SwarmControl.Type;
export const SwarmThread = Schema.Struct({ threadId: ThreadId });
export const SwarmPropose = Schema.Struct({ threadId: ThreadId, plan: SwarmPlan });
export const SwarmGet = Schema.Struct({ id: TrimmedNonEmptyString });
export class SwarmError extends Schema.TaggedError<SwarmError>()("SwarmError", {
  message: Schema.String,
}) {}
