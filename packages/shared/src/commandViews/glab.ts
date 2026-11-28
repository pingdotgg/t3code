import type { OrchestrationV2CommandSummaryChip } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { optionValue, positionalArgs } from "./commandLine.ts";
import type {
  CommandInvocation,
  CommandViewDefinition,
  GlabMergeRequestView,
  GlabPipelineJob,
  GlabPipelineStage,
  GlabPipelineView,
} from "./types.ts";

type Tone = OrchestrationV2CommandSummaryChip["tone"];

const VALUE_FLAGS = new Set([
  "-R",
  "--repo",
  "-F",
  "--output",
  "-b",
  "--branch",
  "-p",
  "--pipeline-id",
  "--page",
  "-P",
  "--per-page",
]);

const MERGE_REQUEST_URL = /\/merge_requests\/(\d+)(?:[/?#]|$)/;

const MergeRequestJson = Schema.Struct({
  iid: Schema.Int,
  title: Schema.String,
  state: Schema.String,
  draft: Schema.optional(Schema.NullOr(Schema.Boolean)),
  source_branch: Schema.optional(Schema.NullOr(Schema.String)),
  target_branch: Schema.optional(Schema.NullOr(Schema.String)),
  author: Schema.optional(Schema.NullOr(Schema.Struct({ name: Schema.String }))),
  web_url: Schema.optional(Schema.NullOr(Schema.String)),
  detailed_merge_status: Schema.optional(Schema.NullOr(Schema.String)),
  has_conflicts: Schema.optional(Schema.NullOr(Schema.Boolean)),
  blocking_discussions_resolved: Schema.optional(Schema.NullOr(Schema.Boolean)),
  head_pipeline: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        id: Schema.Int,
        status: Schema.String,
        web_url: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});

const JobJson = Schema.Struct({
  id: Schema.Int,
  name: Schema.String,
  stage: Schema.String,
  status: Schema.String,
  allow_failure: Schema.optional(Schema.NullOr(Schema.Boolean)),
  duration: Schema.optional(Schema.NullOr(Schema.Number)),
  failure_reason: Schema.optional(Schema.NullOr(Schema.String)),
  web_url: Schema.optional(Schema.NullOr(Schema.String)),
});
type JobJson = typeof JobJson.Type;

const PipelineFields = {
  id: Schema.Int,
  status: Schema.String,
  ref: Schema.optional(Schema.NullOr(Schema.String)),
  web_url: Schema.optional(Schema.NullOr(Schema.String)),
  duration: Schema.optional(Schema.NullOr(Schema.Number)),
  finished_at: Schema.optional(Schema.NullOr(Schema.String)),
};
const PipelineJson = Schema.Struct(PipelineFields);
type PipelineJson = typeof PipelineJson.Type;
const Jobs = Schema.optional(Schema.NullOr(Schema.Array(JobJson)));

const decodeMergeRequest = Schema.decodeUnknownOption(MergeRequestJson);
const decodeCiGet = Schema.decodeUnknownOption(Schema.Struct({ ...PipelineFields, jobs: Jobs }));
const decodeCiStatus = Schema.decodeUnknownOption(
  Schema.Struct({ pipeline: PipelineJson, jobs: Jobs }),
);

const orUndefined = <T>(value: T | null | undefined): T | undefined => value ?? undefined;

function mergeRequestTone(state: string): Tone {
  if (state === "opened") return "info";
  if (state === "merged") return "success";
  return undefined;
}

function pipelineTone(status: string): Tone {
  switch (status) {
    case "success":
      return "success";
    case "failed":
      return "error";
    case "created":
    case "waiting_for_resource":
    case "preparing":
    case "pending":
    case "running":
    case "scheduled":
      return "info";
    default:
      return undefined;
  }
}

function statusChip(value: string, tone: Tone): OrchestrationV2CommandSummaryChip {
  return tone === undefined ? { fact: "status", value } : { fact: "status", value, tone };
}

function subcommandArgs(invocation: CommandInvocation, group: string, action: string) {
  const positionals = positionalArgs(invocation.args, VALUE_FLAGS);
  return positionals[0] === group && positionals[1] === action ? positionals.slice(2) : null;
}

function mergeRequestSubject(argument: string | undefined): string | undefined {
  if (argument === undefined) return undefined;
  if (/^\d+$/.test(argument)) return `!${argument}`;
  const fromUrl = MERGE_REQUEST_URL.exec(argument)?.[1];
  return fromUrl === undefined ? argument : `!${fromUrl}`;
}

function pipelineSubject(invocation: CommandInvocation): string | undefined {
  const pipelineId = optionValue(invocation.args, ["-p", "--pipeline-id"]);
  if (pipelineId !== undefined) return `#${pipelineId}`;
  return optionValue(invocation.args, ["-b", "--branch"]);
}

function toJob(job: JobJson): GlabPipelineJob {
  return {
    id: job.id,
    name: job.name,
    status: job.status,
    allowFailure: job.allow_failure ?? false,
    durationSeconds: orUndefined(job.duration),
    failureReason: orUndefined(job.failure_reason),
    webUrl: orUndefined(job.web_url),
  };
}

// glab lists jobs newest first; job ids rise in the order the pipeline created them, stage by stage.
function toStages(jobs: ReadonlyArray<JobJson>): GlabPipelineStage[] {
  const byStage = new Map<string, GlabPipelineJob[]>();
  for (const job of [...jobs].sort((left, right) => left.id - right.id)) {
    const stageJobs = byStage.get(job.stage);
    if (stageJobs === undefined) byStage.set(job.stage, [toJob(job)]);
    else stageJobs.push(toJob(job));
  }
  return Array.from(byStage, ([name, stageJobs]) => ({ name, jobs: stageJobs }));
}

function toPipelineView(
  view: GlabPipelineView["view"],
  pipeline: PipelineJson,
  jobs: ReadonlyArray<JobJson> | null | undefined,
): GlabPipelineView {
  return {
    view,
    id: pipeline.id,
    status: pipeline.status,
    ref: orUndefined(pipeline.ref),
    webUrl: orUndefined(pipeline.web_url),
    durationSeconds: orUndefined(pipeline.duration),
    finishedAt: orUndefined(pipeline.finished_at),
    stages: toStages(jobs ?? []),
  };
}

function pipelineChips(view: GlabPipelineView): OrchestrationV2CommandSummaryChip[] {
  const failed = view.stages
    .flatMap((stage) => stage.jobs)
    .filter((job) => job.status === "failed");
  const chips = [statusChip(view.status, pipelineTone(view.status))];
  if (failed.length > 0) {
    const blocking = failed.some((job) => !job.allowFailure);
    chips.push({ fact: "failedJobs", count: failed.length, tone: blocking ? "error" : "warning" });
  }
  if (view.stages.length > 0) chips.push({ fact: "stages", count: view.stages.length });
  return chips;
}

const mergeRequestView: CommandViewDefinition<GlabMergeRequestView> = {
  program: "glab",
  match(invocation) {
    const rest = subcommandArgs(invocation, "mr", "view");
    if (rest === null) return null;
    const subject = mergeRequestSubject(rest[0]);
    return subject === undefined ? { view: "glab.mr.view" } : { view: "glab.mr.view", subject };
  },
  decode(json) {
    return Option.getOrUndefined(
      Option.map(decodeMergeRequest(json), (mr) => ({
        view: "glab.mr.view" as const,
        iid: mr.iid,
        title: mr.title,
        state: mr.state,
        draft: mr.draft ?? false,
        sourceBranch: orUndefined(mr.source_branch),
        targetBranch: orUndefined(mr.target_branch),
        author: mr.author?.name,
        webUrl: orUndefined(mr.web_url),
        mergeStatus: orUndefined(mr.detailed_merge_status),
        hasConflicts: mr.has_conflicts ?? false,
        blockingDiscussionsResolved: orUndefined(mr.blocking_discussions_resolved),
        pipeline:
          mr.head_pipeline == null
            ? undefined
            : {
                id: mr.head_pipeline.id,
                status: mr.head_pipeline.status,
                webUrl: orUndefined(mr.head_pipeline.web_url),
              },
      })),
    );
  },
  chips(view) {
    const chips = [statusChip(view.state, mergeRequestTone(view.state))];
    if (view.draft) chips.push({ fact: "flag", value: "draft" });
    if (view.pipeline !== undefined) {
      chips.push(statusChip(view.pipeline.status, pipelineTone(view.pipeline.status)));
    }
    return chips;
  },
  subject: (view) => `!${view.iid}`,
};

const pipelineGetView: CommandViewDefinition<GlabPipelineView> = {
  program: "glab",
  match(invocation) {
    if (subcommandArgs(invocation, "ci", "get") === null) return null;
    const subject = pipelineSubject(invocation);
    return subject === undefined ? { view: "glab.ci.get" } : { view: "glab.ci.get", subject };
  },
  decode(json) {
    return Option.getOrUndefined(
      Option.map(decodeCiGet(json), (pipeline) =>
        toPipelineView("glab.ci.get", pipeline, pipeline.jobs),
      ),
    );
  },
  chips: pipelineChips,
  subject: (view) => `#${view.id}`,
};

const pipelineStatusView: CommandViewDefinition<GlabPipelineView> = {
  program: "glab",
  match(invocation) {
    if (subcommandArgs(invocation, "ci", "status") === null) return null;
    const subject = pipelineSubject(invocation);
    return subject === undefined ? { view: "glab.ci.status" } : { view: "glab.ci.status", subject };
  },
  decode(json) {
    return Option.getOrUndefined(
      Option.map(decodeCiStatus(json), (output) =>
        toPipelineView("glab.ci.status", output.pipeline, output.jobs),
      ),
    );
  },
  chips: pipelineChips,
  subject: (view) => `#${view.id}`,
};

export const glabDefinitions: ReadonlyArray<CommandViewDefinition> = [
  mergeRequestView,
  pipelineGetView,
  pipelineStatusView,
];
