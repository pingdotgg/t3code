import { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import { authLocationFlags, baseDirFlag } from "./serverFlags.ts";

// Loaded when a command runs, so `--help` skips contracts and the server modules.
const handlers = Effect.promise(() => import("./environment.ts"));

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit JSON instead of human-readable output."),
  Flag.withDefault(false),
);

const environmentLinkFlags = {
  ...authLocationFlags,
  url: Argument.String("url").pipe(
    Argument.withDescription(
      "Where the other environment answers: its T3 Connect, Tailscale, LAN or loopback address.",
    ),
    Argument.optional,
  ),
  alternateUrl: Flag.String("url").pipe(
    Flag.withDescription("Another address for the same environment, tried after the first."),
    Flag.atLeast(0),
  ),
  pairingCode: Flag.String("pairing-code").pipe(
    Flag.withDescription("A pairing code from the other environment (`t3 pair` there)."),
    Flag.optional,
  ),
  from: Flag.String("from").pipe(
    Flag.withDescription(
      "Link several environments: a file with one `<url> <pairing-code>` per line, or - for stdin. Environments already linked are left as they are.",
    ),
    Flag.optional,
  ),
  access: Flag.Literals("access", AuthMcpClientAccess.literals).pipe(
    Flag.withDescription(
      "What this environment's agents may do there: read-only, or the broadest runtime mode.",
    ),
    Flag.withDefault("approval-required" as const),
  ),
};
export type LinkEnvironmentFlags = Command.Command.Config.Infer<typeof environmentLinkFlags>;

const environmentLinkCommand = Command.make("link", environmentLinkFlags).pipe(
  Command.withDescription(
    "Link another T3 Code environment, so agents here can work there. It shows up there under Authorized clients in Settings → Sharing & access, where it can be revoked.",
  ),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.linkEnvironment(flags)),
  ),
);

const environmentListFlags = { ...authLocationFlags, json: jsonFlag };
export type ListEnvironmentsFlags = Command.Command.Config.Infer<typeof environmentListFlags>;

const environmentListCommand = Command.make("list", environmentListFlags).pipe(
  Command.withDescription("List linked environments and whether each answers now."),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.listEnvironments(flags)),
  ),
);

const environmentUnlinkFlags = {
  ...authLocationFlags,
  environmentId: Argument.String("environment-id").pipe(
    Argument.withDescription("The linked environment's id, from `t3 environment list`."),
    Argument.withSchema(Schema.String.pipe(Schema.decodeTo(Schema.toType(EnvironmentId)))),
  ),
};
export type UnlinkEnvironmentFlags = Command.Command.Config.Infer<typeof environmentUnlinkFlags>;

const environmentUnlinkCommand = Command.make("unlink", environmentUnlinkFlags).pipe(
  Command.withDescription(
    "Forget a linked environment here, and end its session there when that environment answers.",
  ),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.unlinkEnvironment(flags)),
  ),
);

const environmentNameFlags = {
  baseDir: baseDirFlag,
  reset: Flag.Boolean("reset").pipe(
    Flag.withDescription("Use the machine's name again."),
    Flag.withDefault(false),
  ),
  name: Argument.String("name").pipe(
    Argument.withDescription("The new name. Leave it out to show the current one."),
    Argument.optional,
  ),
};
export type NameEnvironmentFlags = Command.Command.Config.Infer<typeof environmentNameFlags>;

const environmentNameCommand = Command.make("name", environmentNameFlags).pipe(
  Command.withDescription("Show or change this environment's name on every device."),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.nameEnvironment(flags)),
  ),
);

export const environmentCommand = Command.make("environment").pipe(
  Command.withDescription(
    "Name this environment, or link other T3 Code environments so agents here can work there.",
  ),
  Command.withSubcommands([
    environmentNameCommand,
    environmentLinkCommand,
    environmentListCommand,
    environmentUnlinkCommand,
  ]),
);
