import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { formatReleaseSummary, readPullRequests } from "./generate-release-notes.ts";

const commit = (subject: string) => ({ subject, authorName: "Ada" });

const samplePr = (body: string) => ({
  body,
  additions: 10,
  deletions: 2,
  changedFiles: 1,
  author: { __typename: "User", login: "ada", name: "Ada" },
});

const encoder = new TextEncoder();

function makeHandle(reply: {
  readonly exitCode: number;
  readonly stdout?: string;
  readonly stderr?: string;
}) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(reply.exitCode)),
    exitStatus: Effect.succeed({
      _tag: "Exited",
      code: ChildProcessSpawner.ExitCode(reply.exitCode),
    }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: reply.stdout ? Stream.make(encoder.encode(reply.stdout)) : Stream.empty,
    stderr: reply.stderr ? Stream.make(encoder.encode(reply.stderr)) : Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

it("leaves mobile-only fixes out of the remaining count", () => {
  const summary = formatReleaseSummary(
    [
      commit("feat(web): add thing (#1)"),
      commit("fix(mobile): mobile only (#2)"),
      commit("perf(ios,android): mobile only (#3)"),
      commit("fix(web,mobile): shared (#4)"),
      commit("fix: unscoped (#5)"),
    ],
    [{ label: "Thing", detail: "Users can do the thing.", commits: [1] }],
  );

  assert.deepStrictEqual(
    summary,
    Option.some("- **Thing.** Users can do the thing.\n\n### Plus 2 more bug fixes."),
  );
});

it.effect(
  "retries transient 502s, splits persistent batch timeouts, and retries partial INTERNAL errors",
  () =>
    Effect.gen(function* () {
      const requestedBatches: Array<Array<number>> = [];
      let transientHalfFailures = 0;
      let internalPr4Failures = 0;

      const spawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
          const queryArg = args.find((arg) => arg.startsWith("query=")) ?? "";
          const ids = [...queryArg.matchAll(/pr(\d+):/g)].map((match) => Number(match[1]));
          requestedBatches.push(ids);

          // Batch of 4 always 502s so it must retry once, then split into [1, 2] and [3, 4].
          if (ids.length > 2) {
            return makeHandle({ exitCode: 1, stderr: "gh: 502 Bad Gateway", stdout: "" });
          }

          // First half fails once with HTML 502, then succeeds on retry without splitting.
          if (ids.length === 2 && ids.includes(1) && transientHalfFailures === 0) {
            transientHalfFailures++;
            return makeHandle({
              exitCode: 1,
              stderr: "gh: 502 Bad Gateway",
              stdout: "<html>502</html>",
            });
          }

          // Second half returns NOT_FOUND for #3 and a transient INTERNAL error for #4 once.
          if (ids.length === 2 && ids.includes(3)) {
            internalPr4Failures++;
            return makeHandle({
              exitCode: 1,
              stdout: JSON.stringify({
                data: { repository: { pr3: null, pr4: null } },
                errors: [
                  {
                    type: "NOT_FOUND",
                    path: ["repository", "pr3"],
                    message: "Could not resolve #3",
                  },
                  { type: "INTERNAL", path: ["repository", "pr4"], message: "Temporary failure" },
                ],
              }),
              stderr: "gh: Temporary failure",
            });
          }

          const repository = Object.fromEntries(ids.map((id) => [`pr${id}`, samplePr(`PR ${id}`)]));
          return makeHandle({ exitCode: 0, stdout: JSON.stringify({ data: { repository } }) });
        }),
      );

      const clock = yield* Clock.Clock;
      const pullRequests = yield* readPullRequests("pingdotgg/t3code", [1, 2, 3, 4]).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(Clock.Clock, {
          ...clock,
          sleep: () => Effect.void,
        }),
      );

      assert.deepStrictEqual(
        [...pullRequests.keys()].toSorted((a, b) => a - b),
        [1, 2, 4],
      );
      assert.strictEqual(pullRequests.get(1)?.body, "PR 1");
      assert.strictEqual(pullRequests.get(4)?.body, "PR 4");
      assert.strictEqual(internalPr4Failures, 1);
      assert.deepStrictEqual(requestedBatches, [
        [1, 2, 3, 4],
        [1, 2, 3, 4],
        [1, 2],
        [1, 2],
        [3, 4],
        [4],
      ]);
    }),
);

it.effect("stops immediately without splitting on global FORBIDDEN responses", () =>
  Effect.gen(function* () {
    const requestedBatches: Array<Array<number>> = [];

    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
        const queryArg = args.find((arg) => arg.startsWith("query=")) ?? "";
        const ids = [...queryArg.matchAll(/pr(\d+):/g)].map((match) => Number(match[1]));
        requestedBatches.push(ids);
        return makeHandle({
          exitCode: 1,
          stdout: JSON.stringify({
            data: null,
            errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }],
          }),
          stderr: "gh: Resource not accessible by integration",
        });
      }),
    );

    const clock = yield* Clock.Clock;
    const pullRequests = yield* readPullRequests("pingdotgg/t3code", [1, 2, 3, 4]).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(Clock.Clock, {
        ...clock,
        sleep: () => Effect.void,
      }),
    );

    assert.strictEqual(pullRequests.size, 0);
    assert.deepStrictEqual(requestedBatches, [[1, 2, 3, 4]]);
  }),
);
