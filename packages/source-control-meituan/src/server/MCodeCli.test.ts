import { describe, expect, it } from "@effect/vitest";
import { VcsProcessExitError } from "@t3tools/contracts";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as MCodeCli from "./MCodeCli.ts";
import { classifyMCodeCommand } from "./MCodeCli.ts";

let runs = 0;

const layerFor = (run: SourceControlHost.SourceControlHost["Service"]["process"]["run"]) =>
  MCodeCli.layer.pipe(Layer.provide(TestHost.layer({ process: { run } })));

const readArgs = ["pr", "-R", "team/service", "view", "22", "--json"];

describe("MCodeCli read cache", () => {
  it.effect("shares a read across cwd and operation within the TTL", () =>
    Effect.gen(function* () {
      runs = 0;
      const cli = yield* MCodeCli.MCodeCli;
      const first = yield* cli.run({ cwd: "/a", operation: "first", args: readArgs });
      const second = yield* cli.run({ cwd: "/b", operation: "second", args: readArgs });
      expect(first.stdout).toBe("ok");
      expect(second.stdout).toBe("ok");
      expect(runs).toBe(1);

      yield* TestClock.adjust("16 seconds");
      yield* cli.run({ cwd: "/a", operation: "first", args: readArgs });
      expect(runs).toBe(2);
    }).pipe(
      Effect.provide(
        layerFor(() => {
          runs++;
          return Effect.succeed(TestHost.processOutput("ok"));
        }),
      ),
    ),
  );

  it.effect("coalesces concurrent identical reads into one CLI run", () => {
    const signal: { started?: Deferred.Deferred<void>; gate?: Deferred.Deferred<void> } = {};
    return Effect.gen(function* () {
      runs = 0;
      signal.started = yield* Deferred.make<void>();
      signal.gate = yield* Deferred.make<void>();
      const cli = yield* MCodeCli.MCodeCli;
      const both = yield* Effect.all(
        [
          cli.run({ cwd: "/a", operation: "first", args: readArgs }),
          cli.run({ cwd: "/b", operation: "second", args: readArgs }),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.forkChild);
      yield* Deferred.await(signal.started);
      expect(runs).toBe(1);
      yield* Deferred.succeed(signal.gate, undefined);
      const outputs = yield* Fiber.join(both);
      expect(outputs.map((output) => output.stdout)).toEqual(["ok", "ok"]);
      expect(runs).toBe(1);
    }).pipe(
      Effect.provide(
        layerFor(() => {
          runs++;
          return Effect.gen(function* () {
            yield* Deferred.succeed(signal.started!, undefined);
            yield* Deferred.await(signal.gate!);
            return TestHost.processOutput("ok");
          });
        }),
      ),
    );
  });

  it.effect("does not cache failures", () =>
    Effect.gen(function* () {
      runs = 0;
      const cli = yield* MCodeCli.MCodeCli;
      const first = yield* cli
        .run({ cwd: "/repo", operation: "first", args: readArgs })
        .pipe(Effect.flip);
      expect(first.operation).toBe("first");
      const second = yield* cli
        .run({ cwd: "/repo", operation: "second", args: readArgs })
        .pipe(Effect.flip);
      expect(second.operation).toBe("second");
      expect(runs).toBe(2);
    }).pipe(
      Effect.provide(
        layerFor((input) => {
          runs++;
          return Effect.fail(
            new VcsProcessExitError({
              operation: input.operation,
              command: input.command,
              cwd: input.cwd,
              exitCode: 1,
              detail: "command failed",
            }),
          );
        }),
      ),
    ),
  );

  it.effect("does not cache truncated or oversized successful responses", () =>
    Effect.gen(function* () {
      runs = 0;
      const cli = yield* MCodeCli.MCodeCli;
      yield* cli.run({ cwd: "/repo", operation: "first", args: readArgs });
      yield* cli.run({ cwd: "/repo", operation: "second", args: readArgs });
      yield* cli.run({ cwd: "/repo", operation: "third", args: readArgs });
      expect(runs).toBe(3);

      // The third, ordinary response is the first one worth keeping.
      yield* cli.run({ cwd: "/repo", operation: "fourth", args: readArgs });
      expect(runs).toBe(3);
    }).pipe(
      Effect.provide(
        layerFor(() => {
          runs++;
          if (runs === 1)
            return Effect.succeed({
              ...TestHost.processOutput("small"),
              stdoutTruncated: true,
            });
          if (runs === 2) return Effect.succeed(TestHost.processOutput("x".repeat(512 * 1024 + 1)));
          return Effect.succeed(TestHost.processOutput("ok"));
        }),
      ),
    ),
  );

  it.effect("does not cache writes and drops repository reads around them", () =>
    Effect.gen(function* () {
      runs = 0;
      const cli = yield* MCodeCli.MCodeCli;
      const read = {
        cwd: "/repo",
        operation: "list",
        args: ["repo", "-R", "team/service", "branch", "view", "main", "--json"],
      };
      yield* cli.run(read);
      yield* cli.run(read);
      expect(runs).toBe(1);

      yield* cli.run({
        cwd: "/repo",
        operation: "associate",
        args: ["pr", "-R", "team/service", "create", "--title", "x"],
      });
      expect(runs).toBe(2);

      yield* cli.run(read);
      expect(runs).toBe(3);
    }).pipe(
      Effect.provide(
        layerFor(() => {
          runs++;
          return Effect.succeed(TestHost.processOutput("ok"));
        }),
      ),
    ),
  );

  it.effect("never caches a write whose flag value looks like a read subcommand", () =>
    Effect.gen(function* () {
      runs = 0;
      const cli = yield* MCodeCli.MCodeCli;
      const read = {
        cwd: "/repo",
        operation: "list",
        args: ["repo", "-R", "team/service", "branch", "view", "main", "--json"],
      };
      yield* cli.run(read);
      yield* cli.run(read);
      expect(runs).toBe(1);

      yield* cli.run({
        cwd: "/repo",
        operation: "delete",
        args: ["repo", "-R", "team/service", "branch", "--target", "view", "delete"],
      });
      expect(runs).toBe(2);

      yield* cli.run(read);
      expect(runs).toBe(3);
    }).pipe(
      Effect.provide(
        layerFor(() => {
          runs++;
          return Effect.succeed(TestHost.processOutput("ok"));
        }),
      ),
    ),
  );

  it.effect("bounds CLI output and clamps oversized read budgets", () => {
    const budgets: Array<number | undefined> = [];
    return Effect.gen(function* () {
      const cli = yield* MCodeCli.MCodeCli;
      yield* cli.run({
        cwd: "/repo",
        operation: "default",
        args: ["pr", "-R", "team/service", "view", "1", "--json"],
      });
      yield* cli.run({
        cwd: "/repo",
        operation: "huge",
        args: ["pr", "-R", "team/service", "view", "2", "--json"],
        maxOutputBytes: 100_000_000,
      });
      expect(budgets).toEqual([MCodeCli.DEFAULT_MAX_OUTPUT_BYTES, MCodeCli.MAX_OUTPUT_BYTES]);
      expect(MCodeCli.DEFAULT_MAX_OUTPUT_BYTES).toBeLessThanOrEqual(2_000_000);
    }).pipe(
      Effect.provide(
        layerFor((input) => {
          budgets.push(input.maxOutputBytes);
          return Effect.succeed(TestHost.processOutput("ok"));
        }),
      ),
    );
  });

  it.effect("keeps an in-flight pre-write read out of the post-write cache", () => {
    let marker = "old";
    const signal: { started?: Deferred.Deferred<void>; gate?: Deferred.Deferred<void> } = {};
    return Effect.gen(function* () {
      runs = 0;
      marker = "old";
      signal.started = yield* Deferred.make<void>();
      signal.gate = yield* Deferred.make<void>();
      const cli = yield* MCodeCli.MCodeCli;
      const read = {
        cwd: "/repo",
        operation: "list",
        args: ["repo", "-R", "team/service", "branch", "view", "main", "--json"],
      };
      const pending = yield* cli.run(read).pipe(Effect.forkChild);
      yield* Deferred.await(signal.started);
      yield* cli.run({
        cwd: "/repo",
        operation: "associate",
        args: ["pr", "-R", "team/service", "create", "--title", "x"],
      });
      yield* Deferred.succeed(signal.gate, undefined);
      // The read that began before the write still resolves to the pre-write snapshot.
      expect((yield* Fiber.join(pending)).stdout).toBe("old");
      // The next read must not reuse that stale result.
      expect((yield* cli.run(read)).stdout).toBe("new");
    }).pipe(
      Effect.provide(
        layerFor((input) => {
          if (input.args.includes("create")) {
            marker = "new";
            return Effect.succeed(TestHost.processOutput("written"));
          }
          runs++;
          const captured = marker;
          return captured === "old"
            ? Effect.gen(function* () {
                yield* Deferred.succeed(signal.started!, undefined);
                yield* Deferred.await(signal.gate!);
                return TestHost.processOutput(captured);
              })
            : Effect.succeed(TestHost.processOutput(captured));
        }),
      ),
    );
  });
});

describe("classifyMCodeCommand", () => {
  it("reads the repository through both flag spellings", () => {
    for (const flag of ["--repo=team/service", "-R=team/service"]) {
      expect(classifyMCodeCommand(["pr", flag, "view", "22"])).toEqual({
        cacheable: true,
        scope: "repo:team/service",
        repository: "team/service",
        ignoreCwd: true,
      });
    }
  });

  it("fails closed when a flag value sits where a read subcommand belongs", () => {
    expect(
      classifyMCodeCommand(["repo", "-R", "team/service", "branch", "--target", "view", "delete"]),
    ).toEqual({
      cacheable: false,
      scope: "global",
      repository: "team/service",
      ignoreCwd: false,
    });
  });
});
