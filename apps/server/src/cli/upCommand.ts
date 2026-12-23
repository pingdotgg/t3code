import * as Effect from "effect/Effect";
import { Command, Flag } from "effect/cli";
import { projectLocationFlags } from "./serverFlags.ts";
import { connectSubcommands, headlessFlag } from "./connectCommand.ts";
import { connectRequestCommand, hostRequestFlags } from "./connectRequestCommand.ts";

// Loaded when a command runs, so `--help` skips contracts and the server modules.
const handlers = Effect.promise(() => import("./up.ts"));

const upFlags = {
  ...projectLocationFlags,
  connect: Flag.Boolean("connect").pipe(
    Flag.withDescription(
      "Allow access through T3 Connect with your T3 account. Turn off with --no-connect.",
    ),
    Flag.optional,
  ),
  lan: Flag.Boolean("lan").pipe(
    Flag.withDescription(
      "Allow LAN and tailnet connections. Anyone there can reach the port; a pairing code is the only lock. Turn off with --no-lan.",
    ),
    Flag.optional,
  ),
  yes: Flag.Boolean("yes").pipe(
    Flag.withDescription(
      "Ask nothing. Keep the access settings; a new machine gets T3 Connect. A restart stops running agent turns.",
    ),
    Flag.withDefault(false),
  ),
  headless: headlessFlag,
};
export type UpFlags = Command.Command.Config.Infer<typeof upFlags>;

export const upCommand = Command.make("up", upFlags).pipe(
  Command.withShortDescription("Set up remote access and the T3 Code background service."),
  Command.withDescription(
    "Set up remote access and the T3 Code background service. Access flags skip the question, and routes not named keep their settings. Without a terminal, a needed restart runs without asking and stops running agent turns.",
  ),
  Command.withExamples([
    { command: "t3 up", description: "Choose remote access." },
    { command: "t3 up --connect", description: "Turn on T3 Connect. Keep other settings." },
    { command: "t3 up --lan", description: "Allow LAN access with pairing codes." },
    { command: "t3 up --no-lan", description: "Stop LAN access." },
    { command: "t3 up --yes", description: "Take the defaults with no questions." },
    { command: "t3 status --json", description: "Read the settings from a script." },
  ]),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.up(flags))),
);

const connectFlags = {
  ...projectLocationFlags,
  headless: headlessFlag,
  ...hostRequestFlags,
};
export type ConnectFlags = Command.Command.Config.Infer<typeof connectFlags>;

export const connectCommand = Command.make("connect", connectFlags).pipe(
  Command.withDescription(
    "Set up T3 Connect for this machine. Same as `t3 up --connect`. With --for, ask a signed-in device to add it instead of signing in here.",
  ),
  Command.withExamples([
    { command: "t3 connect", description: "Sign in here and turn on T3 Connect." },
    {
      command: "t3 connect --for you@example.com --json",
      description: "Ask to join that account. Approve from a signed-in device, even hours later.",
    },
    { command: "t3 connect request status", description: "Check that request." },
  ]),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.connect(flags))),
  Command.withSubcommands([...connectSubcommands, connectRequestCommand]),
);

const statusFlags = {
  ...projectLocationFlags,
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print the settings as JSON. Does not test connections."),
    Flag.withDefault(false),
  ),
};
export type ShowStatusFlags = Command.Command.Config.Infer<typeof statusFlags>;

export const statusCommand = Command.make("status", statusFlags).pipe(
  Command.withDescription("Show service setup and remote access settings."),
  Command.withExamples([
    { command: "t3 status", description: "Show the settings." },
    { command: "t3 status --json", description: "Print them for scripts and agents." },
  ]),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.showStatus(flags))),
);
