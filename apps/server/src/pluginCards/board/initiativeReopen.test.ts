import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { ExitCode } from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../../processRunner.ts";
import { makeInitiativeReopen } from "./initiativeReopen.ts";

const input = { slug: "release-cleanup", reason: "--force was never wanted" };

const output = (fields: Partial<ProcessRunner.ProcessRunOutput> = {}) => ({
  stdout: '{"type":"initiative-reopen","slug":"release-cleanup"}',
  stderr: "",
  code: ExitCode(0),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
  ...fields,
});

const setup = Effect.fnUntraced(function* (
  run: ProcessRunner.ProcessRunner["Service"]["run"] = () => Effect.succeed(output()),
  dpInstalled = true,
) {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-reopen-" }));
  const dp = `${home}/dp`;
  if (dpInstalled) yield* fs.writeFileString(dp, "", { mode: 0o755 });
  const calls: Array<ProcessRunner.ProcessRunInput> = [];
  const runner = Layer.succeed(ProcessRunner.ProcessRunner, {
    run: (request) =>
      Effect.suspend(() => {
        calls.push(request);
        return run(request);
      }),
  });
  const { reopen } = yield* makeInitiativeReopen().pipe(
    Effect.provide(runner),
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provideService(HostProcess.Environment, { PATH: home }),
  );
  return { reopen, calls, dp };
});

it.layer(NodeServices.layer)("initiative reopen", (it) => {
  it.effect("reopens once with a dashed reason as one argument and a 60-second deadline", () =>
    Effect.gen(function* () {
      const { reopen, calls, dp } = yield* setup();
      expect(yield* reopen({ ...input, origin: "board" })).toEqual({ slug: "release-cleanup" });
      expect(calls).toHaveLength(1);
      const call = calls[0]!;
      expect(call.command).toBe(dp);
      expect(call.args).toEqual([
        "initiative",
        "reopen",
        "release-cleanup",
        "--reason=--force was never wanted",
        "--operator=rucode",
        "--confirm=initiative reopen release-cleanup",
        "--json",
      ]);
      expect(Duration.toMillis(Duration.fromInputUnsafe(call.timeout!))).toBe(60_000);
    }),
  );

  it.effect.each(["0", `A${"z".repeat(124)}._-`])("accepts the boundary slug %j", (slug) =>
    Effect.gen(function* () {
      const { reopen, calls } = yield* setup(() =>
        Effect.succeed(output({ stdout: JSON.stringify({ type: "initiative-reopen", slug }) })),
      );
      expect(yield* reopen({ slug, reason: "x" })).toEqual({ slug });
      expect(calls.map(({ args }) => args[2])).toEqual([slug]);
    }),
  );

  it.effect.each(["", "a".repeat(129), "-1", "a/b", "a b", "a\n"])(
    "refuses an invalid slug %j before invoking dp",
    (slug) =>
      Effect.gen(function* () {
        const { reopen, calls } = yield* setup();
        expect(yield* Effect.flip(reopen({ ...input, slug }))).toMatchObject({
          reason: "reopen-refused",
          detail: "That is not a valid initiative name.",
        });
        expect(calls).toEqual([]);
      }),
  );

  it.effect("reports a missing dp without running a command", () =>
    Effect.gen(function* () {
      const { reopen, calls } = yield* setup(undefined, false);
      expect(yield* Effect.flip(reopen(input))).toMatchObject({ reason: "dp-missing" });
      expect(calls).toEqual([]);
    }),
  );

  it.effect.each([
    {
      name: "an already open initiative",
      code: 1,
      stderr:
        "\nERROR_CODE=initiative_not_closed\n  dp: initiative release-cleanup is not closed\nMore detail\n",
      detail: "dp: initiative release-cleanup is not closed",
    },
    {
      name: "an older dp without the verb",
      code: 2,
      stderr: 'dp: unknown initiative command "reopen"\nUsage: dp initiative ...\n',
      detail: 'dp: unknown initiative command "reopen"',
    },
    {
      name: "an exit with no diagnostic",
      code: 3,
      stderr: "ERROR_CODE=unknown\n",
      detail: "dp exited with code 3.",
    },
  ])(
    "preserves the first dp diagnostic for $name and releases the claim",
    ({ code, stderr, detail }) =>
      Effect.gen(function* () {
        const { reopen, calls } = yield* setup(() =>
          Effect.succeed(output({ code: ExitCode(code), stderr })),
        );
        for (const _attempt of [1, 2]) {
          expect(yield* Effect.flip(reopen(input))).toMatchObject({
            reason: "reopen-refused",
            detail,
          });
        }
        expect(calls).toHaveLength(2);
      }),
  );

  it.effect.each([
    "",
    "{",
    '{"slug":"release-cleanup"}',
    '{"type":"initiative-close","slug":"release-cleanup"}',
    '{"type":"initiative-reopen"}',
    '{"type":"initiative-reopen","slug":17}',
    '{"type":"initiative-reopen","slug":"other"}',
  ])("refuses an invalid zero-exit reply %j", (stdout) =>
    Effect.gen(function* () {
      const { reopen } = yield* setup(() => Effect.succeed(output({ stdout })));
      expect(yield* Effect.flip(reopen(input))).toMatchObject({ reason: "reopen-refused" });
    }),
  );

  it.effect("reports an unknown outcome when the process runner times out", () =>
    Effect.gen(function* () {
      const { reopen } = yield* setup(({ command, args }) =>
        Effect.fail(
          new ProcessRunner.ProcessTimeoutError({
            command,
            argumentCount: args.length,
            timeoutMs: 60_000,
          }),
        ),
      );
      expect(yield* Effect.flip(reopen(input))).toMatchObject({ reason: "reopen-outcome-unknown" });
    }),
  );

  it.effect("reports an unknown outcome when dp returns no exit code", () =>
    Effect.gen(function* () {
      const { reopen } = yield* setup(() => Effect.succeed(output({ code: null })));
      expect(yield* Effect.flip(reopen(input))).toMatchObject({
        reason: "reopen-outcome-unknown",
        detail: "dp did not exit.",
      });
    }),
  );

  it.effect("rejects a concurrent reopen of the same slug and allows a different slug", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const { reopen, calls } = yield* setup(({ args }) =>
        args[2] === "release-cleanup"
          ? Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(finish)),
              Effect.as(output()),
            )
          : Effect.succeed(output({ stdout: '{"type":"initiative-reopen","slug":"other"}' })),
      );
      const first = yield* Effect.forkChild(reopen(input));
      yield* Effect.raceFirst(Deferred.await(started), Fiber.join(first));
      expect(yield* Effect.flip(reopen({ ...input, reason: "Retry" }))).toMatchObject({
        reason: "reopen-in-progress",
      });
      expect(yield* reopen({ ...input, slug: "other" })).toEqual({ slug: "other" });
      yield* Deferred.succeed(finish, undefined);
      expect(yield* Fiber.join(first)).toEqual({ slug: "release-cleanup" });
      expect(yield* reopen(input)).toEqual({ slug: "release-cleanup" });
      expect(calls.map(({ args }) => args[2])).toEqual([
        "release-cleanup",
        "other",
        "release-cleanup",
      ]);
    }),
  );
});
