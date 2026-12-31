import { expect, it } from "@effect/vitest";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";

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
  // An error whose tag covers several causes declares the finer code itself.
  expect(
    ToolFailures.declaredFailureCode({
      _tag: "PullRequestForgeError",
      [ToolFailures.FailureCode]: "PullRequestForgeRateLimited",
    }),
  ).toBe("PullRequestForgeRateLimited");
  expect(
    ToolFailures.declaredFailureCode(new Error("/home/ana/app is not a repository")),
  ).toBeUndefined();
});
