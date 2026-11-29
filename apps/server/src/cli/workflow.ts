import { WorkflowRunStatus } from "@t3tools/contracts";

import * as Effect from "effect/Effect";

import { Argument, Command, Flag } from "effect/cli";
import { projectLocationFlags } from "./config.ts";
import { jsonFlag } from "./thread.ts";

const runArgument = Argument.String("run").pipe(Argument.withDescription("Run id."));

const keyArgument = Argument.String("key").pipe(Argument.withDescription("The key in the store."));

export const startCommandConfig = {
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

export const listCommandConfig = {
  ...projectLocationFlags,
  status: Flag.Literals("status", WorkflowRunStatus.literals).pipe(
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
  json: jsonFlag,
};

export const showCommandConfig = {
  ...projectLocationFlags,
  run: runArgument,
  json: jsonFlag,
};

export const resumeCommandConfig = {
  ...projectLocationFlags,
  run: runArgument,
  json: jsonFlag,
};

export const cancelCommandConfig = {
  ...projectLocationFlags,
  run: runArgument,
  reason: Flag.String("reason").pipe(
    Flag.withDescription("Why, kept as the run's detail."),
    Flag.optional,
  ),
  json: jsonFlag,
};

export const signalCommandConfig = {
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

export const withdrawCommandConfig = {
  ...projectLocationFlags,
  run: Flag.String("run").pipe(Flag.withDescription("Run id.")),
  wait: Flag.String("wait").pipe(Flag.withDescription("The question's name in that run.")),
  reason: Flag.String("reason").pipe(
    Flag.withDescription("Why, kept on the question's step."),
    Flag.optional,
  ),
  json: jsonFlag,
};

export const questionsCommandConfig = {
  ...projectLocationFlags,
  kind: Flag.String("kind").pipe(
    Flag.withDescription("Only questions of this kind, as their workflow's `asks` names it."),
    Flag.optional,
  ),
  json: jsonFlag,
};

export const hooksCommandConfig = {
  ...projectLocationFlags,
  json: jsonFlag,
};

export const storeListCommandConfig = {
  ...projectLocationFlags,
  prefix: Argument.String("prefix").pipe(
    Argument.withDescription("Only keys that start with this."),
    Argument.withDefault(""),
  ),
  json: jsonFlag,
};

export const storeSetCommandConfig = {
  ...projectLocationFlags,
  key: keyArgument,
  value: Argument.String("value").pipe(Argument.withDescription("The value, as JSON.")),
};

export const storeDeleteCommandConfig = {
  ...projectLocationFlags,
  key: keyArgument,
};

const startCommand = Command.make("start", startCommandConfig).pipe(
  Command.withDescription("Start a workflow run and print it."),
  Command.withHandler((flags) =>
    Effect.promise(() => import("./workflowRuntime.ts")).pipe(
      Effect.flatMap((runtime) => runtime.startCommandHandler(flags)),
    ),
  ),
);

const listCommand = Command.make("list", listCommandConfig).pipe(
  Command.withDescription("List workflow runs, newest first."),
  Command.withHandler((flags) =>
    Effect.promise(() => import("./workflowRuntime.ts")).pipe(
      Effect.flatMap((runtime) => runtime.listCommandHandler(flags)),
    ),
  ),
);

const showCommand = Command.make("show", showCommandConfig).pipe(
  Command.withDescription("Show a run and its steps."),
  Command.withHandler((flags) =>
    Effect.promise(() => import("./workflowRuntime.ts")).pipe(
      Effect.flatMap((runtime) => runtime.showCommandHandler(flags)),
    ),
  ),
);

const resumeCommand = Command.make("resume", resumeCommandConfig).pipe(
  Command.withDescription("Run a paused run's failed step again."),
  Command.withHandler((flags) =>
    Effect.promise(() => import("./workflowRuntime.ts")).pipe(
      Effect.flatMap((runtime) => runtime.resumeCommandHandler(flags)),
    ),
  ),
);

const cancelCommand = Command.make("cancel", cancelCommandConfig).pipe(
  Command.withDescription("Cancel a run."),
  Command.withHandler((flags) =>
    Effect.promise(() => import("./workflowRuntime.ts")).pipe(
      Effect.flatMap((runtime) => runtime.cancelCommandHandler(flags)),
    ),
  ),
);

const signalCommand = Command.make("signal", signalCommandConfig).pipe(
  Command.withDescription("Wake a waiting run, or answer its question."),
  Command.withHandler((flags) =>
    Effect.promise(() => import("./workflowRuntime.ts")).pipe(
      Effect.flatMap((runtime) => runtime.signalCommandHandler(flags)),
    ),
  ),
);

const withdrawCommand = Command.make("withdraw", withdrawCommandConfig).pipe(
  Command.withDescription(
    "End a run's open question unanswered. The run goes on as if the question timed out.",
  ),
  Command.withHandler((flags) =>
    Effect.promise(() => import("./workflowRuntime.ts")).pipe(
      Effect.flatMap((runtime) => runtime.withdrawCommandHandler(flags)),
    ),
  ),
);

const questionsCommand = Command.make("questions", questionsCommandConfig).pipe(
  Command.withDescription("List the questions runs are waiting on a person to answer."),
  Command.withHandler((flags) =>
    Effect.promise(() => import("./workflowRuntime.ts")).pipe(
      Effect.flatMap((runtime) => runtime.questionsCommandHandler(flags)),
    ),
  ),
);

const hooksCommand = Command.make("hooks", hooksCommandConfig).pipe(
  Command.withDescription(
    "List the URL paths that start runs. Each holds its hook's secret; add the server's origin.",
  ),
  Command.withHandler((flags) =>
    Effect.promise(() => import("./workflowRuntime.ts")).pipe(
      Effect.flatMap((runtime) => runtime.hooksCommandHandler(flags)),
    ),
  ),
);

const storeListCommand = Command.make("list", storeListCommandConfig).pipe(
  Command.withDescription("List what workflows keep in the store."),
  Command.withHandler((flags) =>
    Effect.promise(() => import("./workflowRuntime.ts")).pipe(
      Effect.flatMap((runtime) => runtime.storeListCommandHandler(flags)),
    ),
  ),
);

const storeSetCommand = Command.make("set", storeSetCommandConfig).pipe(
  Command.withDescription("Set a key of the store, as a person flipping a switch does."),
  Command.withHandler((flags) =>
    Effect.promise(() => import("./workflowRuntime.ts")).pipe(
      Effect.flatMap((runtime) => runtime.storeSetCommandHandler(flags)),
    ),
  ),
);

const storeDeleteCommand = Command.make("delete", storeDeleteCommandConfig).pipe(
  Command.withDescription("Delete a key of the store."),
  Command.withHandler((flags) =>
    Effect.promise(() => import("./workflowRuntime.ts")).pipe(
      Effect.flatMap((runtime) => runtime.storeDeleteCommandHandler(flags)),
    ),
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
