import * as Option from "effect/Option";
import { Argument, Command, Flag } from "effect/cli";
import { runPluginAdd } from "../plugins/cli/add.ts";
import { disablePlugin } from "../plugins/cli/disable.ts";
import { enablePlugin } from "../plugins/cli/enable.ts";
import { runPluginList } from "../plugins/cli/list.ts";
import { runPluginRemove } from "../plugins/cli/remove.ts";
import { baseDirFlag } from "./config.ts";

const addCommand = Command.make("add", {
  spec: Argument.String("spec").pipe(
    Argument.withDescription("Local directory, npm package, tarball, or GitHub repository."),
  ),
  link: Flag.Boolean("link").pipe(
    Flag.withDescription("Link a local plugin directory instead of copying."),
    Flag.withDefault(false),
  ),
  acceptRisk: Flag.Boolean("accept-risk").pipe(
    Flag.withDescription("Allow installing a plugin outside the declared engines.refresh range."),
    Flag.withDefault(false),
  ),
  baseDir: baseDirFlag,
}).pipe(Command.withDescription("Install a Refresh plugin."), Command.withHandler(runPluginAdd));

const removeCommand = Command.make("remove", {
  id: Argument.String("id").pipe(Argument.withDescription("Plugin identifier to uninstall.")),
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription("Uninstall a Refresh plugin while preserving its data directory."),
  Command.withHandler(runPluginRemove),
);

const listCommand = Command.make("list", {
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription("List installed Refresh plugins and their status."),
  Command.withHandler(runPluginList),
);

const enableCommand = Command.make("enable", {
  id: Argument.String("id").pipe(Argument.withDescription("Plugin identifier to enable.")),
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription("Enable a disabled or safe-mode-disabled Refresh plugin."),
  Command.withHandler(({ id, baseDir }) => enablePlugin(id, Option.getOrUndefined(baseDir))),
);

const disableCommand = Command.make("disable", {
  id: Argument.String("id").pipe(Argument.withDescription("Plugin identifier to disable.")),
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription("Disable an enabled Refresh plugin."),
  Command.withHandler(({ id, baseDir }) => disablePlugin(id, Option.getOrUndefined(baseDir))),
);

export const pluginCommand = Command.make("plugin").pipe(
  Command.withDescription("Manage Refresh plugins."),
  Command.withSubcommands([addCommand, removeCommand, listCommand, enableCommand, disableCommand]),
);
