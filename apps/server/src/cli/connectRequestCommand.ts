import * as Effect from "effect/Effect";
import { Command, Flag } from "effect/cli";

import { projectLocationFlags } from "./serverFlags.ts";

// Loaded when a command runs, so `--help` skips contracts and the server modules.
const handlers = Effect.promise(() => import("./connectRequest.ts"));

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Print one JSON object for scripts and agents."),
  Flag.withDefault(false),
);

export const hostRequestFlags = {
  for: Flag.String("for").pipe(
    Flag.withDescription(
      "Ask to add this machine to the T3 account with this verified email. Someone signed in to that account approves it from another device. This machine never receives the account's sign-in.",
    ),
    Flag.optional,
  ),
  json: jsonFlag,
} as const;

const requestStatusFlags = {
  ...projectLocationFlags,
  json: jsonFlag,
};
export type ShowHostRequestFlags = Command.Command.Config.Infer<typeof requestStatusFlags>;

const requestStatusCommand = Command.make("status", requestStatusFlags).pipe(
  Command.withDescription("Show this machine's T3 Connect request."),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.showHostRequest(flags)),
  ),
);

const requestCancelFlags = {
  ...projectLocationFlags,
  json: jsonFlag,
};
export type CancelHostRequestFlags = Command.Command.Config.Infer<typeof requestCancelFlags>;

const requestCancelCommand = Command.make("cancel", requestCancelFlags).pipe(
  Command.withDescription("Cancel this machine's T3 Connect request."),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.cancelHostRequest(flags)),
  ),
);

export const connectRequestCommand = Command.make("request").pipe(
  Command.withDescription("Check or cancel a request made with `t3 connect --for`."),
  Command.withSubcommands([requestStatusCommand, requestCancelCommand]),
);
