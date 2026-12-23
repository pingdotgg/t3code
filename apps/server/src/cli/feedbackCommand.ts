import * as Effect from "effect/Effect";
import { Command, Flag } from "effect/cli";
import { AgentFeedbackKind } from "@t3tools/contracts/agentFeedback";
import { authLocationFlags, projectLocationFlags } from "./serverFlags.ts";
import { jsonFlag } from "./serverFlags.ts";

// Loaded when a command runs, so `--help` skips contracts and the server modules.
const handlers = Effect.promise(() => import("./feedback.ts"));

const feedbackListFlags = { ...authLocationFlags, json: jsonFlag };
export type ListFeedbackFlags = Command.Command.Config.Infer<typeof feedbackListFlags>;

const feedbackListCommand = Command.make("list", feedbackListFlags).pipe(
  Command.withDescription("List recent feedback reports saved on this machine, newest first."),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.listFeedback(flags))),
);

const feedbackFlags = {
  ...projectLocationFlags,
  kind: Flag.Literals("kind", AgentFeedbackKind.literals).pipe(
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
export type SendFeedbackFlags = Command.Command.Config.Infer<typeof feedbackFlags>;

export const feedbackCommand = Command.make("feedback", feedbackFlags).pipe(
  Command.withDescription(
    "Send feedback about T3 Code to the T3 team. Set Agent feedback to Automatic in Settings > Maintenance to send from the CLI. To review a report first, ask your agent in a thread.",
  ),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.sendFeedback(flags))),
  Command.withSubcommands([feedbackListCommand]),
);
