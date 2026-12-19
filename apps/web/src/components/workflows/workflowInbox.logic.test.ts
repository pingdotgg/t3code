import { groupWorkflowRuns } from "@t3tools/client-runtime/workflows";
import { EnvironmentId, type WorkflowRunsSnapshot } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  workflowInboxAllRuns,
  workflowInboxNext,
  workflowInboxSources,
  workflowInboxRows,
  workflowInboxRunList,
  workflowInboxRunRows,
  workflowInboxTags,
  WORKFLOW_INBOX_PAUSED_KIND,
  WORKFLOW_RUNS_FILTER,
  type WorkflowRunsFilter,
} from "./workflowInbox.logic";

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
const laptop = EnvironmentId.make("laptop");
const rows = workflowInboxRows(laptop, snapshot);
const keys = (list: ReadonlyArray<{ readonly key: string }>) => list.map((row) => row.key);

describe("workflow inbox queue", () => {
  it("reads a subject's kind before its address, and only the address's path, even where URL.parse is missing", () => {
    const issueUrl = "https://github.com/acme/app/issues/7?next=/pull/8";
    const pageUrl = "https://example.com/report?next=/pull/8#/issues/9";
    const parse = URL.parse;
    Reflect.deleteProperty(URL, "parse");
    try {
      const typed = workflowInboxRows(laptop, {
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
      expect(typed.map((row) => row.item)).toEqual(["issue", "other", "pr", "other"]);
    } finally {
      URL.parse = parse;
    }
  });

  it("reads issues and pull requests from the run's subject", () => {
    expect(rows.map((row) => row.item)).toEqual(["issue", "pr", "issue"]);
  });

  const filtered = (
    source: WorkflowRunsSnapshot,
    filter: Partial<WorkflowRunsFilter> = {},
    ids = [laptop],
  ) =>
    workflowInboxRunList(
      workflowInboxAllRuns(
        workflowInboxSources(ids.map((environmentId) => ({ environmentId, snapshot: source }))),
      ),
      { ...WORKFLOW_RUNS_FILTER, ...filter },
    );

  it("filters parallel decisions independently and orders the oldest approvals first", () => {
    const parallel = {
      ...snapshot,
      questions: [
        { ...question("a", "2026-12-01T10:01:00.000Z", "merge"), name: "publish" },
        ...snapshot.questions,
      ],
    };
    expect(filtered(parallel).map((row) => row.ask?.question.name)).toEqual([
      "ask",
      "publish",
      "ask",
      "ask",
    ]);
    expect(filtered(parallel, { text: "crash", kind: "bug" }).map((row) => row.runId)).toEqual([
      "a",
    ]);
    expect(filtered(parallel, { kind: "merge" }).map((row) => row.runId)).toEqual(["a", "b"]);
  });

  it("lists a manually paused run beside the questions, but not one that retries by itself", () => {
    const paused = {
      ...snapshot,
      runs: [
        ...snapshot.runs,
        {
          ...run("held", "Nightly sweep", "https://example.com/o/r/issues/9"),
          status: "paused" as const,
          updatedAt: "2026-12-01T10:30:00.000Z",
        },
        {
          ...run("retrying", "Retry later", "https://example.com/o/r/issues/8"),
          status: "paused" as const,
          resumesAt: "2026-12-01T13:00:00.000Z",
        },
      ],
    };
    expect(filtered(paused, { status: "waiting" }).map((row) => row.runId)).toEqual([
      "a",
      "b",
      "c",
      "held",
    ]);
    const onlyPaused = filtered(paused, { kind: WORKFLOW_INBOX_PAUSED_KIND });
    expect(onlyPaused.map((row) => row.runId)).toEqual(["held"]);
  });

  it("narrows by workflow and environment", () => {
    const server = EnvironmentId.make("server");
    const review = filtered(snapshot, { workflow: "pr-review" }, [laptop, server]);
    expect(review.map((row) => `${row.environmentId}:${row.runId}`)).toEqual([
      "laptop:b",
      "server:b",
    ]);
    const onServer = filtered(snapshot, { environmentId: server }, [laptop, server]);
    expect(onServer.every((row) => row.environmentId === server)).toBe(true);
    expect(onServer).toHaveLength(3);
  });

  it("advances to the next open row, then back, then to nothing at the end", () => {
    const [a, b, c] = keys(rows) as [string, string, string];
    expect(workflowInboxNext(rows, a, (key) => key !== a)).toBe(b);
    // The last row resolved: the nearest open one before it.
    expect(workflowInboxNext(rows, c, (key) => key === a)).toBe(a);
    expect(workflowInboxNext(rows, c, () => false)).toBeNull();
  });
});

describe("workflow inbox across environments", () => {
  const server = EnvironmentId.make("server");
  const at = (minute: number) => `2026-12-01T10:${String(minute).padStart(2, "0")}:00.000Z`;
  const changed = (runId: string, minute: number, rest: Record<string, unknown> = {}) => ({
    ...run(runId, runId, "https://example.com/o/r/issues/9"),
    updatedAt: at(minute),
    ...rest,
  });
  const groups = (runs: ReadonlyArray<ReturnType<typeof changed>>, asking: string[] = []) =>
    groupWorkflowRuns(
      [],
      runs,
      asking.map((runId) => question(runId, at(0), "bug")),
    );

  const sources = () => [
    {
      environmentId: laptop,
      groups: groups([
        changed("done", 50, { status: "completed", startedAt: at(2), endedAt: at(50) }),
        changed("busy", 10, { status: "running", startedAt: at(9), tags: ["nightly"] }),
        changed("skip", 55, { status: "skipped", startedAt: at(54), endedAt: at(55) }),
      ]),
    },
    {
      environmentId: server,
      groups: groups(
        [
          changed("asks", 5, { startedAt: at(1) }),
          changed("held", 1, { status: "paused", startedAt: at(0) }),
          changed("retrying", 40, { status: "paused", resumesAt: at(59), startedAt: at(30) }),
        ],
        ["asks"],
      ),
    },
  ];
  const listed = (filter: Partial<WorkflowRunsFilter> = {}) =>
    workflowInboxRunList(workflowInboxAllRuns(sources()), {
      ...WORKFLOW_RUNS_FILTER,
      ...filter,
    }).map((row) => `${row.tier}:${row.runId}`);

  it("groups every environment's runs by priority: approvals, working, settled", () => {
    // Each tier shows its latest activity first. A run retrying by itself runs quietly, and a
    // skipped one stays out until asked for.
    expect(listed()).toEqual([
      "approval:asks",
      "running:retrying",
      "running:busy",
      "running:held",
      "finished:done",
    ]);
  });

  it("orders each tier by when runs started, newest or oldest first", () => {
    expect(listed({ sort: "newest" })).toEqual([
      "approval:asks",
      "running:retrying",
      "running:busy",
      "running:held",
      "finished:done",
    ]);
    expect(listed({ sort: "oldest" })).toEqual([
      "approval:asks",
      "running:held",
      "running:busy",
      "running:retrying",
      "finished:done",
    ]);
  });

  it("filters by status, including paused and skipped runs", () => {
    expect(listed({ status: "approval" })).toEqual(["approval:asks"]);
    expect(listed({ status: "running" })).toEqual([
      "running:retrying",
      "running:busy",
      "running:held",
    ]);
    expect(listed({ status: "paused" })).toEqual(["running:retrying", "running:held"]);
    expect(listed({ status: "finished" })).toEqual(["finished:done"]);
    expect(listed({ status: "skipped" })).toEqual(["finished:skip"]);
  });

  it("filters by tag, environment and words", () => {
    expect(workflowInboxTags(workflowInboxAllRuns(sources()))).toEqual(["nightly"]);
    expect(listed({ tag: "nightly" })).toEqual(["running:busy"]);
    expect(listed({ environmentId: laptop })).toEqual(["running:busy", "finished:done"]);
    expect(listed({ text: "retry" })).toEqual(["running:retrying"]);
    expect(listed({ workflow: "pr-review" })).toEqual([]);
  });

  it("keys the same run id on two environments apart", () => {
    const node = groups([changed("same", 1)]).workflows[0]!.active[0]!;
    const keyed = workflowInboxRunRows([
      { environmentId: laptop, node },
      { environmentId: server, node },
    ]);
    expect(new Set(keyed.map((row) => row.key)).size).toBe(2);
    const asked = { ...snapshot, questions: [question("a", at(0), "bug")] };
    expect(workflowInboxRows(laptop, asked)[0]!.key).not.toBe(
      workflowInboxRows(server, asked)[0]!.key,
    );
  });
});
