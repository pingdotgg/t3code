import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import {
  applyWorkflowRunsUpdate,
  type WorkflowQuestion,
  type WorkflowRun,
  type WorkflowStep,
} from "@t3tools/contracts/workflow";
import { describe, expect, it } from "vite-plus/test";

import {
  allWorkflowRunNodes,
  buildWorkflowFeed,
  buildWorkflowTimeline,
  defaultWorkflowListTab,
  groupWorkflowRuns,
  readWorkflowQuestion,
  workflowAgentSummary,
  workflowChip,
  workflowFlowFocus,
  workflowPausedBeat,
  workflowRunInvolves,
  workflowRunLists,
  workflowRunNow,
  workflowRunRefreshKey,
  workflowRunChildren,
  workflowRunState,
  workflowOneLine,
  workflowSaidStart,
  workflowRunsAboutIssue,
  workflowRunsAboutPullRequest,
} from "./workflows.ts";

const two = (value: number) => String(value).padStart(2, "0");
const at = (minute: number, second = 0) => `2026-11-01T00:${two(minute)}:${two(second)}.000Z`;

const run = (runId: string, fields: Partial<WorkflowRun> = {}): WorkflowRun => ({
  runId,
  workflow: "release",
  version: 1,
  title: runId,
  status: "running",
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: at(0),
  updatedAt: at(0),
  endedAt: null,
  ...fields,
});
const step = (
  name: string,
  kind: WorkflowStep["kind"],
  from: string,
  to: string | null,
  fields: Partial<WorkflowStep> = {},
): WorkflowStep => ({
  name,
  kind,
  status: to === null ? "running" : "completed",
  attempts: 1,
  detail: null,
  threadId: null,
  environmentId: null,
  result: null,
  said: null,
  startedAt: from,
  endedAt: to,
  ...fields,
});
const question = (runId: string, request: unknown = { title: "Ship?" }): WorkflowQuestion => ({
  runId,
  name: "approve",
  request: request as never,
  askedAt: at(1),
  thread: null,
});

describe("groupWorkflowRuns", () => {
  const registered = [
    { name: "release", version: 1, triggers: ["webhook tags"] },
    { name: "check", version: 1, triggers: [] },
    { name: "report", version: 2, triggers: ["daily at 09:00"] },
  ];

  it("puts what waits on a person first, then each workflow with its own runs", () => {
    const groups = groupWorkflowRuns(
      registered,
      [
        run("done", { status: "completed", endedAt: at(9) }),
        run("busy"),
        run("parent", { status: "waiting", detail: "check" }),
        // The child is what is paused, so its parent is the entry that needs someone.
        run("child", {
          workflow: "check",
          status: "paused",
          parentRunId: "parent",
          parentStep: "check",
        }),
        run("asks", { workflow: "old", status: "waiting", detail: "approve" }),
        run("orphan", { workflow: "old", status: "completed", endedAt: at(8), parentRunId: "x" }),
      ],
      [question("asks")],
    );
    expect(groups.needsYou.map((node) => node.run.runId)).toEqual(["parent", "asks"]);
    expect(groups.needsYou[0]?.children.map((node) => node.run.runId)).toEqual(["child"]);
    expect(
      groups.workflows.map((section) => [
        section.name,
        section.neverRan,
        [...section.active, ...section.finished].map((node) => node.run.runId),
      ]),
    ).toEqual([
      // What is under way comes first, then what has run, then what only exists.
      ["release", false, ["busy", "done"]],
      ["old", false, ["orphan"]],
      ["check", false, []],
      ["report", true, []],
    ]);
    expect(allWorkflowRunNodes(groups).map((node) => node.run.runId)).toEqual([
      "parent",
      "child",
      "asks",
      "busy",
      "done",
      "orphan",
    ]);
  });
});

describe("the list of runs", () => {
  const only = (fields: Partial<WorkflowRun>, questions: ReadonlyArray<WorkflowQuestion> = []) =>
    allWorkflowRunNodes(groupWorkflowRuns([], [run("a", fields)], questions))[0]!;

  it("gives a run the word the thread list would, and says what it is at", () => {
    const told = (fields: Partial<WorkflowRun>, questions?: ReadonlyArray<WorkflowQuestion>) => {
      const node = only(fields, questions);
      return `${workflowRunState(node).word}: ${workflowRunNow(node)}`;
    };
    expect(told({ status: "waiting", detail: "agent review" })).toBe("Working: review is working");
    expect(told({ status: "waiting", detail: "sleep night" })).toBe("Sleeping: Sleeping at night");
    expect(told({ status: "waiting", detail: "ci" })).toBe("Waiting: Waiting for ci");
    expect(told({ status: "waiting", detail: "approve" }, [question("a")])).toBe(
      "Needs you: Asks: Ship?",
    );
    expect(told({ status: "paused", detail: "build: exit 1\n  at build.ts" })).toBe(
      "Paused: build: exit 1",
    );
    expect(told({ status: "completed", endedAt: at(1), result: { merged: "ba6ac73" } })).toBe(
      "Done: merged: ba6ac73",
    );
    expect(told({ status: "cancelled", endedAt: at(1), detail: "superseded" })).toBe(
      "Cancelled: superseded",
    );
  });

  it("says a run needs you while a run it invoked asks, whatever else it is at", () => {
    const told = (fields: Partial<WorkflowRun>) => {
      const groups = groupWorkflowRuns(
        [],
        [
          run("parent", fields),
          run("child", { workflow: "check", status: "waiting", parentRunId: "parent" }),
        ],
        [question("child")],
      );
      const parent = groups.needsYou[0]!;
      return `${workflowRunState(parent).word}: ${workflowRunNow(parent)}`;
    };
    for (const detail of ["agent review", "sleep night", "queue builders"]) {
      expect(told({ status: "waiting", detail })).toBe("Needs you: child: Asks: Ship?");
    }
    expect(told({ status: "running" })).toBe("Needs you: child: Asks: Ship?");
  });

  it("sorts runs into what waits on a person, what is under way, and everything", () => {
    const groups = groupWorkflowRuns(
      [],
      [
        run("old", { status: "completed", endedAt: at(1), updatedAt: at(1) }),
        run("busy", { updatedAt: at(2) }),
        run("stuck", { status: "paused", updatedAt: at(3) }),
        run("new", { status: "completed", endedAt: at(4), updatedAt: at(4) }),
      ],
      [],
    );
    const lists = workflowRunLists(groups);
    const ids = (nodes: ReadonlyArray<{ readonly run: WorkflowRun }>) =>
      nodes.map((node) => node.run.runId);
    expect(ids(lists["needs-you"])).toEqual(["stuck"]);
    expect(ids(lists.running)).toEqual(["busy"]);
    expect(ids(lists.all)).toEqual(["stuck", "busy", "new", "old"]);
    expect(defaultWorkflowListTab(groups)).toBe("needs-you");
    expect(defaultWorkflowListTab(groupWorkflowRuns([], [run("busy")], []))).toBe("running");
    expect(
      defaultWorkflowListTab(
        groupWorkflowRuns([], [run("old", { status: "completed", endedAt: at(1) })], []),
      ),
    ).toBe("all");
    const invoked = workflowRunLists(
      groupWorkflowRuns(
        [],
        [run("parent"), run("child", { workflow: "check", parentRunId: "parent" }), run("other")],
        [],
      ),
    ).all;
    expect(ids(invoked.filter((node) => workflowRunInvolves(node, "check")))).toEqual(["parent"]);
  });
});

describe("applyWorkflowRunsUpdate", () => {
  it("keeps the list a fresh snapshot would show, newest run and oldest question first", () => {
    const first = applyWorkflowRunsUpdate(undefined, {
      workflows: [],
      runs: [run("c", { startedAt: at(3) }), run("b", { startedAt: at(2) }), run("a")],
      questions: [question("b"), question("c")],
    });
    const later = { ...question("d"), askedAt: at(2) };
    const next = applyWorkflowRunsUpdate(first, {
      _tag: "changed",
      runs: [run("b", { startedAt: at(2), status: "completed" }), run("d", { startedAt: at(4) })],
      removed: ["a"],
      questions: [later, question("c", { title: "Ship now?" })],
      closed: [{ runId: "b", name: "approve" }],
    });
    expect(next.runs.map((entry) => [entry.runId, entry.status])).toEqual([
      ["d", "running"],
      ["c", "running"],
      ["b", "completed"],
    ]);
    expect(next.questions).toEqual([question("c", { title: "Ship now?" }), later]);
  });
});

describe("workflowChip", () => {
  it("keeps combining marks and joined emoji whole", () => {
    expect(workflowChip("e\u0301clair build").letters).toBe("E\u0301B");
    expect(workflowChip("\u{1F469}\u200D\u{1F4BB}").letters).toBe("\u{1F469}\u200D\u{1F4BB}");
  });

  it("reads only the start of a name with a long run of combining marks", () => {
    expect([...workflowChip(`a${"\u0301".repeat(12_000)}!`).letters]).toHaveLength(32);
  });
});

describe("workflowRunRefreshKey", () => {
  it("reads an ended run again only when it changes, and one under way on any change", () => {
    const snapshot = (runs: ReadonlyArray<WorkflowRun>) => ({ workflows: [], runs, questions: [] });
    const ended = run("old", { endedAt: at(5), updatedAt: at(5) });
    const before = snapshot([ended, run("busy", { updatedAt: at(6) })]);
    const after = snapshot([ended, run("busy", { updatedAt: at(7) })]);
    expect(workflowRunRefreshKey(before, "old")).toBe(workflowRunRefreshKey(after, "old"));
    expect(workflowRunRefreshKey(before, "busy")).not.toBe(workflowRunRefreshKey(after, "busy"));
  });
});

describe("workflowAgentSummary", () => {
  it("tells an agent's words apart from the facts of its result", () => {
    expect(workflowAgentSummary({ result: "Fixed in one line.", said: null })).toEqual({
      said: "Fixed in one line.",
      facts: [],
    });
    expect(
      workflowAgentSummary({
        said: "Reproduced on main.",
        result: { kind: "bug", reproduced: true, surfaces: ["web", "desktop"], prUrl: null },
      }),
    ).toEqual({
      said: "Reproduced on main.",
      facts: [
        { label: "kind", value: "bug" },
        { label: "reproduced", value: "yes" },
        { label: "surfaces", value: "web, desktop" },
      ],
    });
  });
});

describe("workflowSaidStart", () => {
  it("cuts at a paragraph whatever the line endings", () => {
    const first = "Reproduced on main.";
    const rest = "The fix normalizes line endings before it splits the reply.";
    expect(workflowSaidStart(`${first}\n\n${rest}`, 30)).toBe(first);
    expect(workflowSaidStart(`${first}\r\n\r\n${rest}`, 30)).toBe(first);
    expect(workflowSaidStart(`${first}\r\r${rest}`, 30)).toBe(first);
  });

  it("keeps a skin tone just past the limit with its emoji", () => {
    const said = `${"字".repeat(8)}👍🏽${"字".repeat(40)}`;
    expect(workflowSaidStart(said, 10)).toBe(`${"字".repeat(8)}…`);
  });
});

describe("buildWorkflowTimeline", () => {
  it("keeps the beats of a run and folds the bookkeeping between them", () => {
    const parent = run("r", { startedAt: at(0), endedAt: at(10) });
    const child = run("c", { parentRunId: "r", parentStep: "check", title: "Check web" });
    const timeline = buildWorkflowTimeline({
      run: parent,
      children: [child],
      nowMs: Date.parse(at(10)),
      steps: [
        step("load", "step", at(0), at(0)),
        step("switch", "step", at(0), at(0)),
        step("triage", "agent", at(0), at(3), { threadId: "t1" }),
        // Two reviews at once.
        step("review-a", "agent", at(3), at(5)),
        step("review-b", "agent", at(3), at(6)),
        step("record", "step", at(6), at(6)),
        step("check/start", "step", at(6), at(6)),
        step("check", "wait", at(6), at(8)),
        step("build", "step", at(8), at(9)),
        step("publish", "step", at(9), at(9), { status: "failed", detail: "503" }),
      ],
    });
    expect(
      timeline.rows.map((row) =>
        row.kind === "quick"
          ? `quick:${row.steps.map((quick) => quick.name).join(",")}`
          : `${row.kind}:${row.name}${row.parallel ? ":parallel" : ""}`,
      ),
    ).toEqual([
      "quick:load,switch",
      "agent:triage",
      "agent:review-a:parallel",
      "agent:review-b:parallel",
      "quick:record",
      // The step that started the invoked run is told by the wait for it.
      "run:check",
      // A plain step that took a minute is a beat; so is one that failed in no time.
      "step:build",
      "step:publish",
    ]);
    const invoked = timeline.rows.find((row) => row.kind === "run");
    expect(invoked?.kind === "run" ? invoked.childRun?.title : null).toBe("Check web");
    // Read as a feed, the two reviews are one row, and the path has a stop per row that matters.
    const feed = buildWorkflowFeed(timeline);
    expect(
      feed.map((row) =>
        row.kind === "together"
          ? row.beats.map((beat) => beat.name).join("+")
          : row.kind === "quick"
            ? "quick"
            : row.name,
      ),
    ).toEqual(["quick", "triage", "review-a+review-b", "quick", "check", "build", "publish"]);
    // The flow opens where the run needs someone, then where it failed, then on how it ended.
    const focus = (status: WorkflowRun["status"], questions: ReadonlyArray<string> = []) =>
      workflowFlowFocus({ rows: feed, status, ended: status === "completed", questions });
    expect(focus("waiting", ["approve"])).toBe("question:approve");
    expect(focus("paused")).toBe("step:publish");
    expect(focus("completed")).toBe("end");
    expect(focus("running")).toBe("step:publish");
    expect(workflowPausedBeat(feed, "paused")?.name).toBe("publish");
    // A failure the workflow caught, with the run going on after it, is not where it paused.
    const caught = buildWorkflowFeed(
      buildWorkflowTimeline({
        run: run("r", { startedAt: at(0) }),
        children: [],
        nowMs: Date.parse(at(10)),
        steps: [
          step("lint", "agent", at(0), at(2), { status: "failed", detail: "timed out" }),
          step("build", "agent", at(2), at(4)),
        ],
      }),
    );
    expect(workflowPausedBeat(caught, "paused")).toBeNull();
    expect(workflowFlowFocus({ rows: caught, status: "paused", ended: false, questions: [] })).toBe(
      "pause",
    );
  });

  it("keeps a paused failure attached when earlier or sibling steps share its millisecond", () => {
    const sameMsAfterQuick = buildWorkflowFeed(
      buildWorkflowTimeline({
        run: run("r", { startedAt: at(0) }),
        children: [],
        nowMs: Date.parse(at(1)),
        steps: [
          step("prep", "step", at(0), at(0)),
          step("publish", "step", at(0), at(0), { status: "failed", detail: "bad input" }),
        ],
      }),
    );
    expect(workflowPausedBeat(sameMsAfterQuick, "paused")?.name).toBe("publish");
    expect(
      workflowFlowFocus({ rows: sameMsAfterQuick, status: "paused", ended: false, questions: [] }),
    ).toBe("step:publish");

    const sameMsCaught = buildWorkflowFeed(
      buildWorkflowTimeline({
        run: run("r", { startedAt: at(0) }),
        children: [],
        nowMs: Date.parse(at(1)),
        steps: [
          step("lint", "step", at(0), at(0), { status: "failed", detail: "bad" }),
          step("cleanup", "step", at(0), at(0)),
        ],
      }),
    );
    expect(workflowPausedBeat(sameMsCaught, "paused")).toBeNull();

    const sameMsTogetherBefore = buildWorkflowFeed(
      buildWorkflowTimeline({
        run: run("r", { startedAt: at(0) }),
        children: [],
        nowMs: Date.parse(at(1)),
        steps: [
          step("outer", "agent", at(0, 0), at(0, 5)),
          step("fast-ok", "agent", at(0, 1), at(0, 1)),
          step("fast-fail", "step", at(0, 1), at(0, 1), { status: "failed", detail: "boom" }),
        ],
      }),
    );
    expect(sameMsTogetherBefore.map((row) => row.kind)).toEqual(["together"]);
    expect(workflowPausedBeat(sameMsTogetherBefore, "paused")?.name).toBe("fast-fail");

    const sameMsTogetherSibling = buildWorkflowFeed(
      buildWorkflowTimeline({
        run: run("r", { startedAt: at(0) }),
        children: [],
        nowMs: Date.parse(at(1)),
        steps: [
          step("outer", "agent", at(0, 0), at(0, 5)),
          step("fast-fail", "step", at(0, 1), at(0, 1), { status: "failed", detail: "boom" }),
          step("sibling", "agent", at(0, 1), at(0, 3)),
        ],
      }),
    );
    expect(sameMsTogetherSibling.map((row) => row.kind)).toEqual(["together"]);
    expect(workflowPausedBeat(sameMsTogetherSibling, "paused")?.name).toBe("fast-fail");

    const togetherCaughtLater = buildWorkflowFeed(
      buildWorkflowTimeline({
        run: run("r", { startedAt: at(0) }),
        children: [],
        nowMs: Date.parse(at(1)),
        steps: [
          step("outer", "agent", at(0, 0), at(0, 5)),
          step("fast-fail", "step", at(0, 1), at(0, 1), { status: "failed", detail: "boom" }),
          step("recover", "agent", at(0, 2), at(0, 3)),
        ],
      }),
    );
    expect(togetherCaughtLater.map((row) => row.kind)).toEqual(["together"]);
    expect(workflowPausedBeat(togetherCaughtLater, "paused")).toBeNull();

    const togetherCaughtAtEnd = buildWorkflowFeed(
      buildWorkflowTimeline({
        run: run("r", { startedAt: at(0) }),
        children: [],
        nowMs: Date.parse(at(1)),
        steps: [
          step("outer", "agent", at(0, 0), at(0, 5)),
          step("slow-fail", "agent", at(0, 1), at(0, 2), { status: "failed", detail: "boom" }),
          step("recover", "agent", at(0, 2), at(0, 3)),
        ],
      }),
    );
    expect(togetherCaughtAtEnd.map((row) => row.kind)).toEqual(["together"]);
    expect(workflowPausedBeat(togetherCaughtAtEnd, "paused")).toBeNull();
  });
});

describe("workflowRunChildren", () => {
  it("keeps invoked runs the list has dropped, and prefers the list's live copy", () => {
    const parent = run("r", { status: "completed", endedAt: at(5) });
    const old = run("old", { parentRunId: "r", parentStep: "a", status: "completed" });
    const stale = run("now", { parentRunId: "r", parentStep: "b", status: "running" });
    const live = { ...stale, status: "completed" as const };
    const [node] = allWorkflowRunNodes(groupWorkflowRuns([], [parent, live], []));
    expect(
      workflowRunChildren(node!, { children: [old, stale] }).map(
        (child) => `${child.runId}:${child.status}`,
      ),
    ).toEqual(["old:completed", "now:completed"]);
  });
});

describe("readWorkflowQuestion", () => {
  it("reads the title, the choices and the body, and drops parts of another shape", () => {
    expect(
      readWorkflowQuestion(
        question("r", { title: "Ship it?", choices: ["yes", 2], data: { body: "Diff is small." } }),
      ),
    ).toEqual({
      title: "Ship it?",
      choices: [{ value: "yes", description: null, requireReason: false }],
      body: "Diff is small.",
      links: [],
    });
    expect(readWorkflowQuestion(question("r", null))).toEqual({
      title: "approve",
      choices: [],
      body: null,
      links: [],
    });
  });

  it("reads what each choice does, which need a reason, and the links that open on the web even where URL.parse is missing", () => {
    const parse = URL.parse;
    Reflect.deleteProperty(URL, "parse");
    try {
      expect(
        readWorkflowQuestion(
          question("r", {
            title: "Build this?",
            choices: ["Yes", "No"],
            choiceDetails: [{ value: "No", description: "It is closed", requireReason: true }],
            links: [
              { label: "The request", url: "https://example.com/1" },
              { label: "Script", url: "javascript:alert(1)" },
              { label: "Broken", url: "not a url" },
              { label: " ", url: "https://example.com/2" },
            ],
          }),
        ),
      ).toEqual({
        title: "Build this?",
        choices: [
          { value: "Yes", description: null, requireReason: false },
          { value: "No", description: "It is closed", requireReason: true },
        ],
        body: null,
        links: [{ label: "The request", url: "https://example.com/1" }],
      });
    } finally {
      URL.parse = parse;
    }
  });
});

describe("workflowOneLine", () => {
  it("reads a reply's first sentence as plain words", () => {
    expect(workflowOneLine("## Done\n\nI added `clamp` next to **sum**. Tests pass.")).toBe(
      "I added clamp next to sum.",
    );
    expect(workflowOneLine("- See [the issue](https://x.test/2) first")).toBe(
      "See the issue first",
    );
    expect(workflowOneLine("See [the issue](https://example.com/file(test)). Fixed.")).toBe(
      "See the issue.",
    );
    expect(
      workflowOneLine(
        'Check [docs](<https://example.com/a(b)>) and [fn](https://example.com/foo(bar(1)) "title"). Next.',
      ),
    ).toBe("Check docs and fn.");
    expect(workflowOneLine("_italic_ __bold__ *italic* **bold** (_nested_) **yes**_now_.")).toBe(
      "italic bold italic bold (nested) yesnow.",
    );
    expect(workflowOneLine("Fixed **`foo_bar`** and _see `x`_ now.")).toBe(
      "Fixed foo_bar and see x now.",
    );
    expect(workflowOneLine("#4512 is merged.\nTests pass.")).toBe("#4512 is merged.");
    expect(workflowOneLine("Ran `vp test run a.ts b.ts` and `echo hi! done` once. More.")).toBe(
      "Ran vp test run a.ts b.ts and echo hi! done once.",
    );
    expect(workflowOneLine("> ## Summary\n\nAll good.")).toBe("All good.");
    expect(workflowOneLine("## Report\n\n---\n\nThe build failed. Check the log.")).toBe(
      "The build failed.",
    );
    expect(workflowOneLine("####### Seven hashes.\nok.")).toBe("####### Seven hashes.");
    expect(workflowOneLine("我修复了这个错误。测试全部通过。")).toBe("我修复了这个错误。");
    expect(workflowOneLine("「修正しました。」テストも通ります。")).toBe("「修正しました。」");
    expect(workflowOneLine('I set the flag to "on." Tests pass.')).toBe('I set the flag to "on."');
    expect(workflowOneLine("He asked “Why?” She smiled.")).toBe("He asked “Why?”");
    expect(workflowOneLine("Renamed it to ‘draft.’ Tests pass.")).toBe("Renamed it to ‘draft.’");
    expect(workflowOneLine('Split on "." and "?" only. Tests pass.')).toBe(
      'Split on "." and "?" only.',
    );
  });
});

describe("workflowRunsAboutPullRequest", () => {
  const ref = { projectId: ProjectId.make("p1"), repository: "acme/app", number: 7 };
  it("names the host the pull request's address has when its reference names none", () => {
    expect(
      workflowRunsAboutPullRequest({ ...ref, host: "" }, "https://git.acme.dev/acme/app/pull/7"),
    ).toEqual({
      subject: "https://git.acme.dev/acme/app/pull/7",
      pullRequest: { ...ref, host: "git.acme.dev" },
    });
    expect(
      workflowRunsAboutPullRequest({ ...ref, host: "github.com" }, "not a url").pullRequest,
    ).toEqual({ ...ref, host: "github.com" });
    expect(workflowRunsAboutPullRequest(ref, "not a url").pullRequest).toEqual(ref);
  });
});

describe("workflowRunsAboutIssue", () => {
  it("names the host the issue was read from when its reference names none", () => {
    const ref = {
      projectId: ProjectId.make("p1"),
      tracker: IssueTrackerKind.make("github"),
      scope: "acme/app",
      key: "7",
    };
    const detail = { url: "https://github.com/acme/app/issues/7", host: "github.com" };
    expect(workflowRunsAboutIssue({ ...ref, host: "" }, detail)).toEqual({
      subject: detail.url,
      issue: { ...ref, host: "github.com" },
    });
    expect(workflowRunsAboutIssue({ ...ref, host: "ghe.acme.dev" }, detail).issue).toEqual({
      ...ref,
      host: "ghe.acme.dev",
    });
  });
});
