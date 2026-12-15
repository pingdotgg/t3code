#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

class GenerationError extends Schema.TaggedError<GenerationError>()("GenerationError", {
  message: Schema.String,
}) {}

// The proto tree from TrogonStack/trogonai at 50c851f7803e9979808e952cafb65c3eefd238e0.
const protoTree = "c792dd1db2f967bd2ec60cdc508ee161cdcf7965";
const schemas = [
  "google/rpc/status",
  "trogonai/decider/v1/decide_request",
  "trogonai/decider/v1/decide_response",
  "trogonai/scheduler/schedules/v1/create_schedule",
  "trogonai/scheduler/schedules/v1/pause_schedule",
  "trogonai/scheduler/schedules/v1/resume_schedule",
  "trogonai/scheduler/schedules/v1/remove_schedule",
  "trogonai/scheduler/schedules/queries/v1/get_schedule_request",
  "trogonai/scheduler/schedules/queries/v1/get_schedule_response",
];

const template = JSON.stringify({
  version: "v2",
  plugins: [
    {
      local: "node_modules/.bin/protoc-gen-es",
      out: ".",
      include_imports: true,
      exclude_types: ["elixirpb"],
      opt: ["target=ts", "import_extension=ts"],
    },
  ],
});

export const generate = Effect.fn("generateScheduler")(function* (checkout: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const cwd = path.resolve(checkout, "tsworkspace/packages/proto");
  const output = path.resolve(import.meta.dirname, "../src/scheduledTasks/trogon/_generated");
  const temp = yield* fs.makeTempDirectoryScoped();
  const image = path.join(temp, "scheduler.bin");

  const tree = yield* spawner.string(
    ChildProcess.make("git", ["rev-parse", "HEAD:proto"], { cwd }),
  );
  if (tree.trim() !== protoTree)
    return yield* new GenerationError({ message: "Unexpected scheduler schema revision." });
  const run = Effect.fn("generateScheduler.run")(function* (
    cmd: string,
    args: string[],
    dir: string,
  ) {
    const status = yield* spawner.exitCode(
      ChildProcess.make(cmd, args, { cwd: dir, stderr: "inherit" }),
    );
    if (status !== 0)
      return yield* new GenerationError({ message: `${cmd} failed with status ${status}.` });
  });
  yield* run("git", ["diff", "--quiet", "HEAD", "--", "../../../proto"], cwd);
  yield* run(
    "mise",
    [
      "exec",
      "--",
      "buf",
      "build",
      "../../../proto",
      "--as-file-descriptor-set",
      "--exclude-source-info",
      "--output",
      image,
    ],
    cwd,
  );
  yield* run(
    "mise",
    [
      "exec",
      "--",
      "buf",
      "generate",
      image,
      "--template",
      template,
      "--output",
      temp,
      ...schemas.flatMap((name) => ["--path", `${name}.proto`]),
    ],
    cwd,
  );
  for (const file of yield* fs.readDirectory(temp, { recursive: true })) {
    if (!file.endsWith("_pb.ts")) continue;
    const source = yield* fs.readFileString(path.join(temp, file));
    const dest = path.join(output, file);
    yield* fs.makeDirectory(path.dirname(dest), { recursive: true });
    yield* fs.writeFileString(
      dest,
      source.replace(/^\/\/.*$|\/\*[\s\S]*?\*\//gm, "").replace(/\n\s*\n/g, "\n"),
    );
  }
  yield* run("vp", ["fmt", output], import.meta.dirname);
});

if (import.meta.main) {
  Command.make(
    "generate:scheduler",
    { checkout: Argument.String("trogonai-checkout") },
    ({ checkout }) => Effect.scoped(generate(checkout)),
  ).pipe(
    Command.run({ version: "1.0.0" }),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
