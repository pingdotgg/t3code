import { LocalProviderInstallPointer } from "@t3tools/contracts";
import type { ProviderInstallationError } from "@t3tools/plugin-api/installation";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Argument, Command, Flag } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import * as ServerConfig from "../config.ts";
import { resolveBaseDir } from "../os-jank.ts";
import * as ProviderPluginInstaller from "../plugins/ProviderPluginInstaller.ts";
import { baseDirFlag } from "./serverFlags.ts";

const description = "Install and manage locally trusted provider plugins.";
const lockSha256Flag = Flag.String("lock-sha256").pipe(
  Flag.withSchema(LocalProviderInstallPointer.fields.lockSha256),
  Flag.withDescription("Expected SHA-256 of lock.json for a local store."),
  Flag.optional,
);

type Installer = ProviderPluginInstaller.ProviderPluginInstaller["Service"];
type Status = Effect.Success<ReturnType<Installer["install"]>>;

function formatStatus(status: Status | undefined) {
  if (!status) return "No installed provider selection.";
  return [
    ...(status.lockSha256 === undefined ? [] : [`Provider lock ${status.lockSha256}`]),
    ...status.plugins.map(({ enabled, release }) => {
      const unavailable = status.unavailable.find(({ pluginId }) => pluginId === release.pluginId);
      const state = unavailable
        ? `unavailable (${unavailable.reason})`
        : enabled
          ? "enabled"
          : "disabled";
      const label = release.title ? `${release.title} (${release.pluginId})` : release.pluginId;
      return `${label} ${release.releaseId} ${state}`;
    }),
    ...status.remotes.map(
      ({ source, pluginId }) => `Remote provider ${pluginId} from ${new URL(source).origin}`,
    ),
  ].join("\n");
}

const run = Effect.fn("plugins.run")(function* (
  configuredBaseDir: Option.Option<string>,
  use: (installer: Installer) => Effect.Effect<Status | undefined, ProviderInstallationError>,
) {
  const envHome = yield* Config.String("T3CODE_HOME").pipe(Config.option);
  const baseDir = yield* resolveBaseDir(
    Option.getOrUndefined(Option.orElse(configuredBaseDir, () => envHome)),
  );
  const { stateDir } = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
  const result = yield* Effect.flatMap(ProviderPluginInstaller.ProviderPluginInstaller, use).pipe(
    Effect.provide(ProviderPluginInstaller.layer(stateDir)),
    Effect.mapError((cause) => new CliError.UserError({ cause, userMessage: cause.message })),
  );
  yield* Console.log(formatStatus(result));
});

const add = Command.make("add", {
  url: Argument.String("url").pipe(
    Argument.withDescription("Provider release descriptor URL from a trusted publisher."),
  ),
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription(
    "Add or update a live provider from a release URL. Keep other providers. Restart T3 Code to load it.",
  ),
  Command.withHandler(({ url, baseDir }) => run(baseDir, (installer) => installer.add(url))),
);

const install = Command.make("install", {
  source: Argument.String("path-or-url").pipe(
    Argument.withDescription("Local store path or provider release descriptor URL."),
  ),
  lockSha256: lockSha256Flag,
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription(
    "Replace the provider selection with a local store or a live provider release URL. Restart T3 Code to load it.",
  ),
  Command.withHandler(({ source, lockSha256, baseDir }) =>
    run(baseDir, (installer) => installer.install(source, Option.getOrUndefined(lockSha256))),
  ),
);

const status = Command.make("status", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("Show the installed provider selection."),
  Command.withHandler(({ baseDir }) => run(baseDir, (installer) => installer.status())),
);

const disable = Command.make("disable", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("Disable installed providers and retain their account ownership."),
  Command.withHandler(({ baseDir }) => run(baseDir, (installer) => installer.disable())),
);

const rollback = Command.make("rollback", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("Restore the previous provider selection."),
  Command.withHandler(({ baseDir }) => run(baseDir, (installer) => installer.rollback())),
);

export const pluginsCommand = Command.make("plugins").pipe(
  Command.withDescription(description),
  Command.withSubcommands([add, install, status, disable, rollback]),
);
