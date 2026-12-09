import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as CliError from "effect/cli/CliError";

import { removeInstalledPlugin } from "../installer/remove.ts";

export const runPluginRemove = Effect.fn("PluginCli.remove")(function* ({
  id,
  baseDir,
}: {
  readonly id: string;
  readonly baseDir: Option.Option<string>;
}) {
  const { dataDirPreserved } = yield* removeInstalledPlugin(
    id,
    Option.getOrUndefined(baseDir),
  ).pipe(Effect.mapError((cause) => new CliError.UserError({ cause, userMessage: cause.message })));
  yield* Console.log(`Removed ${id}. Plugin data preserved at ${dataDirPreserved}.`);
});
