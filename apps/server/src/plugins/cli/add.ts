import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as CliError from "effect/cli/CliError";
import { resolveRefreshHostVersion } from "../hostVersion.ts";
import { installPlugin, resolvePluginSource } from "../installer/installer.ts";

export const runPluginAdd = Effect.fn("runPluginAdd")(function* ({
  spec,
  link,
  acceptRisk,
  baseDir,
}: {
  readonly spec: string;
  readonly link: boolean;
  readonly acceptRisk: boolean;
  readonly baseDir: Option.Option<string>;
}) {
  const plugin = yield* resolvePluginSource(spec, link).pipe(
    Effect.flatMap((source) =>
      installPlugin(
        source,
        { hostVersion: resolveRefreshHostVersion(), acceptRisk },
        Option.getOrUndefined(baseDir),
      ),
    ),
    Effect.mapError((cause) => new CliError.UserError({ cause, userMessage: cause.message })),
  );
  yield* Console.log(`Installed ${plugin.id} ${plugin.version} (${plugin.status}).`);
});
