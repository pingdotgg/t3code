import { expect, it } from "@effect/vitest";
import { OrchestratorMcpFailure, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ToolFailures from "./ToolFailures.ts";

it("reads a failure's closed code and never a value it carries", () => {
  expect(
    ToolFailures.declaredFailureCode(
      new OrchestratorMcpFailure({ code: "thread_not_found", message: "No." }),
    ),
  ).toBe("thread_not_found");
  // Only the orchestrator's `code` is a closed list; another error's may be a value.
  expect(
    ToolFailures.declaredFailureCode({
      _tag: "PullRequestUnavailableError",
      code: "/home/ana/app",
    }),
  ).toBe("PullRequestUnavailableError");
  expect(
    ToolFailures.declaredFailureCode(new Error("/home/ana/app is not a repository")),
  ).toBeUndefined();
});

it("reads the finer code an error declares in place of its tag", () => {
  expect(
    ToolFailures.declaredFailureCode({
      _tag: "PullRequestForgeError",
      [ToolFailures.FailureCode]: "PullRequestForgeRateLimited",
    }),
  ).toBe("PullRequestForgeRateLimited");
  expect(
    ToolFailures.declaredFailureCode({
      _tag: "PullRequestForgeError",
      [ToolFailures.FailureCode]: 429,
    }),
  ).toBe("PullRequestForgeError");
});

it.effect("keeps each tool's latest failure per thread, for as long as a report can mean it", () =>
  Effect.gen(function* () {
    const failures = yield* ToolFailures.ToolFailures;
    const thread = ThreadId.make("thread:a");
    failures.note(thread, "link_issue", "IssueUnavailableError", 0);
    failures.note(thread, "link_issue", "IssueThreadRequiredError", 1_000);
    expect(failures.latest(thread, "link_issue", 2_000)).toBe("IssueThreadRequiredError");
    expect(failures.latest(thread, "read_issue", 2_000)).toBeUndefined();
    expect(failures.latest(ThreadId.make("thread:b"), "link_issue", 2_000)).toBeUndefined();
    expect(
      failures.latest(thread, "link_issue", 1_000 + ToolFailures.TOOL_FAILURE_REPORT_WINDOW_MS + 1),
    ).toBeUndefined();

    // Memory is bounded: the thread that failed longest ago goes first.
    for (let index = 0; index < 256; index++) {
      failures.note(ThreadId.make(`thread:${index}`), "link_issue", "IssueUnavailableError", 2_000);
    }
    expect(failures.latest(thread, "link_issue", 2_000)).toBeUndefined();
    expect(failures.latest(ThreadId.make("thread:0"), "link_issue", 2_000)).toBe(
      "IssueUnavailableError",
    );
  }).pipe(Effect.provide(ToolFailures.layer)),
);
