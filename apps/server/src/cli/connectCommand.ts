import * as Effect from "effect/Effect";
import { Command, Flag } from "effect/cli";
import { projectLocationFlags } from "./serverFlags.ts";

// Loaded when a command runs, so `--help` skips contracts and the server modules.
const handlers = Effect.promise(() => import("./connect.ts"));

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit JSON instead of human-readable output."),
  Flag.withDefault(false),
);

export const headlessFlag = Flag.Boolean("headless").pipe(
  Flag.withDescription(
    "Sign in with a URL and code on any device. Automatic without a terminal or over SSH.",
  ),
  Flag.withDefault(false),
);

const connectLoginFlags = {
  ...projectLocationFlags,
  headless: headlessFlag,
};
export type LoginConnectFlags = Command.Command.Config.Infer<typeof connectLoginFlags>;

const connectLoginCommand = Command.make("login", connectLoginFlags).pipe(
  Command.withDescription("Authorize the T3 Connect CLI without enabling remote access."),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.loginConnect(flags))),
);

const connectLinkFlags = {
  ...projectLocationFlags,
  headless: headlessFlag,
  publishOnly: Flag.Boolean("publish-only").pipe(
    Flag.withDescription(
      "Link to publish agent activity only, with no managed tunnel. Reach this environment out of band (e.g. Tailscale).",
    ),
    Flag.withDefault(false),
  ),
};
export type LinkConnectFlags = Command.Command.Config.Infer<typeof connectLinkFlags>;

const connectLinkCommand = Command.make("link", connectLinkFlags).pipe(
  Command.withDescription("Authorize this environment for T3 Connect on next start."),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.linkConnect(flags))),
);

const mcpUrlFlags = {
  ...projectLocationFlags,
  json: jsonFlag,
};
export type PrintMcpUrlFlags = Command.Command.Config.Infer<typeof mcpUrlFlags>;

const mcpUrlCommand = Command.make("url", mcpUrlFlags).pipe(
  Command.withDescription("Print the MCP URL of the running server on this machine."),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.printMcpUrl(flags))),
);

export const mcpCommand = Command.make("mcp").pipe(
  Command.withDescription("Connect outside agents to this environment over MCP."),
  Command.withSubcommands([mcpUrlCommand]),
);

const connectStatusFlags = {
  ...projectLocationFlags,
  json: jsonFlag,
};
export type ShowConnectStatusFlags = Command.Command.Config.Infer<typeof connectStatusFlags>;

const connectStatusCommand = Command.make("status", connectStatusFlags).pipe(
  Command.withDescription(
    "Show T3 Connect setup and check that other devices can reach this machine.",
  ),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.showConnectStatus(flags)),
  ),
);

const connectPublishFlags = {
  ...projectLocationFlags,
  disable: Flag.Boolean("disable").pipe(
    Flag.withDescription("Stop publishing agent activity to your mobile clients."),
    Flag.withDefault(false),
  ),
};
export type PublishConnectFlags = Command.Command.Config.Infer<typeof connectPublishFlags>;

const connectPublishCommand = Command.make("publish", connectPublishFlags).pipe(
  Command.withDescription(
    "Toggle publishing agent activity (push notifications and Live Activities) to your mobile clients.",
  ),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.publishConnect(flags)),
  ),
);

const connectUnlinkFlags = {
  ...projectLocationFlags,
};
export type UnlinkConnectFlags = Command.Command.Config.Infer<typeof connectUnlinkFlags>;

const connectUnlinkCommand = Command.make("unlink", connectUnlinkFlags).pipe(
  Command.withDescription("Disable T3 Connect while retaining the stored authorization."),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.unlinkConnect(flags))),
);

const connectLogoutFlags = {
  ...projectLocationFlags,
};
export type LogoutConnectFlags = Command.Command.Config.Infer<typeof connectLogoutFlags>;

const connectLogoutCommand = Command.make("logout", connectLogoutFlags).pipe(
  Command.withDescription("Disable T3 Connect and clear the stored CLI authorization."),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.logoutConnect(flags))),
);

// `t3 connect` itself is `t3 up --connect`, in up.ts.
export const connectSubcommands = [
  connectLoginCommand,
  connectLinkCommand,
  connectPublishCommand,
  connectStatusCommand,
  connectUnlinkCommand,
  connectLogoutCommand,
] as const;
