import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as SpotlightExclusion from "./SpotlightExclusion.ts";

function makeProcessOutput(stdout: string, code: number | null = 0, timedOut = false) {
  return {
    stdout,
    stderr: "",
    code: code === null ? null : ChildProcessSpawner.ExitCode(code),
    timedOut,
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutInvalidUtf8: false,
    stderrInvalidUtf8: false,
  } satisfies ProcessRunner.ProcessRunOutput;
}

function makeTestLayer(options: {
  readonly platform?: NodeJS.Platform;
  readonly baseDir: string;
  readonly onRun?: (
    input: ProcessRunner.ProcessRunInput,
  ) => Effect.Effect<ProcessRunner.ProcessRunOutput>;
}) {
  const runnerLayer = Layer.succeed(
    ProcessRunner.ProcessRunner,
    ProcessRunner.ProcessRunner.of({
      run: (input) =>
        options.onRun ? options.onRun(input) : Effect.succeed(makeProcessOutput("{}")),
    }),
  );

  return SpotlightExclusion.layer.pipe(
    Layer.provide(ServerConfig.layerTest(options.baseDir, options.baseDir)),
    Layer.provide(Layer.succeed(HostProcess.Platform, options.platform ?? "darwin")),
    Layer.provide(runnerLayer),
    Layer.provide(NodeServices.layer),
  );
}

describe("SpotlightExclusion", () => {
  it.effect("reports unavailable and rejects writes on non-macOS hosts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-spotlight-linux-" }),
      );
      let calls = 0;

      const testLayer = makeTestLayer({
        platform: "linux",
        baseDir,
        onRun: () => {
          calls += 1;
          return Effect.succeed(makeProcessOutput("{}"));
        },
      });

      const status = yield* Effect.flatMap(
        SpotlightExclusion.SpotlightExclusion,
        (service) => service.getStatus,
      ).pipe(Effect.provide(testLayer));

      expect(status).toEqual({
        available: false,
        directory: baseDir,
        excluded: false,
        excludedByParent: null,
      });

      const writeExit = yield* Effect.exit(
        Effect.flatMap(SpotlightExclusion.SpotlightExclusion, (service) =>
          service.setExcluded({ excluded: true }),
        ).pipe(Effect.provide(testLayer)),
      );
      expect(Exit.isFailure(writeExit)).toBe(true);
      if (Exit.isFailure(writeExit)) {
        const failure = writeExit.cause.reasons.find((reason) => reason._tag === "Fail");
        expect(failure?._tag === "Fail" ? failure.error.reason : undefined).toBe("unsupported");
      }
      expect(calls).toBe(0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("detects direct exclusion and deepest parent exclusion", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const parentDir = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-spotlight-parent-" }),
      );
      const baseDir = `${parentDir}/.t3`;
      yield* fs.makeDirectory(baseDir, { recursive: true });

      const testLayer = makeTestLayer({
        baseDir,
        onRun: () =>
          Effect.succeed(
            makeProcessOutput(
              JSON.stringify({
                ok: true,
                exclusions: ["/", `${parentDir}/`, `${baseDir}/`],
              }),
            ),
          ),
      });

      const status = yield* Effect.flatMap(
        SpotlightExclusion.SpotlightExclusion,
        (service) => service.getStatus,
      ).pipe(Effect.provide(testLayer));

      expect(status).toEqual({
        available: true,
        directory: baseDir,
        excluded: true,
        excludedByParent: parentDir,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("adds and removes exclusions with idempotency and readback verification", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const parentDir = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-spotlight-rw-" }),
      );
      const baseDir = `${parentDir}/.t3`;
      yield* fs.makeDirectory(baseDir, { recursive: true });

      let exclusions = ["/Users/example/Codebase"];
      const commands: Array<ReadonlyArray<string>> = [];

      const testLayer = makeTestLayer({
        baseDir,
        onRun: (input) => {
          const separatorIndex = input.args.indexOf("--");
          const scriptArgs = separatorIndex === -1 ? [] : input.args.slice(separatorIndex + 1);
          commands.push(scriptArgs);
          if (scriptArgs[0] === "list") {
            return Effect.succeed(makeProcessOutput(JSON.stringify({ ok: true, exclusions })));
          }
          if (scriptArgs[0] === "set") {
            const target = scriptArgs[1]!;
            const nextExcluded = scriptArgs[2] === "1";
            const before = [...exclusions];
            exclusions = nextExcluded
              ? [...exclusions.filter((entry) => entry !== target), target]
              : exclusions.filter((entry) => entry !== target);
            return Effect.succeed(
              makeProcessOutput(JSON.stringify({ ok: true, before, after: exclusions })),
            );
          }
          return Effect.succeed(makeProcessOutput("{}"));
        },
      });

      const result = yield* Effect.gen(function* () {
        const service = yield* SpotlightExclusion.SpotlightExclusion;
        const added = yield* service.setExcluded({ excluded: true });
        const addedAgain = yield* service.setExcluded({ excluded: true });
        const removed = yield* service.setExcluded({ excluded: false });
        return { added, addedAgain, removed };
      }).pipe(Effect.provide(testLayer));

      expect(result.added).toEqual({
        available: true,
        directory: baseDir,
        excluded: true,
        excludedByParent: null,
      });
      expect(result.addedAgain).toEqual(result.added);
      expect(result.removed).toEqual({
        available: true,
        directory: baseDir,
        excluded: false,
        excludedByParent: null,
      });
      // Second add is a no-op after reading the list; total set calls should be 2 (add + remove).
      expect(commands.filter((args) => args[0] === "set")).toEqual([
        ["set", baseDir, "1"],
        ["set", baseDir, "0"],
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("fails with verification_failed if an unrelated exclusion disappears", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const parentDir = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-spotlight-verify-" }),
      );
      const baseDir = `${parentDir}/.t3`;
      yield* fs.makeDirectory(baseDir, { recursive: true });

      const testLayer = makeTestLayer({
        baseDir,
        onRun: (input) => {
          const separatorIndex = input.args.indexOf("--");
          const scriptArgs = separatorIndex === -1 ? [] : input.args.slice(separatorIndex + 1);
          if (scriptArgs[0] === "list") {
            return Effect.succeed(
              makeProcessOutput(
                JSON.stringify({ ok: true, exclusions: ["/Users/example/Codebase"] }),
              ),
            );
          }
          return Effect.succeed(
            makeProcessOutput(
              JSON.stringify({
                ok: true,
                before: ["/Users/example/Codebase"],
                after: [baseDir],
              }),
            ),
          );
        },
      });

      const exit = yield* Effect.exit(
        Effect.flatMap(SpotlightExclusion.SpotlightExclusion, (service) =>
          service.setExcluded({ excluded: true }),
        ).pipe(Effect.provide(testLayer)),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail");
        expect(failure?._tag === "Fail" ? failure.error.reason : undefined).toBe(
          "verification_failed",
        );
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("surfaces unavailable CoreServices symbols cleanly", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-spotlight-unavail-" }),
      );

      const testLayer = makeTestLayer({
        baseDir,
        onRun: () =>
          Effect.succeed(makeProcessOutput(JSON.stringify({ ok: false, code: "unavailable" }))),
      });

      const status = yield* Effect.flatMap(
        SpotlightExclusion.SpotlightExclusion,
        (service) => service.getStatus,
      ).pipe(Effect.provide(testLayer));

      expect(status).toEqual({
        available: false,
        directory: baseDir,
        excluded: false,
        excludedByParent: null,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
