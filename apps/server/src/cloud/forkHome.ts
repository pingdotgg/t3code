import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as CliError from "effect/cli/CliError";

import packageJson from "../../package.json" with { type: "json" };

/** Marks a T3 home that `t3 fork` builds from a repository instead of downloading releases. */
const FORK_FILE = "fork.json";
const ForkFile = Schema.fromJsonString(Schema.Struct({ repository: Schema.NonEmptyString }));
const decodeForkFile = Schema.decodeUnknownEffect(ForkFile);
const encodeForkFile = Schema.encodeEffect(ForkFile);

export class ForkError extends Schema.TaggedError<ForkError>()("ForkError", {
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.reason;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export const isForkBuild = (version: string) => /^\d+\.\d+\.\d+-fork\./.test(version);

/** The repository `baseDir` is built from; undefined when it follows releases. */
export const readForkRepository = Effect.fn("cloud.fork_home.read_repository")(function* (
  baseDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(baseDir, FORK_FILE);
  return yield* Effect.gen(function* () {
    if (!(yield* fs.exists(file))) return undefined;
    return (yield* decodeForkFile(yield* fs.readFileString(file))).repository;
  }).pipe(Effect.mapError((cause) => new ForkError({ reason: `Could not read ${file}.`, cause })));
});

/** Makes `baseDir` follow `repository`, or releases when it is undefined. */
export const followRepository = Effect.fn("cloud.fork_home.follow_repository")(function* (
  baseDir: string,
  repository: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(baseDir, FORK_FILE);
  yield* (
    repository === undefined
      ? fs.remove(filePath, { force: true })
      : encodeForkFile({ repository }).pipe(
          Effect.flatMap((contents) => writeFileStringAtomically({ filePath, contents })),
        )
  ).pipe(
    Effect.mapError((cause) => new ForkError({ reason: `Could not change ${filePath}.`, cause })),
  );
});

export const RELEASE_REFUSAL =
  "This T3 home runs a fork of T3 Code. On its machine, run `t3 update` to build the fork's newest commit, or `t3 fork --reset` to go back to releases.";

/**
 * Why `version` must not use `baseDir`: a release on a fork's data, or a fork on a home that
 * follows releases. Migrations cannot tell: a fork can change what it stores without adding one.
 */
export const homeMismatch = Effect.fn("cloud.fork_home.mismatch")(function* (
  baseDir: string,
  version: string = packageJson.version,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const onFork = yield* fs
    .exists(path.join(baseDir, FORK_FILE))
    .pipe(Effect.orElseSucceed(() => true));
  if (onFork === isForkBuild(version)) return undefined;
  return onFork
    ? RELEASE_REFUSAL
    : `This t3 is built from a fork, and ${baseDir} follows T3 Code releases. Run \`t3 fork <repository>\` to move it to the fork, or pass \`--base-dir\` for the home that runs it.`;
});
