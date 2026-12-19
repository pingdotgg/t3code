import type { WorkflowRunsSnapshot } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import {
  workflowInboxNext,
  workflowInboxQueue,
  workflowInboxRows,
  workflowInboxStep,
} from "./workflowInbox.logic.ts";

const run = (runId: string, title: string, url: string) => ({
  runId,
  workflow: url.includes("/pull/") ? "pr-review" : "issue-triage",
  version: 1,
  title,
  status: "waiting" as const,
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  subject: { kind: "url", key: url, address: url, title: "", url },
  startedAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  endedAt: null,
});
const question = (runId: string, askedAt: string, kind: string) => ({
  runId,
  name: "ask",
  request: { title: `${runId}?`, choices: ["Yes", "No"] },
  kind,
  askedAt,
  thread: null,
});
const snapshot: WorkflowRunsSnapshot = {
  workflows: [],
  runs: [
    run("a", "#1 Crash on start", "https://example.com/o/r/issues/1"),
    run("b", "PR #2 Fix crash", "https://example.com/o/r/pull/2"),
    run("c", "#3 Slow diff", "https://example.com/o/r/issues/3"),
  ],
  questions: [
    question("a", "2026-12-01T10:00:00.000Z", "bug"),
    question("b", "2026-12-01T11:00:00.000Z", "merge"),
    question("c", "2026-12-01T12:00:00.000Z", "bug"),
  ],
};
const rows = workflowInboxRows(snapshot);
const keys = (list: ReadonlyArray<{ readonly key: string }>) => list.map((row) => row.key);

describe("workflow inbox queue", () => {
  it("reads issues and pull requests from the run's subject", () => {
    assert.deepStrictEqual(
      rows.map((row) => row.item),
      ["issue", "pr", "issue"],
    );
  });

  it("reads a subject's kind before its address, and only the address's path, even where URL.parse is missing", () => {
    const issueUrl = "https://github.com/acme/app/issues/7?next=/pull/8";
    const pageUrl = "https://example.com/report?next=/pull/8#/issues/9";
    const parse = URL.parse;
    Reflect.deleteProperty(URL, "parse");
    try {
      const typed = workflowInboxRows({
        workflows: [],
        runs: [
          {
            ...run("a", "Issue", issueUrl),
            subject: { ...run("a", "", issueUrl).subject, kind: "issue" },
          },
          run("b", "Page", pageUrl),
          run("c", "PR", "https://github.com/acme/app/pull/8"),
          run("d", "Broken", "not a url /pull/8"),
        ],
        questions: ["a", "b", "c", "d"].map((id) =>
          question(id, "2026-12-01T10:00:00.000Z", "bug"),
        ),
      });
      assert.deepStrictEqual(
        typed.map((row) => row.item),
        ["issue", "other", "pr", "other"],
      );
    } finally {
      URL.parse = parse;
    }
  });

  it("keeps an answered row in its place so the rows around it do not move", () => {
    const answered = rows.slice(1, 2);
    const open = rows.filter((row) => !answered.includes(row));
    const queue = workflowInboxQueue(open, answered, { text: "", kind: null, sort: "oldest" });
    assert.deepStrictEqual(keys(queue), keys(rows));
  });

  it("filters by kind and words, and sorts newest first", () => {
    const queue = workflowInboxQueue(rows, [], { text: "crash", kind: "bug", sort: "newest" });
    assert.deepStrictEqual(
      queue.map((row) => row.runId),
      ["a"],
    );
    const newest = workflowInboxQueue(rows, [], { text: "", kind: null, sort: "newest" });
    assert.deepStrictEqual(
      newest.map((row) => row.runId),
      ["c", "b", "a"],
    );
  });

  it("advances to the next open row, then back, then to nothing at the end", () => {
    const [a = "", b = "", c = ""] = keys(rows);
    assert.strictEqual(
      workflowInboxNext(rows, a, (key) => key !== a),
      b,
    );
    // The last row resolved: the nearest open one before it.
    assert.strictEqual(
      workflowInboxNext(rows, c, (key) => key === a),
      a,
    );
    assert.isNull(workflowInboxNext(rows, c, () => false));
  });

  it("steps over answered rows and stays put at the ends", () => {
    const [a = "", b = "", c = ""] = keys(rows);
    const open = (key: string) => key !== b;
    assert.strictEqual(workflowInboxStep(rows, a, 1, open), c);
    assert.strictEqual(workflowInboxStep(rows, c, 1, open), c);
    assert.strictEqual(workflowInboxStep(rows, null, -1, open), c);
  });
});
