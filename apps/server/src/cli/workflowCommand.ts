import type { WorkflowRunStatus } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { Argument, Command, Flag } from "effect/cli";

import { jsonFlag, projectLocationFlags } from "./serverFlags.ts";

// Loaded when a command runs, so `--help` skips contracts and the server modules.
const handlers = Effect.promise(() => import("./workflow.ts"));

// Copied rather than imported so `--help` skips contracts.
const RUN_STATUSES = {
  running: true,
  waiting: true,
  paused: true,
  completed: true,
  stopped: true,
  skipped: true,
  cancelled: true,
} satisfies Record<WorkflowRunStatus, true>;

const runArgument = Argument.String("run").pipe(Argument.withDescription("Run id."));

const keyArgument = Argument.String("key").pipe(Argument.withDescription("The key in the store."));

const startFlags = {
  ...projectLocationFlags,
  workflow: Argument.String("workflow").pipe(Argument.withDescription("Workflow name.")),
  input: Flag.String("input").pipe(
    Flag.withDescription("The run's payload, as JSON. Defaults to {}."),
    Flag.withDefault("{}"),
  ),
  key: Flag.String("key").pipe(
    Flag.withDescription(
      "Required. Names this run: starting again with the same key is the same run, not a second one.",
    ),
  ),
  json: jsonFlag,
};
export type StartWorkflowFlags = Command.Command.Config.Infer<typeof startFlags>;

const startCommand = Command.make("start", startFlags).pipe(
  Command.withDescription("Start a workflow run and print it."),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.startWorkflow(flags))),
);

const listFlags = {
  ...projectLocationFlags,
  status: Flag.Literals("status", Struct.keys(RUN_STATUSES)).pipe(
    Flag.withDescription(
      "Only runs in this state. A skipped run is listed only with `skipped`, unless another run invoked it.",
    ),
    Flag.optional,
  ),
  tag: Flag.String("tag").pipe(
    Flag.withDescription("Only runs their workflow tagged with this."),
    Flag.optional,
  ),
  subject: Flag.String("subject").pipe(
    Flag.withDescription("Only runs about this: the web address of their subject, or a thread id."),
    Flag.optional,
  ),
  limit: Flag.Int("limit").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
    Flag.withDescription("List at most this many runs, 1 to 500. Says on stderr when more follow."),
    Flag.optional,
  ),
  before: Flag.String("before").pipe(
    Flag.withDescription("Only runs listed after this run id: pass the last run of a page."),
    Flag.optional,
  ),
  json: jsonFlag,
};
export type ListWorkflowRunsFlags = Command.Command.Config.Infer<typeof listFlags>;

const listCommand = Command.make("list", listFlags).pipe(
  Command.withDescription("List workflow runs, newest first."),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.listWorkflowRuns(flags)),
  ),
);

const showFlags = {
  ...projectLocationFlags,
  run: runArgument,
  json: jsonFlag,
};
export type ShowWorkflowRunFlags = Command.Command.Config.Infer<typeof showFlags>;

const showCommand = Command.make("show", showFlags).pipe(
  Command.withDescription("Show a run and its steps."),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.showWorkflowRun(flags)),
  ),
);

const resumeFlags = {
  ...projectLocationFlags,
  run: runArgument,
  json: jsonFlag,
};
export type ResumeWorkflowRunFlags = Command.Command.Config.Infer<typeof resumeFlags>;

const resumeCommand = Command.make("resume", resumeFlags).pipe(
  Command.withDescription("Run a paused run's failed step again."),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.resumeWorkflowRun(flags)),
  ),
);

const cancelFlags = {
  ...projectLocationFlags,
  run: runArgument,
  reason: Flag.String("reason").pipe(
    Flag.withDescription("Why, kept as the run's detail."),
    Flag.optional,
  ),
  json: jsonFlag,
};
export type CancelWorkflowRunFlags = Command.Command.Config.Infer<typeof cancelFlags>;

const cancelCommand = Command.make("cancel", cancelFlags).pipe(
  Command.withDescription("Cancel a run."),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.cancelWorkflowRun(flags)),
  ),
);

const signalFlags = {
  ...projectLocationFlags,
  value: Argument.String("value").pipe(
    Argument.withDescription('What the wait receives, as JSON. A question takes {"choice": ...}.'),
  ),
  run: Flag.String("run").pipe(
    Flag.withDescription("Run id. Pass with --wait, not with --workflow and --channel."),
    Flag.optional,
  ),
  wait: Flag.String("wait").pipe(
    Flag.withDescription("The wait's or question's name in that run."),
    Flag.optional,
  ),
  workflow: Flag.String("workflow").pipe(
    Flag.withDescription("Workflow name. Pass with --channel when the run is not known."),
    Flag.optional,
  ),
  channel: Flag.String("channel").pipe(
    Flag.withDescription("The channel the wait opened with."),
    Flag.optional,
  ),
  id: Flag.String("id").pipe(
    Flag.withDescription(
      "Names this signal: sending it again with the same id is the same signal.",
    ),
    Flag.optional,
  ),
};
export type SignalWorkflowFlags = Command.Command.Config.Infer<typeof signalFlags>;

const signalCommand = Command.make("signal", signalFlags).pipe(
  Command.withDescription("Wake a waiting run, or answer its question."),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.signalWorkflow(flags)),
  ),
);

const withdrawFlags = {
  ...projectLocationFlags,
  run: Flag.String("run").pipe(Flag.withDescription("Run id.")),
  wait: Flag.String("wait").pipe(Flag.withDescription("The question's name in that run.")),
  reason: Flag.String("reason").pipe(
    Flag.withDescription("Why, kept on the question's step."),
    Flag.optional,
  ),
  json: jsonFlag,
};
export type WithdrawWorkflowQuestionFlags = Command.Command.Config.Infer<typeof withdrawFlags>;

const withdrawCommand = Command.make("withdraw", withdrawFlags).pipe(
  Command.withDescription(
    "End a run's open question unanswered. The run goes on as if the question timed out.",
  ),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.withdrawWorkflowQuestion(flags)),
  ),
);

const questionsFlags = {
  ...projectLocationFlags,
  kind: Flag.String("kind").pipe(
    Flag.withDescription("Only questions of this kind, as their workflow's `asks` names it."),
    Flag.optional,
  ),
  json: jsonFlag,
};
export type ListWorkflowQuestionsFlags = Command.Command.Config.Infer<typeof questionsFlags>;

const questionsCommand = Command.make("questions", questionsFlags).pipe(
  Command.withDescription("List the questions runs are waiting on a person to answer."),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.listWorkflowQuestions(flags)),
  ),
);

const hooksFlags = {
  ...projectLocationFlags,
  json: jsonFlag,
};
export type ListWorkflowHooksFlags = Command.Command.Config.Infer<typeof hooksFlags>;

const hooksCommand = Command.make("hooks", hooksFlags).pipe(
  Command.withDescription(
    "List the URL paths that start runs. Each holds its hook's secret; add the server's origin.",
  ),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.listWorkflowHooks(flags)),
  ),
);

const storeListFlags = {
  ...projectLocationFlags,
  prefix: Argument.String("prefix").pipe(
    Argument.withDescription("Only keys that start with this."),
    Argument.withDefault(""),
  ),
  json: jsonFlag,
};
export type ListWorkflowStoreFlags = Command.Command.Config.Infer<typeof storeListFlags>;

const storeListCommand = Command.make("list", storeListFlags).pipe(
  Command.withDescription("List what workflows keep in the store."),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.listWorkflowStore(flags)),
  ),
);

const storeSetFlags = {
  ...projectLocationFlags,
  key: keyArgument,
  value: Argument.String("value").pipe(Argument.withDescription("The value, as JSON.")),
};
export type SetWorkflowStoreKeyFlags = Command.Command.Config.Infer<typeof storeSetFlags>;

const storeSetCommand = Command.make("set", storeSetFlags).pipe(
  Command.withDescription("Set a key of the store, as a person flipping a switch does."),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.setWorkflowStoreKey(flags)),
  ),
);

const storeDeleteFlags = {
  ...projectLocationFlags,
  key: keyArgument,
};
export type DeleteWorkflowStoreKeyFlags = Command.Command.Config.Infer<typeof storeDeleteFlags>;

const storeDeleteCommand = Command.make("delete", storeDeleteFlags).pipe(
  Command.withDescription("Delete a key of the store."),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.deleteWorkflowStoreKey(flags)),
  ),
);

const storeCommand = Command.make("store").pipe(
  Command.withDescription("See and change what workflows keep between runs."),
  Command.withSubcommands([storeListCommand, storeSetCommand, storeDeleteCommand]),
);

export const workflowCommand = Command.make("workflow").pipe(
  Command.withDescription("Start, inspect and steer durable workflow runs on the running server."),
  Command.withSubcommands([
    startCommand,
    listCommand,
    showCommand,
    resumeCommand,
    cancelCommand,
    signalCommand,
    withdrawCommand,
    questionsCommand,
    hooksCommand,
    storeCommand,
  ]),
);
