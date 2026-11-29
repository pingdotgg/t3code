import * as Effect from "effect/Effect";

import { Command, Flag } from "effect/cli";

import { FeedbackInput } from "../feedback/FeedbackReport.ts";
import { authLocationFlags, projectLocationFlags } from "./config.ts";
import { jsonFlag } from "./thread.ts";

export const feedbackListCommandConfig = { ...authLocationFlags, json: jsonFlag };

export const feedbackCommandConfig = {
  ...projectLocationFlags,
  kind: Flag.Literals("kind", FeedbackInput.fields.kind.literals).pipe(
    Flag.withDescription("What went wrong."),
  ),
  subject: Flag.String("subject").pipe(
    Flag.withDescription("The T3 tool name, t3 command such as `t3 thread send`, or `general`."),
  ),
  expected: Flag.String("expected").pipe(Flag.withDescription("What you expected.")),
  actual: Flag.String("actual").pipe(Flag.withDescription("What happened instead.")),
  workaround: Flag.String("workaround").pipe(
    Flag.withDescription("What you did instead."),
    Flag.withDefault(""),
  ),
};

const feedbackListCommand = Command.make("list", feedbackListCommandConfig).pipe(
  Command.withDescription("List recent feedback reports saved on this machine, newest first."),
  Command.withHandler((flags) =>
    Effect.promise(() => import("./feedbackRuntime.ts")).pipe(
      Effect.flatMap((runtime) => runtime.feedbackListCommandHandler(flags)),
    ),
  ),
);

export const feedbackCommand = Command.make("feedback", feedbackCommandConfig).pipe(
  Command.withDescription(
    "Send feedback about T3 Code to the T3 team. Needs Agent feedback set to Automatic in Settings > Labs; to approve a report first, ask your agent in a thread.",
  ),
  Command.withHandler((flags) =>
    Effect.promise(() => import("./feedbackRuntime.ts")).pipe(
      Effect.flatMap((runtime) => runtime.feedbackCommandHandler(flags)),
    ),
  ),
  Command.withSubcommands([feedbackListCommand]),
);
