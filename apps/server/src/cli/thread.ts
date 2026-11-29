import { NonNegativeInt } from "@t3tools/contracts";

import * as Effect from "effect/Effect";

import { Argument, Command, Flag } from "effect/cli";

import { projectLocationFlags } from "./config.ts";

export const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Print JSON instead of text."),
  Flag.withDefault(false),
);

const waitFlag = Flag.Boolean("wait").pipe(
  Flag.withDescription(
    "Wait for the agent to finish and print its reply. Exits 1 if the run fails and 2 if it waits for an answer.",
  ),
  Flag.withDefault(false),
);

const outputSchemaFlag = Flag.String("output-schema").pipe(
  Flag.withDescription(
    "File holding a JSON Schema. The agent must return data matching it; --wait --json prints it as `output`.",
  ),
  Flag.optional,
);

const messageArgument = Argument.String("message").pipe(
  Argument.withDescription("Message for the agent, or - to read it from stdin."),
);

const threadArgument = Argument.String("thread").pipe(Argument.withDescription("Thread id."));

export const threadListCommandConfig = {
  ...projectLocationFlags,
  project: Flag.String("project").pipe(
    Flag.withDescription("Project id or a path inside the project. Defaults to this directory."),
    Flag.withDefault("."),
  ),
  json: jsonFlag,
};

export const threadStartCommandConfig = {
  ...projectLocationFlags,
  project: Argument.String("project").pipe(
    Argument.withDescription("Project id or a path inside the project, such as ."),
  ),
  message: messageArgument,
  title: Flag.String("title").pipe(
    Flag.withDescription("Thread title. Defaults to the message's first line."),
    Flag.optional,
  ),
  generateTitle: Flag.Boolean("generate-title").pipe(
    Flag.withDescription(
      "Generate the thread's title from the message. Until it's ready, the thread shows --title or the first line.",
    ),
    Flag.withDefault(false),
  ),
  provider: Flag.String("provider").pipe(
    Flag.withDescription("Provider instance id. Pass with --model."),
    Flag.optional,
  ),
  model: Flag.String("model").pipe(
    Flag.withDescription("Model slug. Defaults to the project's default model."),
    Flag.optional,
  ),
  option: Flag.String("option").pipe(
    Flag.withDescription(
      "Model option as id=value (Codex: reasoningEffort=high; Claude: effort=high). Ids depend on the model. Repeat for more. Needs --provider and --model.",
    ),
    Flag.atLeast(0),
  ),
  worktree: Flag.String("worktree").pipe(
    Flag.withDescription(
      "Run in a new git worktree based on this branch, tag, or commit, instead of the project folder.",
    ),
    Flag.optional,
  ),
  branch: Flag.String("branch").pipe(
    Flag.withDescription("Branch name for the new worktree."),
    Flag.optional,
  ),
  outputSchema: outputSchemaFlag,
  wait: waitFlag,
  json: jsonFlag,
};

export const threadSendCommandConfig = {
  ...projectLocationFlags,
  thread: threadArgument,
  message: messageArgument,
  outputSchema: outputSchemaFlag,
  wait: waitFlag,
  json: jsonFlag,
};

export const threadShowCommandConfig = {
  ...projectLocationFlags,
  thread: threadArgument,
  messages: Flag.Int("messages").pipe(
    Flag.withSchema(NonNegativeInt),
    Flag.withDescription("How many of the latest messages to print."),
    Flag.withDefault(10),
  ),
  json: jsonFlag,
};

const threadListCommand = Command.make("list", threadListCommandConfig).pipe(
  Command.withDescription("List a project's threads, newest first."),
  Command.withHandler((flags) =>
    Effect.promise(() => import("./threadRuntime.ts")).pipe(
      Effect.flatMap((runtime) => runtime.threadListCommandHandler(flags)),
    ),
  ),
);

const threadStartCommand = Command.make("start", threadStartCommandConfig).pipe(
  Command.withDescription("Start a thread in a project and print its id."),
  Command.withHandler((flags) =>
    Effect.promise(() => import("./threadRuntime.ts")).pipe(
      Effect.flatMap((runtime) => runtime.threadStartCommandHandler(flags)),
    ),
  ),
);

const threadSendCommand = Command.make("send", threadSendCommandConfig).pipe(
  Command.withDescription(
    "Send a message to a thread. A busy thread gets it as its next turn; nothing is interrupted.",
  ),
  Command.withHandler((flags) =>
    Effect.promise(() => import("./threadRuntime.ts")).pipe(
      Effect.flatMap((runtime) => runtime.threadSendCommandHandler(flags)),
    ),
  ),
);

const threadShowCommand = Command.make("show", threadShowCommandConfig).pipe(
  Command.withDescription("Show a thread's state and its latest messages."),
  Command.withHandler((flags) =>
    Effect.promise(() => import("./threadRuntime.ts")).pipe(
      Effect.flatMap((runtime) => runtime.threadShowCommandHandler(flags)),
    ),
  ),
);

export const threadCommand = Command.make("thread").pipe(
  Command.withDescription("Start, message, and read threads on the running server."),
  Command.withSubcommands([
    threadListCommand,
    threadStartCommand,
    threadSendCommand,
    threadShowCommand,
  ]),
);
