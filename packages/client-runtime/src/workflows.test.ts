import {
  applyWorkflowRunsUpdate,
  IssueTrackerKind,
  ProjectId,
  type WorkflowQuestion,
  type WorkflowRun,
  type WorkflowStep,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  allWorkflowRunNodes,
  buildWorkflowFeed,
  buildWorkflowRunTree,
  buildWorkflowTimeline,
  defaultWorkflowListTab,
  defaultWorkflowRunId,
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
  workflowResultLines,
  workflowResultValue,
  workflowRunState,
  workflowOneLine,
  workflowTreeAncestorsOf,
  workflowTreeLivePath,
  workflowTreeSummaryLine,
  workflowSaidStart,
  workflowTriggerLine,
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
        workflowTriggerLine(section),
        [...section.active, ...section.finished].map((node) => node.run.runId),
      ]),
    ).toEqual([
      // What is under way comes first, then what has run, then what only exists.
      ["release", "Starts on webhook tags", ["busy", "done"]],
      ["old", "No longer registered on this server", ["orphan"]],
      ["check", "Runs as part of other workflows", []],
      ["report", "Starts on daily at 09:00", []],
    ]);
    expect(allWorkflowRunNodes(groups).map((node) => node.run.runId)).toEqual([
      "parent",
      "child",
      "asks",
      "busy",
      "done",
      "orphan",
    ]);
    // Opening the page lands on the first thing to act on, not on its untroubled parent.
    expect(defaultWorkflowRunId(groups)).toBe("child");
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

  it("says of a run that waits on one it invoked what that one waits on", () => {
    const groups = groupWorkflowRuns(
      [],
      [
        run("child", { parentRunId: "parent", status: "waiting", title: "Check web" }),
        run("parent", { status: "waiting", detail: "check" }),
      ],
      [question("child")],
    );
    const parent = allWorkflowRunNodes(groups)[0]!;
    expect(workflowRunState(parent).word).toBe("Needs you");
    expect(workflowRunNow(parent)).toBe("Check web: Asks: Ship?");
  });

  it("keeps a run that will try again by itself out of what waits on a person", () => {
    const groups = groupWorkflowRuns(
      [],
      [
        run("held", { status: "paused", detail: "fix failed", updatedAt: at(3) }),
        run("retrying", { status: "paused", resumesAt: at(13), updatedAt: at(3) }),
      ],
      [],
    );
    const lists = workflowRunLists(groups);
    const ids = (nodes: ReadonlyArray<{ readonly run: WorkflowRun }>) =>
      nodes.map((node) => node.run.runId);
    expect(ids(lists["needs-you"])).toEqual(["held"]);
    expect(ids(lists.running)).toEqual(["retrying"]);
    expect(defaultWorkflowRunId(groups)).toBe("held");
    const [held, retrying] = allWorkflowRunNodes(groups);
    expect(workflowRunState(held!)).toEqual({ word: "Paused", tone: "failed" });
    expect(workflowRunState(retrying!)).toEqual({ word: "Retrying", tone: "quiet" });
    const nowMs = Date.parse(at(10));
    expect(workflowRunNow(retrying!, undefined, nowMs)).toBe("Retrying in 3m");
    expect(workflowRunNow(retrying!, undefined, Date.parse(at(14)))).toBe("Retrying now");
    // With no clock to count down on, it still says it will try again, not that it failed.
    expect(workflowRunNow(retrying!)).toBe("Retrying");
    // Nothing waits on a person, so the page opens on what is under way.
    expect(defaultWorkflowListTab(groupWorkflowRuns([], [retrying!.run], []))).toBe("running");
  });

  it("says a run waits on one it invoked that will try again, without asking anyone", () => {
    const groups = groupWorkflowRuns(
      [],
      [
        run("child", {
          parentRunId: "parent",
          parentStep: "fix",
          status: "paused",
          resumesAt: at(13),
          title: "Fix CI",
        }),
        run("parent", { status: "waiting", detail: "fix" }),
      ],
      [],
    );
    expect(groups.needsYou).toEqual([]);
    const parent = allWorkflowRunNodes(groups)[0]!;
    expect(parent.run.runId).toBe("parent");
    expect(workflowRunState(parent)).toEqual({ word: "Retrying", tone: "quiet" });
    expect(workflowRunNow(parent, undefined, Date.parse(at(10)))).toBe("Fix CI: Retrying in 3m");
    expect(workflowRunNow(parent)).toBe("Fix CI: Retrying");
  });

  it("tells a child's retry over what another parallel branch of its parent last did", () => {
    for (const detail of ["agent review", "sleep cool-off", "queue builders"]) {
      const groups = groupWorkflowRuns(
        [],
        [
          run("child", {
            parentRunId: "parent",
            parentStep: "fix",
            status: "paused",
            resumesAt: at(13),
            title: "Fix CI",
          }),
          run("parent", { status: "waiting", detail }),
        ],
        [],
      );
      const parent = allWorkflowRunNodes(groups)[0]!;
      expect(workflowRunState(parent)).toEqual({ word: "Retrying", tone: "quiet" });
      expect(workflowRunNow(parent, undefined, Date.parse(at(10)))).toBe("Fix CI: Retrying in 3m");
    }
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
      html: null,
      links: [],
    });
    expect(readWorkflowQuestion(question("r", null))).toEqual({
      title: "approve",
      choices: [],
      body: null,
      html: null,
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
        html: null,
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

describe("workflowResultValue", () => {
  it("classifies arbitrary workflow payloads into typed values without workflow-specific keys", () => {
    expect(workflowResultValue({ outcome: "done" })).toBeNull();
    expect(
      workflowResultValue(
        JSON.stringify({ outcome: "ok", value: { studio: 3, forgeCaptures: 2 } }),
      ),
    ).toEqual({
      kind: "group",
      fields: [
        { key: "studio", label: "studio", value: { kind: "number", value: 3 } },
        { key: "forgeCaptures", label: "forge captures", value: { kind: "number", value: 2 } },
      ],
    });

    const payload = workflowResultValue({
      feature: "workflows-ux",
      ok: true,
      thread:
        "t3-thread://v2/672f0567-e6bc-41c0-ba40-74d431e5d244/c6e48bef-5549-4558-aad2-c25b42ce03b0",
      spec: "https://00piqmln28w8.postplan.dev",
      evidence: [],
      runId: "06c16febf55c62d705ffa048cc35cf90",
      updatedAt: "2026-12-05T13:57:17.419Z",
      history: [
        { stage: "shape", at: "2026-12-04T12:19:37.069Z" },
        { stage: "build", at: "2026-12-04T13:23:14.107Z" },
      ],
      notes: "Line one\nLine two",
      html: "<!doctype html><html><body>Hi</body></html>",
    });

    expect(payload).toEqual({
      kind: "group",
      fields: [
        { key: "feature", label: "feature", value: { kind: "text", text: "workflows-ux" } },
        { key: "ok", label: "ok", value: { kind: "boolean", value: true } },
        {
          key: "thread",
          label: "thread",
          value: {
            kind: "thread",
            environmentId: "672f0567-e6bc-41c0-ba40-74d431e5d244",
            threadId: "c6e48bef-5549-4558-aad2-c25b42ce03b0",
          },
        },
        {
          key: "spec",
          label: "spec",
          value: {
            kind: "link",
            url: "https://00piqmln28w8.postplan.dev",
            host: "00piqmln28w8.postplan.dev",
            path: "",
          },
        },
        { key: "evidence", label: "evidence", value: { kind: "empty" } },
        {
          key: "runId",
          label: "run id",
          value: { kind: "id", text: "06c16febf55c62d705ffa048cc35cf90" },
        },
        {
          key: "updatedAt",
          label: "updated at",
          value: { kind: "time", iso: "2026-12-05T13:57:17.419Z", dateOnly: false },
        },
        {
          key: "history",
          label: "history",
          value: {
            kind: "table",
            columns: ["stage", "at"],
            timeColumn: 1,
            more: 0,
            rows: [
              [
                { kind: "text", text: "shape" },
                { kind: "time", iso: "2026-12-04T12:19:37.069Z", dateOnly: false },
              ],
              [
                { kind: "text", text: "build" },
                { kind: "time", iso: "2026-12-04T13:23:14.107Z", dateOnly: false },
              ],
            ],
          },
        },
        { key: "notes", label: "notes", value: { kind: "prose", text: "Line one\nLine two" } },
        {
          key: "html",
          label: "html",
          value: { kind: "html", html: "<!doctype html><html><body>Hi</body></html>" },
        },
      ],
    });
    expect(
      workflowResultLines({
        evidence: [],
        history: [{ stage: "a", at: "2026-12-04T12:19:37.069Z" }],
      }),
    ).toEqual([
      { label: "evidence", value: "none" },
      { label: "history", value: "1 item" },
    ]);
  });
});

describe("buildWorkflowRunTree", () => {
  const stepAt = (
    name: string,
    startSec: number,
    endSec: number | null,
    fields: Partial<WorkflowStep> = {},
  ): WorkflowStep => {
    const iso = (s: number) => at(Math.floor(s / 60), s % 60);
    return {
      name,
      kind: "step",
      status: endSec === null ? "running" : "completed",
      attempts: 1,
      detail: null,
      result: null,
      said: null,
      threadId: null,
      environmentId: null,
      startedAt: iso(startSec),
      endedAt: endSec === null ? null : iso(endSec),
      ...fields,
    };
  };

  it("folds finished path sections, compresses numbered loops, pairs parallel lanes, and tracks jumps", () => {
    const steps: ReadonlyArray<WorkflowStep> = [
      // Completed loop iterations 1 and 2
      stepAt("Build 1 · Preview 1 · serve", 0, 10),
      stepAt("Build 1 · Preview 1 · audit", 10, 60, { kind: "agent" }),
      stepAt("Build 1 · Preview 2 · serve", 60, 70),
      stepAt("Build 1 · Preview 2 · audit", 70, 120, { kind: "agent", attempts: 2 }),
      // Active iteration 3 with completed parallel fork + sequential helper + live parallel fork
      stepAt("Build 1 · Preview 3 · serve", 120, 130),
      stepAt("@pool:capture-pool", 130, 130, { kind: "queue" }),
      stepAt("@pool:capture-pool#2", 130, 200, { kind: "queue" }),
      stepAt("Build 1 · Preview 3 · capture · iOS · prepare", 130, 136),
      stepAt("Build 1 · Preview 3 · capture · Web · prepare", 131, 138),
      stepAt("Build 1 · Preview 3 · capture · iOS", 136, 300, { kind: "agent" }),
      stepAt("Build 1 · Preview 3 · capture · Web", 138, 310, { kind: "agent" }),
      stepAt("Build 1 · Preview 3 · audit · prepare", 310, 315),
      stepAt("Build 1 · Preview 3 · audit", 315, 400, { kind: "agent" }),
      stepAt("@pool:capture-pool#3", 400, 480, { kind: "queue" }),
      stepAt("Build 1 · Preview 3 · recapture · iOS · prepare", 400, 406),
      stepAt("Build 1 · Preview 3 · recapture · Web · prepare", 401, 409),
      stepAt("Build 1 · Preview 3 · recapture · iOS", 406, 520, { kind: "agent" }),
      stepAt("Build 1 · Preview 3 · recapture · Web", 409, null, { kind: "agent" }),
    ];
    const feed = buildWorkflowFeed(
      buildWorkflowTimeline({
        run: run("r1", { startedAt: "2026-11-01T00:00:00.000Z", endedAt: null }),
        steps,
        children: [],
        nowMs: Date.parse("2026-11-01T00:10:00.000Z"),
      }),
    );
    const tree = buildWorkflowRunTree({ rows: feed });

    expect(tree.nodes).toHaveLength(1);
    const build = tree.nodes[0]!;
    expect(build.kind).toBe("section");
    if (build.kind !== "section") return;
    expect(build.label).toBe("Build 1");
    expect(build.defaultOpen).toBe(true);
    expect(
      build.children.map((node) => `${node.kind}:${"label" in node ? node.label : ""}`),
    ).toEqual(["loop:Preview 1–2", "section:Preview 3"]);

    const loop = build.children[0]!;
    expect(loop.kind).toBe("loop");
    if (loop.kind === "loop") {
      expect(loop.defaultOpen).toBe(false);
      expect(loop.iterations).toHaveLength(2);
      expect(workflowTreeSummaryLine(loop.summary)).toBe("2 agents · 1 retry");
    }

    const preview3 = build.children[1]!;
    expect(preview3.kind).toBe("section");
    if (preview3.kind !== "section") return;
    expect(preview3.defaultOpen).toBe(true);
    expect(
      preview3.children.map((node) => `${node.kind}:${"label" in node ? node.label : ""}`),
    ).toEqual(["step:serve", "fork:capture", "step:audit", "fork:recapture"]);

    const captureFork = preview3.children[1]!;
    expect(captureFork.kind).toBe("fork");
    if (captureFork.kind === "fork") {
      expect(captureFork.defaultOpen).toBe(false);
      expect(captureFork.lanes.map((lane) => lane.label)).toEqual(["iOS", "Web"]);
      expect(captureFork.lanes[0]!.helpers).toHaveLength(1);
      expect(captureFork.waits.map((wait) => wait.pool)).toEqual(["capture-pool"]);
    }

    const audit = preview3.children[2]!;
    expect(audit.kind).toBe("step");
    if (audit.kind === "step") {
      expect(audit.helpers).toHaveLength(1);
    }

    const recaptureFork = preview3.children[3]!;
    expect(recaptureFork.kind).toBe("fork");
    if (recaptureFork.kind === "fork") {
      expect(recaptureFork.defaultOpen).toBe(true);
      expect(recaptureFork.lanes.map((lane) => lane.label)).toEqual(["iOS", "Web"]);
    }

    expect(tree.jumps).toHaveLength(1);
    expect(tree.jumps[0]).toMatchObject({
      beatName: "Build 1 · Preview 3 · recapture · Web",
      category: "running",
    });
    expect(workflowTreeAncestorsOf(tree, "step:Build 1 · Preview 3 · recapture · Web")).toEqual(
      tree.jumps[0]!.ancestorKeys,
    );
  });

  it("keeps flat workflows without separators flat and splits quick batches across sections", () => {
    const steps: ReadonlyArray<WorkflowStep> = [
      stepAt("fetch", 0, 2),
      stepAt("analyze", 2, 10, { kind: "agent" }),
      stepAt("ask", 10, null, { kind: "ask" }),
    ];
    const feed = buildWorkflowFeed(
      buildWorkflowTimeline({
        run: run("r2", { startedAt: "2026-11-01T00:00:00.000Z", endedAt: null }),
        steps,
        children: [],
        nowMs: Date.parse("2026-11-01T00:01:00.000Z"),
      }),
    );
    const tree = buildWorkflowRunTree({ rows: feed, openQuestions: ["ask"] });
    expect(tree.hasFoldableGroups).toBe(false);
    expect(tree.nodes.map((node) => node.kind)).toEqual(["step", "step", "step"]);
    expect(tree.jumps.map((jump) => `${jump.category}:${jump.beatName}`)).toEqual(["asking:ask"]);
  });

  it("compresses repeating multi-stage numbered rounds into a cycle and computes live path", () => {
    const steps: ReadonlyArray<WorkflowStep> = [
      stepAt("Plan round 1", 0, 5),
      stepAt("Scout 1 · a", 5, 30, { kind: "agent" }),
      stepAt("Scout 1 · b", 6, 32, { kind: "agent" }),
      stepAt("Plan round 2", 35, 40),
      stepAt("Scout 2 · a", 40, 70, { kind: "agent" }),
      stepAt("Scout 2 · b", 41, 72, { kind: "agent" }),
      stepAt("Plan round 3", 75, 80),
      stepAt("Scout 3 · a", 80, null, { kind: "agent" }),
    ];
    const feed = buildWorkflowFeed(
      buildWorkflowTimeline({
        run: run("r3", { startedAt: "2026-11-01T00:00:00.000Z", endedAt: null }),
        steps,
        children: [],
        nowMs: Date.parse("2026-11-01T00:02:00.000Z"),
      }),
    );
    const tree = buildWorkflowRunTree({ rows: feed });
    expect(tree.nodes.map((n) => n.kind)).toEqual(["cycle", "step", "step"]);
    const cycle = tree.nodes[0]!;
    expect(cycle.kind).toBe("cycle");
    if (cycle.kind === "cycle") {
      expect(cycle.firstNumber).toBe(1);
      expect(cycle.lastNumber).toBe(2);
      expect(cycle.stageNames).toEqual(["Plan round", "Scout"]);
      expect(cycle.rounds).toHaveLength(2);
    }
    const livePath = workflowTreeLivePath(tree);
    expect(livePath?.segments.map((s) => s.label)).toEqual(["Scout 3 · a"]);
  });

  it("compresses irregular numbered rounds with skipped stages and trailing anonymous forks", () => {
    const steps: ReadonlyArray<WorkflowStep> = [
      stepAt("Stage A 1", 0, 10),
      stepAt("Stage B 1 · x", 10, 30, { kind: "agent" }),
      stepAt("Stage B 1 · y", 11, 32, { kind: "agent" }),
      // Anonymous parallel batch trailing round 1 (disjoint names -> unlabeled fork)
      stepAt("alpha", 35, 60, { kind: "agent" }),
      stepAt("beta", 36, 62, { kind: "agent" }),
      // Round 2 skips Stage A!
      stepAt("Stage B 2 · x", 65, 85, { kind: "agent" }),
      stepAt("Stage B 2 · y", 66, 88, { kind: "agent" }),
      // Round 3 is active
      stepAt("Stage A 3", 90, 95),
      stepAt("Stage B 3 · x", 95, null, { kind: "agent" }),
    ];
    const feed = buildWorkflowFeed(
      buildWorkflowTimeline({
        run: run("r4", { startedAt: "2026-11-01T00:00:00.000Z", endedAt: null }),
        steps,
        children: [],
        nowMs: Date.parse("2026-11-01T00:03:00.000Z"),
      }),
    );
    const tree = buildWorkflowRunTree({ rows: feed });
    expect(tree.nodes[0]?.kind).toBe("cycle");
    if (tree.nodes[0]?.kind === "cycle") {
      expect(tree.nodes[0].stageNames).toEqual(["Stage A", "Stage B", "Parallel"]);
      expect(tree.nodes[0].rounds).toHaveLength(2);
      // Round 1 has all 3 stages; Round 2 has null for skipped Stage A and Parallel
      expect(tree.nodes[0].rounds[0]?.nodes.map((n) => n !== null)).toEqual([true, true, true]);
      expect(tree.nodes[0].rounds[1]?.nodes.map((n) => n !== null)).toEqual([false, true, false]);
    }
  });
});
