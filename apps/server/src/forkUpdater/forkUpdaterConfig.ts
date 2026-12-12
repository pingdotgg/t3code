import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";

export const ForkUpdaterConfig = Schema.Struct({
  stagedUpdaterPath: Schema.optional(Schema.String),
  repoDir: Schema.String,
  rebuildCommand: Schema.String,
  upstreamRebuildCommand: Schema.optional(Schema.String),
  builtSha: Schema.String,
  branches: Schema.Record(Schema.String, Schema.String),
});
export type ForkUpdaterConfig = typeof ForkUpdaterConfig.Type;

const decodeForkUpdaterConfig = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ForkUpdaterConfig),
);

export const readForkUpdaterConfig = Effect.fn("forkUpdaterConfig.readForkUpdaterConfig")(
  function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const home = yield* HostProcess.HomeDirectory;
    const environment = yield* HostProcess.Environment;
    const configPath = environment.T3_FORK_UPDATER_CONFIG ?? `${home}/.t3/fork-updater.json`;
    const raw = yield* fileSystem.readFileString(configPath).pipe(Effect.option);
    if (Option.isNone(raw)) return null;
    const config = yield* decodeForkUpdaterConfig(raw.value).pipe(Effect.orElseSucceed(() => null));
    if (!config || config.stagedUpdaterPath !== undefined) return config;
    // Earlier Beta installs recorded the launcher only in this exact command format.
    // Extract the executable as data; never evaluate the command to discover its path.
    const launcher = /^(\/[^\r\n]*\/update\.sh) --local --restart$/.exec(
      config.rebuildCommand,
    )?.[1];
    return launcher ? { ...config, stagedUpdaterPath: launcher } : config;
  },
);
