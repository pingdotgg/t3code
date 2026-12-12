import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";

export const ForkUpdaterConfig = Schema.Struct({
  stagedUpdaterVersion: Schema.optional(Schema.Number),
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
    return yield* decodeForkUpdaterConfig(raw.value).pipe(Effect.orElseSucceed(() => null));
  },
);
