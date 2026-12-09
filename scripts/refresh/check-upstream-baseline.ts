import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  PatchRegistryEntry,
  type UpstreamBaseline,
  UpstreamBaselineFile,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const decodeBaseline = Schema.decodeEffect(Schema.fromJsonString(UpstreamBaselineFile));
const decodePatch = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      ...PatchRegistryEntry.fields,
      exitCondition: Schema.optionalKey(Schema.String),
    }),
  ),
);
const encodeReport = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

class UpstreamGitDiffError extends Schema.TaggedError<UpstreamGitDiffError>()(
  "UpstreamGitDiffError",
  {
    upstreamCommit: Schema.String,
    exitCode: Schema.Int,
  },
) {
  override get message(): string {
    return `Git could not compare the checkout with upstream ${this.upstreamCommit} (exit ${this.exitCode}).`;
  }
}

const readUpstreamChanges = Effect.fn("refresh.readUpstreamChanges")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* HostProcess.WorkingDirectory;
  const baseline = yield* fs
    .readFileString(path.join(cwd, "refresh", "upstream-baseline.json"))
    .pipe(Effect.flatMap(decodeBaseline));
  const patchesDir = path.resolve(cwd, baseline.patchesDir);
  const entries = yield* fs.readDirectory(patchesDir);
  const patches = yield* Effect.forEach(
    entries.filter((name) => name.endsWith(".json")),
    (name) =>
      fs.readFileString(path.join(patchesDir, name)).pipe(
        Effect.flatMap(decodePatch),
        Effect.map((patch) => ({ ...patch, exitCondition: patch.exitCondition ?? "" })),
      ),
  );

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Exclude additions. A rename still removes the original upstream path.
  const diff = ChildProcess.make(
    "git",
    [
      "diff",
      "--name-only",
      "--no-renames",
      "--diff-filter=a",
      "-z",
      "--end-of-options",
      baseline.upstreamCommit,
      "--",
    ],
    { cwd, stderr: "inherit" },
  );
  const output = yield* Effect.scoped(
    Effect.gen(function* () {
      const process = yield* spawner.spawn(diff);
      const output = yield* process.stdout.pipe(Stream.decodeText(), Stream.mkString);
      const exitCode = yield* process.exitCode;
      if (exitCode !== 0) {
        return yield* new UpstreamGitDiffError({
          upstreamCommit: baseline.upstreamCommit,
          exitCode,
        });
      }
      return output;
    }),
  );

  const modifiedUpstreamPaths = output.split("\0").filter(Boolean);
  return {
    baseline: { ...baseline, patches },
    modifiedUpstreamPaths,
  };
});

export function runUpstreamBaselineCheck<Result extends { readonly ok: boolean }>(
  verify: (baseline: UpstreamBaseline, modifiedUpstreamPaths: ReadonlyArray<string>) => Result,
) {
  const command = Command.make("check-upstream-baseline", {}, () =>
    Effect.gen(function* () {
      const { baseline, modifiedUpstreamPaths } = yield* readUpstreamChanges();
      const result = verify(baseline, modifiedUpstreamPaths);
      yield* Console.log(
        yield* encodeReport({
          upstreamCommit: baseline.upstreamCommit,
          modifiedUpstreamPaths,
          ...result,
        }),
      );
      if (!result.ok) process.exitCode = 1;
    }),
  ).pipe(
    Command.withDescription("Verify that every modified upstream file has a Refresh patch entry."),
  );

  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
