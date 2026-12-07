import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ThreadId,
  type DispatchDecisionCardData,
  type DispatchRunProgressCardData,
  type JarvisCardState,
  type PluginCard,
  type PluginCardAction,
} from "@t3tools/contracts";
import { decodeMsg } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import { planScopedSettingsPatch } from "~/components/settings/scopedSettings";
import { resolveSettingsScope } from "~/components/settings/settingsScope";
import { searchSettings } from "~/components/settings/settingsSearch";
import { m, type MessageResolver } from "~/i18n/messages";
import { cardPresence, cardRendersAsLine, cardSummary } from "./cardPresence.logic";

const at = "2026-11-21T09:00:00Z";
const shell = (id: string, actions: ReadonlyArray<PluginCardAction> = []) => ({
  id,
  threadId: ThreadId.make("thread"),
  placement: { type: "time" as const, at },
  updatedAt: at,
  actions,
});

const decision = (data: Partial<DispatchDecisionCardData>): PluginCard => ({
  ...shell("dispatch.decision:d1"),
  kind: "dispatch.decision",
  data: {
    decisionId: "d1",
    dir: "/repo",
    decisionKind: "scope",
    question: "Continue?",
    options: [
      { key: "go", label: "Continue", recommended: false },
      { key: "stop", label: "Stop", recommended: false },
    ],
    defaultKey: "go",
    state: "open",
    choice: null,
    chosenBy: null,
    chosenVia: null,
    raisedAt: at,
    applyAfter: "2026-11-21T09:05:00Z",
    resolvedAt: null,
    needsPerson: false,
    protection: null,
    initiative: "nov18",
    part: "ui",
    wave: 2,
    phase: null,
    answerable: "yes",
    answer: null,
    ...data,
  },
});

const run = (
  runId: string,
  data: Partial<DispatchRunProgressCardData>,
): Extract<PluginCard, { kind: "dispatch.runProgress" }> => ({
  ...shell(`dispatch.runProgress:${runId}`),
  kind: "dispatch.runProgress",
  data: {
    runId,
    dir: "/repo",
    part: "api",
    wave: 2,
    initiative: "nov18",
    spec: "api.md",
    outcome: "passed",
    reason: null,
    phases: [],
    phasesTotal: 0,
    startedAt: at,
    settledAt: null,
    costUsd: null,
    ...data,
  },
});

const plan = (actions: ReadonlyArray<PluginCardAction>): PluginCard => ({
  ...shell("dispatch.plan:p", actions),
  kind: "dispatch.plan",
  data: {
    task: "sidebar",
    specPath: "sidebar.md",
    dir: "/repo",
    status: "draft",
    wave: { current: 0, total: 1 },
    phases: [],
    initiative: null,
    part: null,
  },
});

const verify = (states: ReadonlyArray<"pass" | "fail" | "running">): PluginCard => ({
  ...shell("dispatch.verify:v"),
  kind: "dispatch.verify",
  data: {
    task: "api",
    specPath: "api.md",
    dir: "/repo",
    revision: null,
    checks: states.map((state, index) => ({ name: `check ${index}`, summary: "", state })),
  },
});

const livecheck = (verdict: "pass" | "fail" | "blocked" | "error"): PluginCard => ({
  ...shell("livecheck.result:l"),
  kind: "livecheck.result",
  data: {
    runId: "l",
    runDir: "/runs/l",
    target: "login",
    verdict,
    summary: "",
    judge: null,
    steps: [],
    failedStepIndex: null,
    finishedAt: at,
  },
});

const livecheckProgress: PluginCard = {
  ...shell("livecheck.progress:l"),
  kind: "livecheck.progress",
  data: {
    runId: "l",
    runDir: "/runs/l",
    target: "login",
    steps: [],
    currentStep: 1,
    totalSteps: 3,
    heartbeatAt: null,
    latestAssetId: null,
  },
};

const push = (
  batch: "done" | "failed" | "running",
  pipeline: "none" | "running" | "passed" | "failed",
): PluginCard => ({
  ...shell("gitty.push:b"),
  kind: "gitty.push",
  data: {
    branch: "feature",
    batches: [{ label: "batch 1", state: batch, commit: null }],
    mergeRequest: {
      url: null,
      number: 4,
      draft: true,
      additions: null,
      deletions: null,
      pipeline,
    },
  },
});

const conflict = (resolutions: number): PluginCard => ({
  ...shell("gitty.conflict:c"),
  kind: "gitty.conflict",
  data: {
    file: "src/a.ts",
    base: null,
    sides: [],
    resolutions: Array.from({ length: resolutions }, (_, index) => ({
      key: `r${index}`,
      label: `Resolution ${index}`,
      predictedOutcome: "",
    })),
  },
});

const round: PluginCard = {
  ...shell("iter8.round:1"),
  kind: "iter8.round",
  data: { round: 1, page: "https://example.test", pagePath: null, notes: [] },
};

const pageOpened: PluginCard = {
  ...round,
  id: `iter8.round:open:tool-1:http://abc.localhost:3990/`,
};

const jarvisProposal = (
  state: JarvisCardState,
  title = "Retry pipeline 4567 of group/app",
): PluginCard => {
  const id = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
  const threadId = ThreadId.make("thread-123");
  const proposedAt = "2026-12-01T08:02:11.120Z";
  const effectHash = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
  return {
    id: `jarvis.proposal:${id}`,
    threadId,
    kind: "jarvis.proposal",
    placement: { type: "time", at: proposedAt },
    updatedAt: proposedAt,
    actions:
      state === "proposed"
        ? [
            { id: `confirm:${effectHash}`, label: "Confirm", type: "command" },
            { id: `cancel:${effectHash}`, label: "Cancel", type: "command" },
          ]
        : [],
    data: {
      card: {
        id,
        threadId,
        kind: "retry-pipeline",
        title,
        source: "group/app!51",
        ask: "Retry failed pipeline 4567 on feature-x of group/app (!51): https://gitlab.example.com/group/app/-/pipelines/4567",
        context: null,
        options: [],
        effectText:
          "glab api --hostname gitlab.example.com --method POST projects/group%2Fapp/pipelines/4567/retry",
        effectHash,
        state,
        reason: "I'd retry it; the failure is the flaky job again.",
        proposedAt,
        decidedAt: null,
        settledAt: null,
        expiresAt: "2026-12-01T20:02:11.120Z",
        outcome:
          state === "proposed" || state === "executing"
            ? null
            : { status: state, detail: null, receiptUrl: null },
      },
    },
  };
};

const approve: PluginCardAction = { id: "approve", label: "Approve", type: "command" };

const reviewdeskRow = {
  ref: "group/app!51",
  title: "Retry card auth on timeout",
  url: "https://gitlab.example.com/group/app/-/merge_requests/51",
  role: "author",
  turn: { who: "you", name: "Ada" },
  why: { text: "Tove replied on your thread", at },
  ballSince: at,
} as const;

const reviewdeskQueue = {
  ...shell("reviewdesk.queue:mine", [{ id: "refresh", label: "Refresh", type: "command" }]),
  kind: "reviewdesk.queue",
  data: { status: "ok", rows: [reviewdeskRow], total: 1, readAt: at },
} as const;

const emptyReviewdeskQueue = {
  ...reviewdeskQueue,
  data: { ...reviewdeskQueue.data, rows: [], total: 0 },
} as const;

const failedReviewdeskQueue = {
  ...emptyReviewdeskQueue,
  data: { ...emptyReviewdeskQueue.data, status: "failed" },
} as const;

const cappedReviewdeskQueue = {
  ...reviewdeskQueue,
  data: {
    ...reviewdeskQueue.data,
    rows: Array.from({ length: 50 }, () => reviewdeskRow),
    total: 51,
  },
} as const;

describe("reviewdesk queue in Labs", () => {
  it.each(["reviewdesk", "merge request review queue"])(
    "finds the environment setting by %s",
    (query) => {
      const results = searchSettings(query).filter((item) => item.id === "reviewdesk-whose-turn");
      expect(
        results.map(({ id, title, to, scope }) => ({ id, title: decodeMsg(title), to, scope })),
      ).toStrictEqual([
        {
          id: "reviewdesk-whose-turn",
          title: "Whose turn from reviewdesk",
          to: "/settings/labs",
          scope: "environment",
        },
      ]);
    },
  );

  it.each([true, false])("plans an environment write of %s for the selected machine", (enabled) => {
    const environments = ["local", "remote"].map((label) => ({
      environmentId: EnvironmentId.make(label),
      label,
      connection: { phase: "connected" as const },
      serverConfig: { settings: DEFAULT_SERVER_SETTINGS },
    }));
    const scope = resolveSettingsScope({ machine: EnvironmentId.make("remote") }, [], environments);
    const plan = planScopedSettingsPatch(scope, environments, {
      reviewdeskQueueCardEnabled: enabled,
    });

    expect(plan.clientPatch).toStrictEqual({});
    expect(
      plan.serverWrites.map(({ environmentId, patch }) => ({ environmentId, patch })),
    ).toStrictEqual([{ environmentId: "remote", patch: { reviewdeskQueueCardEnabled: enabled } }]);
  });
});

describe("cardPresence", () => {
  it.each([
    [
      "an open needs-person decision",
      decision({ needsPerson: true, defaultKey: null }),
      "needs-you",
    ],
    [
      "an open protected decision",
      decision({ protection: "outward", defaultKey: "stop" }),
      "needs-you",
    ],
    ["an open ordinary decision", decision({}), "background"],
    ["an answered decision", decision({ state: "answered", choice: "go" }), "background"],
    ["a defaulted decision", decision({ state: "defaulted", choice: "go" }), "background"],
    ["a superseded decision", decision({ state: "superseded" }), "background"],
    ["a plan with the approve footer", plan([approve]), "needs-you"],
    ["a plan without a footer", plan([]), "background"],
    ["a gitty conflict with resolutions", conflict(2), "needs-you"],
    ["a gitty conflict without resolutions", conflict(0), "background"],
    ["a failed run", run("r1", { outcome: "failed" }), "failed"],
    ["an aborted run", run("r1", { outcome: "aborted" }), "failed"],
    ["a running run", run("r1", { outcome: "running" }), "background"],
    ["a passed run", run("r1", { outcome: "passed" }), "background"],
    ["a verify with a failing check", verify(["pass", "fail"]), "failed"],
    ["a verify whose checks pass", verify(["pass", "pass"]), "background"],
    ["a verify still running", verify(["pass", "running"]), "background"],
    ["a livecheck that failed", livecheck("fail"), "failed"],
    ["a livecheck that was blocked", livecheck("blocked"), "failed"],
    ["a livecheck that errored", livecheck("error"), "failed"],
    ["a livecheck that passed", livecheck("pass"), "background"],
    ["a livecheck in progress", livecheckProgress, "background"],
    ["a push with a failed batch", push("failed", "none"), "failed"],
    ["a push whose pipeline failed", push("done", "failed"), "failed"],
    ["a push whose pipeline passed", push("done", "passed"), "background"],
    ["a push still pushing", push("running", "running"), "background"],
    ["a review round", round, "background"],
    ["a proposed Jarvis card", jarvisProposal("proposed"), "needs-you"],
    ["an executing Jarvis card", jarvisProposal("executing"), "needs-you"],
    ["a succeeded Jarvis card", jarvisProposal("succeeded"), "needs-you"],
    ["a failed Jarvis card", jarvisProposal("failed"), "needs-you"],
    ["an ambiguous Jarvis card", jarvisProposal("ambiguous"), "needs-you"],
    ["a refused Jarvis card", jarvisProposal("refused"), "needs-you"],
    ["a cancelled Jarvis card", jarvisProposal("cancelled"), "needs-you"],
    ["a stale Jarvis card", jarvisProposal("stale"), "needs-you"],
    ["a reviewdesk queue with one row", reviewdeskQueue, "needs-you"],
    ["a capped reviewdesk queue", cappedReviewdeskQueue, "needs-you"],
    ["an empty reviewdesk queue", emptyReviewdeskQueue, "background"],
    ["a failed reviewdesk queue", failedReviewdeskQueue, "failed"],
  ] as const)("shows %s as %s", (_label, card, presence) => {
    expect(cardPresence(card, [card])).toBe(presence);
  });

  it.each([
    ["at a later wave", { wave: 3 }],
    ["at the same wave", { wave: 2 }],
  ])("shows a failed run followed by a passing run of the same part %s as background", (_l, at) => {
    const failed = run("r1", { outcome: "failed", startedAt: "2026-11-21T09:00:00Z" });
    const passed = run("r2", { ...at, outcome: "passed", startedAt: "2026-11-21T09:30:00Z" });
    expect(cardPresence(failed, [failed, passed])).toBe("background");
  });

  it.each([
    ["another part", { part: "web" }],
    ["an earlier wave", { wave: 1 }],
    ["another initiative", { initiative: "other" }],
    ["a run that is still running", { outcome: "running" as const }],
    ["a passing run that started before it", { startedAt: "2026-11-21T08:00:00Z" }],
  ])("keeps a failed run failed after a passing run of %s", (_l, overrides) => {
    const failed = run("r1", { outcome: "failed", startedAt: "2026-11-21T09:00:00Z" });
    const other = run("r2", { outcome: "passed", startedAt: "2026-11-21T09:30:00Z", ...overrides });
    expect(cardPresence(failed, [failed, other])).toBe("failed");
  });
});

describe("cardRendersAsLine", () => {
  it.each([
    ["a review round", round, true],
    ["an open ordinary decision", decision({}), true],
    ["a needs-person decision", decision({ needsPerson: true, defaultKey: null }), true],
    ["a failed run", run("r1", { outcome: "failed" }), false],
    ["a page-opened card, so it mounts when it arrives", pageOpened, false],
  ] as const)("shows %s as a line: %s", (_label, card, line) => {
    expect(cardRendersAsLine(card, cardPresence(card, [card]))).toBe(line);
  });
});

describe("cardSummary", () => {
  it.each([
    ["a reviewdesk queue with one row", reviewdeskQueue, "Your turn · 1"],
    ["a capped reviewdesk queue", cappedReviewdeskQueue, "Your turn · 51"],
    ["an empty reviewdesk queue", emptyReviewdeskQueue, "Nothing waiting on you"],
    ["a failed reviewdesk queue", failedReviewdeskQueue, "Could not read reviewdesk"],
  ] as const)("summarizes %s", (_label, card, label) => {
    expect(cardSummary(card, () => "09:00")).toStrictEqual({ label, outcome: null });
  });

  const waiting = { label: "Waiting", tone: "warning" } as const;
  it.each([
    [
      "an open ordinary decision",
      decision({}),
      "Decision · nov18 · wave 2 · Continue at 09:05",
      null,
    ],
    [
      "an open needs-person decision",
      decision({ needsPerson: true, defaultKey: null }),
      "Decision · nov18 · wave 2",
      waiting,
    ],
    [
      "an open protected decision",
      decision({ protection: "outward", defaultKey: "stop" }),
      "Decision · nov18 · wave 2 · Holding off at 09:05 unless you approve",
      waiting,
    ],
    [
      "an answered decision",
      decision({ state: "answered", choice: "go", chosenBy: "person" }),
      "Decision · nov18 · wave 2 · Continue · You",
      null,
    ],
    [
      "a defaulted decision",
      decision({ state: "defaulted", choice: "stop" }),
      "Decision · nov18 · wave 2 · Stop · Default",
      null,
    ],
    [
      "a superseded decision",
      decision({ state: "superseded" }),
      "Decision · nov18 · wave 2 · Superseded",
      null,
    ],
  ] as const)("labels %s", (_label, card, label, outcome) => {
    expect(cardSummary(card, (iso) => iso.slice(11, 16))).toEqual({ label, outcome });
  });

  // The UI's copy passes through the resolver; card data (tasks, targets, branches, options) does not.
  const marked = ((message, variables) => `⟦${m(message, variables)}⟧`) as MessageResolver;
  const markedWaiting = { label: "⟦Waiting⟧", tone: "warning" } as const;
  it.each([
    [
      "an open ordinary decision",
      decision({}),
      "⟦Decision⟧ · ⟦nov18 · wave 2⟧ · ⟦Continue at 09:05⟧",
      null,
    ],
    [
      "an open needs-person decision",
      decision({ needsPerson: true, defaultKey: null }),
      "⟦Decision⟧ · ⟦nov18 · wave 2⟧",
      markedWaiting,
    ],
    [
      "an open protected decision",
      decision({ protection: "outward", defaultKey: "stop" }),
      "⟦Decision⟧ · ⟦nov18 · wave 2⟧ · ⟦Holding off at 09:05 unless you approve⟧",
      markedWaiting,
    ],
    [
      "an answered decision",
      decision({ state: "answered", choice: "go", chosenBy: "person" }),
      "⟦Decision⟧ · ⟦nov18 · wave 2⟧ · Continue · ⟦You⟧",
      null,
    ],
    [
      "a defaulted decision",
      decision({ state: "defaulted", choice: "stop" }),
      "⟦Decision⟧ · ⟦nov18 · wave 2⟧ · Stop · ⟦Default⟧",
      null,
    ],
    [
      "a superseded decision",
      decision({ state: "superseded" }),
      "⟦Decision⟧ · ⟦nov18 · wave 2⟧ · ⟦Superseded⟧",
      null,
    ],
    ["a draft plan", plan([]), "⟦Plan⟧ · sidebar · ⟦No phases yet⟧", null],
    [
      "a proposed Jarvis card with a verbatim title",
      jarvisProposal("proposed", "  Retry pipeline 8910 of group/app  "),
      "  Retry pipeline 8910 of group/app  ",
      null,
    ],
    [
      "a settled Jarvis card",
      jarvisProposal("succeeded"),
      "Retry pipeline 4567 of group/app",
      null,
    ],
    [
      "a failed run",
      run("r1", { outcome: "failed", phasesTotal: 3 }),
      "⟦Run⟧ · api · ⟦wave 2⟧ · ⟦0 of 3 phases⟧",
      { label: "⟦Failed⟧", tone: "destructive" },
    ],
    [
      "a verify with a failed check",
      verify(["pass", "fail"]),
      "⟦Verify⟧ · api · ⟦2 checks⟧",
      { label: "⟦Failed⟧", tone: "destructive" },
    ],
    [
      "a verify with one passed check",
      verify(["pass"]),
      "⟦Verify⟧ · api · ⟦1 check⟧",
      { label: "⟦Passed⟧", tone: "success" },
    ],
    [
      "a blocked live check",
      livecheck("blocked"),
      "⟦Live check⟧ · login",
      { label: "⟦Blocked⟧", tone: "warning" },
    ],
    [
      "a live check in progress",
      livecheckProgress,
      "⟦Checking login⟧ · ⟦step 1 of 3⟧",
      { label: "⟦Running⟧", tone: "muted" },
    ],
    ["a round without notes", round, "⟦Round 1⟧ · ⟦No notes yet⟧", null],
    [
      "a pushed branch with a passed pipeline",
      push("done", "passed"),
      "⟦Pushed⟧ feature · ⟦1 of 1 batch⟧",
      { label: "⟦Pipeline passed⟧", tone: "success" },
    ],
    [
      "a push with a failed batch",
      push("failed", "none"),
      "⟦Pushed⟧ feature · ⟦0 of 1 batch⟧",
      { label: "⟦Failed⟧", tone: "destructive" },
    ],
    ["a merge conflict", conflict(1), "⟦Merge conflict⟧ · src/a.ts", null],
  ] as const)("takes the copy of %s from the resolver", (_label, card, label, outcome) => {
    expect(cardSummary(card, (iso) => iso.slice(11, 16), marked)).toEqual({ label, outcome });
  });
});
