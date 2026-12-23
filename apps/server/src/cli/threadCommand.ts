import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";

import { jsonFlag, projectLocationFlags } from "./serverFlags.ts";

// Loaded when a command runs, so `--help` skips contracts and the server modules.
const handlers = Effect.promise(() => import("./thread.ts"));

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

const providerFlag = Flag.String("provider").pipe(
  Flag.withDescription("Provider instance id. Pass with --model."),
  Flag.optional,
);

const modelOptionFlag = Flag.String("option").pipe(
  Flag.withDescription(
    "Model option as id=value (Codex: reasoningEffort=high; Claude: effort=high). Ids depend on the model. Repeat for more. Needs --provider and --model.",
  ),
  Flag.atLeast(0),
);

const threadListFlags = {
  ...projectLocationFlags,
  project: Flag.String("project").pipe(
    Flag.withDescription("Project id or a path inside the project. Defaults to this directory."),
    Flag.withDefault("."),
  ),
  json: jsonFlag,
};
export type ListThreadsFlags = Command.Command.Config.Infer<typeof threadListFlags>;

const threadListCommand = Command.make("list", threadListFlags).pipe(
  Command.withDescription("List a project's threads, newest first."),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.listThreads(flags))),
);

const threadStartFlags = {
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
  provider: providerFlag,
  model: Flag.String("model").pipe(
    Flag.withDescription("Model slug. Defaults to the project's default model."),
    Flag.optional,
  ),
  option: modelOptionFlag,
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
export type StartThreadFlags = Command.Command.Config.Infer<typeof threadStartFlags>;

const threadStartCommand = Command.make("start", threadStartFlags).pipe(
  Command.withDescription("Start a thread in a project and print its id."),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.startThread(flags))),
);

const threadSendFlags = {
  ...projectLocationFlags,
  thread: threadArgument,
  message: messageArgument,
  fresh: Flag.Boolean("fresh").pipe(
    Flag.withDescription(
      "Start a new provider session without the thread's earlier context, like /clear in the composer.",
    ),
    Flag.withDefault(false),
  ),
  outputSchema: outputSchemaFlag,
  wait: waitFlag,
  json: jsonFlag,
};
export type SendToThreadFlags = Command.Command.Config.Infer<typeof threadSendFlags>;

const threadSendCommand = Command.make("send", threadSendFlags).pipe(
  Command.withDescription(
    "Send a message to a thread. A busy thread gets it as its next turn; nothing is interrupted. A thread waiting on a question gets it as the answer.",
  ),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.sendToThread(flags))),
);

const threadShowFlags = {
  ...projectLocationFlags,
  thread: threadArgument,
  messages: Flag.Int("messages").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    Flag.withDescription("How many of the latest messages to print."),
    Flag.withDefault(10),
  ),
  json: jsonFlag,
};
export type ShowThreadFlags = Command.Command.Config.Infer<typeof threadShowFlags>;

const threadShowCommand = Command.make("show", threadShowFlags).pipe(
  Command.withDescription("Show a thread's state and its latest messages."),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.showThread(flags))),
);

const threadConfigureFlags = {
  ...projectLocationFlags,
  thread: threadArgument,
  provider: providerFlag,
  model: Flag.String("model").pipe(
    Flag.withDescription("Model slug. Pass with --provider."),
    Flag.optional,
  ),
  option: modelOptionFlag,
  json: jsonFlag,
};
export type ConfigureThreadFlags = Command.Command.Config.Infer<typeof threadConfigureFlags>;

const threadConfigureCommand = Command.make("configure", threadConfigureFlags).pipe(
  Command.withDescription(
    "Show a thread's provider, model, and options, or change them with --provider and --model.",
  ),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.configureThread(flags)),
  ),
);

export const threadCommand = Command.make("thread").pipe(
  Command.withDescription("Start, message, and read threads on the running server."),
  Command.withSubcommands([
    threadListCommand,
    threadStartCommand,
    threadSendCommand,
    threadShowCommand,
    threadConfigureCommand,
  ]),
);
