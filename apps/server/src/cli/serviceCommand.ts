import * as Effect from "effect/Effect";
import { Command, Flag } from "effect/cli";

import { projectLocationFlags } from "./serverFlags.ts";

// Loaded when a command runs, so `--help` skips contracts and the server modules.
const handlers = Effect.promise(() => import("./service.ts"));

const serviceReconcileFlags = {
  ...projectLocationFlags,
  allowDowngrade: Flag.Boolean("allow-downgrade").pipe(
    Flag.withDescription("Allow replacing a newer installed service with this older CLI version."),
    Flag.withDefault(false),
  ),
};

export type InstallServiceFlags = Command.Command.Config.Infer<typeof serviceReconcileFlags>;

const serviceInstallCommand = Command.make("install", serviceReconcileFlags).pipe(
  Command.withDescription(
    "Install T3 Code as a background service for this user. `t3 up` also chooses how your other devices reach it.",
  ),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.installService(flags)),
  ),
);

export type UpdateServiceFlags = Command.Command.Config.Infer<typeof serviceReconcileFlags>;

const serviceUpdateCommand = Command.make("update", serviceReconcileFlags).pipe(
  Command.withDescription("Deprecated. Run `t3 update` to move to a newer release."),
  Command.unlisted,
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.updateService(flags))),
);

export type RestartServiceFlags = Command.Command.Config.Infer<typeof projectLocationFlags>;

const serviceRestartCommand = Command.make("restart", projectLocationFlags).pipe(
  Command.withDescription(
    "Restart the background service. Picks up a version installed by `t3 update` that was not restarted at the time.",
  ),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.restartService(flags)),
  ),
);

export type UninstallServiceFlags = Command.Command.Config.Infer<typeof projectLocationFlags>;

const serviceUninstallCommand = Command.make("uninstall", projectLocationFlags).pipe(
  Command.withDescription("Stop and remove the T3 Code background service."),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.uninstallService(flags)),
  ),
);

export type ShowServiceStatusFlags = Command.Command.Config.Infer<typeof projectLocationFlags>;

const serviceStatusCommand = Command.make("status", projectLocationFlags).pipe(
  Command.withDescription("Show whether the T3 Code background service is installed."),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.showServiceStatus(flags)),
  ),
);

const serviceProtectFlags = {
  ...projectLocationFlags,
  undo: Flag.Boolean("undo").pipe(
    Flag.withDescription("Remove the protection this command set up."),
    Flag.withDefault(false),
  ),
  yes: Flag.Boolean("yes").pipe(
    Flag.withDescription("Answer yes to every question, including SSH and Tailscale."),
    Flag.withDefault(false),
  ),
};
export type ProtectServiceFlags = Command.Command.Config.Infer<typeof serviceProtectFlags>;

const serviceProtectCommand = Command.make("protect", serviceProtectFlags).pipe(
  Command.withDescription(
    "Protect the T3 Code server from agents under memory pressure (Linux with systemd). Asks for sudo.",
  ),
  Command.withHandler((flags) =>
    Effect.flatMap(handlers, (module) => module.protectService(flags)),
  ),
);

export const serviceCommand = Command.make("service").pipe(
  Command.withDescription("Manage the T3 Code background service."),
  Command.withSubcommands([
    serviceInstallCommand,
    serviceRestartCommand,
    serviceUninstallCommand,
    serviceStatusCommand,
    serviceProtectCommand,
    serviceUpdateCommand,
  ]),
);
