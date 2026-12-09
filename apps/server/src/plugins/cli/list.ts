import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as CliError from "effect/cli/CliError";
import { listInstalledPlugins } from "../installer/installer.ts";

export const runPluginList = Effect.fn("runPluginList")(function* ({
  baseDir,
}: {
  readonly baseDir: Option.Option<string>;
}) {
  const plugins = yield* listInstalledPlugins(Option.getOrUndefined(baseDir)).pipe(
    Effect.mapError((cause) => new CliError.UserError({ cause, userMessage: cause.message })),
  );
  const lines = plugins.map(
    (plugin) =>
      `${plugin.id}\t${plugin.version}\t${plugin.status}${plugin.acceptedRisk ? " (compatibility risk accepted)" : ""}`,
  );
  yield* Console.log(lines.length === 0 ? "No plugins installed." : lines.join("\n"));
});
