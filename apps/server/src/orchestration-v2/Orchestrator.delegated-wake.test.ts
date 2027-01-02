import { assert, it } from "@effect/vitest";
import { NodeId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";

import { delegatedCompletionWakeDetail } from "./Orchestrator.ts";

const task = (extra: Partial<OrchestrationV2Subagent>) =>
  ({
    id: NodeId.make("task-0001-abcd"),
    childThreadId: null,
    status: "completed",
    title: null,
    result: null,
    ...extra,
  }) as OrchestrationV2Subagent;

// regression: a child titled "Live test: /goal ..." armed a goal on its Antigravity parent through the wake text
it("keeps a slash command in a delegated task's title and result from running on the parent", () => {
  const detail = delegatedCompletionWakeDetail(
    ["task-0001-abcd"],
    [
      task({
        title: "Live test: /goal Stop-interrupt",
        result: "/goal status\nopened /Users/me/repo/goal.md",
      }),
    ],
  );
  assert.include(detail, "Live test: /\u2060goal Stop-interrupt");
  assert.include(detail, "\n/\u2060goal status");
  assert.include(detail, "/Users/me/repo/goal.md");
  assert.notMatch(detail, /(^|\s)\/goal(\s|$)/u);
});

it("quotes a command in the line that points at task_status when the result is too large to inline", () => {
  const detail = delegatedCompletionWakeDetail(
    ["task-0001-abcd"],
    [task({ title: "Run /teamwork", result: "x".repeat(20_000) })],
  );
  assert.include(detail, "Run /\u2060teamwork");
  assert.include(detail, "Use task_status with taskId task-0001-abcd");
});

it("counts the bytes quoting adds against the inline budget", () => {
  const detail = delegatedCompletionWakeDetail(
    ["task-0001-abcd"],
    [task({ result: "/goal status\n".repeat(1200) })],
  );
  assert.isAtMost(Buffer.byteLength(detail), 16_000);
  assert.include(detail, "Use task_status with taskId task-0001-abcd");
});

it("quotes a command that opens a delegated task's title", () => {
  const detail = delegatedCompletionWakeDetail(
    ["task-0001-abcd"],
    [task({ title: "/goal clear the stuck thread", result: "done" })],
  );

  assert.include(detail, '"/\u2060goal clear the stuck thread"');
});
