import {
  EnvironmentId,
  McpCapabilityUnavailableError,
  MoorageProductSlug,
  MoorageWorkChangedError,
  MoorageWorkItem,
  MoorageWorkKind,
  MoorageWorkMilestone,
  MoorageWorkNotFoundError,
  MoorageWorkNumber,
  MoorageWorkPriority,
  MoorageWorkRejectedError,
  MoorageWorkSize,
  MoorageWorkState,
  MoorageWorkThreadHow,
  MoorageWorkUnavailableError,
  OrchestratorMcpFailure,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
];

/** Offered only to a thread on the server that keeps Work: its session holds `work`. */
const offeredWhereWorkIsKept = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return scope === undefined || (scope.thread !== undefined && scope.capabilities.has("work"));
};

const WorkToolFailure = Schema.Union([
  OrchestratorMcpFailure,
  McpCapabilityUnavailableError,
  MoorageWorkNotFoundError,
  MoorageWorkChangedError,
  MoorageWorkRejectedError,
  MoorageWorkUnavailableError,
]);

// The store takes these as given, so the length the item keeps is checked here.
const Text = Schema.String.check(Schema.isMaxLength(65_536));
const Line = TrimmedNonEmptyString.check(Schema.isMaxLength(8192));
const Commit = Schema.String.check(Schema.isPattern(/^([0-9a-f]{40}|[0-9a-f]{64})$/));
const Url = TrimmedNonEmptyString.check(Schema.isMaxLength(2048));

/** What a change answers: enough to change the item again. */
export const WorkItemRef = Schema.Struct({
  number: MoorageWorkNumber,
  kind: MoorageWorkKind,
  title: Schema.String,
  state: MoorageWorkState,
  revision: PositiveInt,
});
export type WorkItemRef = typeof WorkItemRef.Type;

const Requirement = Schema.Struct({
  id: Schema.optionalKey(
    PositiveInt.annotate({ description: "Keep it to change the requirement." }),
  ),
  text: Line,
  deferred: Schema.optionalKey(Schema.Boolean.annotate({ description: "Left for later." })),
});

const AcceptanceLine = Schema.Struct({
  id: Schema.optionalKey(PositiveInt.annotate({ description: "Keep it to change the line." })),
  text: Line,
  covers: Schema.optionalKey(
    Schema.Array(PositiveInt).annotate({ description: "The requirement ids it checks." }),
  ),
});

const ContentParameters = {
  title: Schema.optionalKey(Line.check(Schema.isMaxLength(256))),
  area: Schema.optionalKey(
    Schema.NullOr(Schema.String).annotate({ description: "One of its Product's areas." }),
  ),
  priority: Schema.optionalKey(MoorageWorkPriority),
  size: Schema.optionalKey(Schema.NullOr(MoorageWorkSize)),
  impact: Schema.optionalKey(Text.annotate({ description: "Who it matters to, and how much." })),
  origin: Schema.optionalKey(Text.annotate({ description: "Where it was found or who asked." })),
  problem: Schema.optionalKey(Schema.Struct({ statement: Text, expectedOutcome: Text })),
  scope: Schema.optionalKey(Schema.Struct({ included: Text, excluded: Text })),
  approach: Schema.optionalKey(Text),
  requirements: Schema.optionalKey(
    Schema.Array(Requirement).annotate({
      description: "The whole list. A new entry has no id; one left out is removed.",
    }),
  ),
  acceptance: Schema.optionalKey(
    Schema.Array(AcceptanceLine).annotate({
      description: "The whole list, as requirements. How a person can tell it works.",
    }),
  ),
};

const NumberParameter = { number: MoorageWorkNumber };

const ListTool = Tool.make("work_list", {
  description:
    "List the Work Items and Milestones this server keeps, newest first, and the Projects to file under. `query` matches words in a title, or a number.",
  parameters: Schema.Struct({
    query: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
    project: Schema.optionalKey(MoorageProductSlug),
    kind: Schema.optionalKey(MoorageWorkKind),
    state: Schema.optionalKey(MoorageWorkState),
    finished: Schema.optionalKey(
      Schema.Boolean.annotate({ description: "Include finished and archived items." }),
    ),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  }),
  success: Schema.Struct({
    items: Schema.Array(
      Schema.Struct({
        number: MoorageWorkNumber,
        kind: MoorageWorkKind,
        title: Schema.String,
        state: MoorageWorkState,
        project: Schema.String,
        parent: Schema.NullOr(MoorageWorkNumber),
        area: Schema.NullOr(Schema.String),
      }),
    ),
    /** More items matched than `limit`. */
    more: Schema.Boolean,
    milestones: Schema.Array(
      Schema.Struct({
        number: MoorageWorkNumber,
        project: Schema.String,
        title: Schema.String,
        status: MoorageWorkMilestone.fields.status,
        members: Schema.Array(MoorageWorkNumber),
      }),
    ),
    projects: Schema.Array(
      Schema.Struct({
        slug: Schema.String,
        name: Schema.String,
        product: Schema.String,
        repository: Schema.String,
        areas: Schema.Array(Schema.String),
      }),
    ),
  }),
  failure: WorkToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "List Work Items")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, offeredWhereWorkIsKept);

const ReadTool = Tool.make("work_read", {
  description:
    "Read a Work Item whole, with its Tasks and the threads it is tied to, or a Milestone, by number.",
  parameters: Schema.Struct(NumberParameter),
  success: Schema.Struct({
    item: Schema.optionalKey(MoorageWorkItem),
    tasks: Schema.optionalKey(Schema.Array(MoorageWorkItem)),
    milestone: Schema.optionalKey(MoorageWorkMilestone),
    threads: Schema.Array(
      Schema.Struct({
        environmentId: EnvironmentId,
        threadId: ThreadId,
        how: MoorageWorkThreadHow,
      }),
    ),
  }),
  failure: WorkToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Read a Work Item")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, offeredWhereWorkIsKept);

const FileTool = Tool.make("work_file", {
  description:
    "File an Epic, Feature, Story or Bug; it shows in this thread as filed here, Proposed until it is accepted. To plan a Feature with its Stories, file the Feature first, then each Story with the Feature as its parent. Write what a person gets and why, as a product owner would: no file paths, line numbers or Given/When/Then. New requirements are numbered 1, 2, … in order, and an acceptance line's covers names them. Never file a step of your own work.",
  parameters: Schema.Struct({
    project: MoorageProductSlug.annotate({ description: "A Project slug from work_list." }),
    kind: Schema.Literals(["epic", "feature", "story", "bug"]),
    parent: Schema.optionalKey(
      MoorageWorkNumber.annotate({
        description: "The Feature a Story or Bug belongs to, or the Epic a Feature belongs to.",
      }),
    ),
    ...ContentParameters,
    title: Line.check(Schema.isMaxLength(256)),
  }),
  success: WorkItemRef,
  failure: WorkToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "File a Work Item")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, offeredWhereWorkIsKept);

const UpdateTool = Tool.make("work_update", {
  description:
    "Change a Work Item's words or its parent, from the revision you last read. To accept or reject it use work_decide, and work_mark_done to mark it Done.",
  parameters: Schema.Struct({
    ...NumberParameter,
    expectedRevision: PositiveInt,
    parent: Schema.optionalKey(
      Schema.NullOr(MoorageWorkNumber).annotate({
        description:
          "Move it under this Feature (a Story or Bug) or Epic (a Feature); null takes it out.",
      }),
    ),
    ...ContentParameters,
  }),
  success: WorkItemRef,
  failure: WorkToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Update a Work Item")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, offeredWhereWorkIsKept);

const DecideTool = Tool.make("work_decide", {
  description:
    "Accept or reject a Proposed Work Item when the person asks you to, from the revision you last read. Accepting makes it Ready; rejecting finishes it for good.",
  parameters: Schema.Struct({
    ...NumberParameter,
    expectedRevision: PositiveInt,
    decision: Schema.Literals(["accept", "reject"]),
    words: Schema.optionalKey(
      TrimmedNonEmptyString.check(Schema.isMaxLength(16_384)).annotate({
        description: "Why, if the person said.",
      }),
    ),
  }),
  success: WorkItemRef,
  failure: WorkToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Accept or reject")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, offeredWhereWorkIsKept);

const MarkDoneTool = Tool.make("work_mark_done", {
  description:
    "Mark a Work Item Done when the person asks you to, from the revision you last read. A Story or Bug must be Merged, On dev or Released first; an Epic or Feature must be accepted.",
  parameters: Schema.Struct({ ...NumberParameter, expectedRevision: PositiveInt }),
  success: WorkItemRef,
  failure: WorkToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Mark Done")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, offeredWhereWorkIsKept);

const NoteTool = Tool.make("work_note", {
  description: "Add a note to a Work Item: what you found, checked or left for later.",
  parameters: Schema.Struct({
    ...NumberParameter,
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(16_384)),
  }),
  success: Schema.Struct({ number: MoorageWorkNumber, sequence: PositiveInt }),
  failure: WorkToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Add a note")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, offeredWhereWorkIsKept);

const RecordLandingTool = Tool.make("work_record_landing", {
  description:
    "Record the commit that meets one acceptance line of an accepted Story or Bug. One call per line, each with the commit that proves it; none for a line it does not meet.",
  parameters: Schema.Struct({
    ...NumberParameter,
    line: PositiveInt.annotate({ description: "The acceptance line's id." }),
    commit: Commit.annotate({ description: "The full commit hash." }),
    pullRequest: Schema.optionalKey(Url.annotate({ description: "The pull request carrying it." })),
  }),
  success: WorkItemRef,
  failure: WorkToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Record a landing")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, offeredWhereWorkIsKept);

const LinkPullRequestTool = Tool.make("work_link_pull_request", {
  description: "Link a pull request to the Work Item it carries.",
  parameters: Schema.Struct({
    ...NumberParameter,
    url: Url,
    title: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(1024))),
  }),
  success: WorkItemRef,
  failure: WorkToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Link a pull request")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, offeredWhereWorkIsKept);

const AttachTool = Tool.make("work_attach", {
  description:
    "Add a Work Item you work on to this thread, as worked on here, so it shows in the thread's Linked items.",
  parameters: Schema.Struct(NumberParameter),
  success: Schema.Struct({ number: MoorageWorkNumber, how: MoorageWorkThreadHow }),
  failure: WorkToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Add to this thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, offeredWhereWorkIsKept);

/** Copying and removing stay with the person: no tool here does them. */
export const WorkToolkit = Toolkit.make(
  ListTool,
  ReadTool,
  FileTool,
  UpdateTool,
  DecideTool,
  MarkDoneTool,
  NoteTool,
  RecordLandingTool,
  LinkPullRequestTool,
  AttachTool,
);
