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
  "retries transient GraphQL failures, splits persistent batch timeouts, and keeps partial responses",
  () =>
    Effect.gen(function* () {
      const requestedBatches: Array<Array<number>> = [];
      let singlePrFailures = 0;

      const spawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
          const queryArg = args.find((arg) => arg.startsWith("query=")) ?? "";
          const ids = [...queryArg.matchAll(/pr(\d+):/g)].map((match) => Number(match[1]));
          requestedBatches.push(ids);

          // Simulate a batch that always 502s until split into smaller queries.
          if (ids.length > 2) {
            return makeHandle({ exitCode: 1, stderr: "gh: 502 Bad Gateway", stdout: "" });
          }

          // Simulate one transient 502 on the first half before succeeding.
          if (ids.includes(1) && singlePrFailures === 0) {
            singlePrFailures++;
            return makeHandle({
              exitCode: 1,
              stderr: "gh: 502 Bad Gateway",
              stdout: "<html>502</html>",
            });
          }

          // Simulate a partial GraphQL response (exit code 1 because #3 does not exist).
          const repository = Object.fromEntries(
            ids.map((id) => [`pr${id}`, id === 3 ? null : samplePr(`PR ${id}`)]),
          );
          return makeHandle({
            exitCode: ids.includes(3) ? 1 : 0,
            stdout: JSON.stringify({ data: { repository } }),
            stderr: ids.includes(3)
              ? "gh: Could not resolve to a PullRequest with the number of 3."
              : "",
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

      assert.deepStrictEqual(
        [...pullRequests.keys()].toSorted((a, b) => a - b),
        [1, 2, 4],
      );
      assert.strictEqual(pullRequests.get(1)?.body, "PR 1");
      assert.strictEqual(pullRequests.get(4)?.body, "PR 4");
      assert.isTrue(requestedBatches.some((batch) => batch.length === 4));
      assert.isTrue(requestedBatches.some((batch) => batch.length === 2));
    }),
);
