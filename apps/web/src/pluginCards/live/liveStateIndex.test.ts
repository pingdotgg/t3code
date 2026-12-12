import {
  ThreadId,
  type OrchestrationV2ThreadShell,
  type PluginAgentRun,
  type PluginInitiativeBoard,
  type PluginInitiativeDecision,
  type PluginLiveChild,
  type PluginLiveDecision,
  type PluginLiveInitiative,
  type PluginLiveState,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { m, type MessageResolver } from "~/i18n/messages";
import {
  boardIsLoading,
  cliSessionForThread,
  formatAsOf,
  hasOpenDecision,
  initiativeForThread,
  initiativeMemberActivity,
  initiativeMetrics,
  initiativeNeedsYou,
  liveInitiative,
} from "./liveStateIndex";

const t = (id: string) => ThreadId.make(id);
const at = "2026-11-21T09:00:00Z";

function initiative(overrides: Partial<PluginLiveInitiative> = {}): PluginLiveInitiative {
  return {
    slug: "alpha",
    title: null,
    closed: false,
    wave: { current: 1, total: 1, partsSettled: 0, partsTotal: 0 },
    settled: { count: 0, total: 0 },
    running: 0,
    openDecisions: 0,
    spend: { usd: null, state: "unknown" },
    orchestratorThreadId: null,
    asOf: at,
    parts: [],
    ...overrides,
  };
}

function child(overrides: Partial<PluginLiveChild> = {}): PluginLiveChild {
  return {
    id: "c1",
    kind: "run",
    initiative: "alpha",
    part: "p1",
    wave: 1,
    phase: null,
    state: "running",
    threadId: null,
    dir: "/repo",
    startedAt: null,
    updatedAt: null,
    costUsd: null,
    ...overrides,
  };
}

function live(overrides: Partial<PluginLiveState> = {}): PluginLiveState {
  return {
    asOf: at,
    initiatives: [],
    children: [],
    decisions: [],
    waitingThreadIds: [],
    ...overrides,
  };
}

function part(id: string, threadIds: string[], wave = 1) {
  return { id, title: null, wave, status: "running", threadIds: threadIds.map(t) };
}

const spendValue = (usd: number | null, state: PluginLiveInitiative["spend"]["state"]) =>
  initiativeMetrics(initiative({ spend: { usd, state } })).find((m) => m.label === "Spend")!;

it("liveInitiative finds the open initiative with the requested slug", () => {
  const alpha = initiative();
  const state = live({ initiatives: [initiative({ slug: "beta" }), alpha] });
  expect(liveInitiative(state, "alpha")).toBe(alpha);
});

it.each([
  ["a closed match", live({ initiatives: [initiative({ closed: true })] }), "alpha"],
  ["an empty slug", live({ initiatives: [initiative()] }), ""],
  ["missing live state", null, "alpha"],
] as const)("liveInitiative returns null for %s", (_name, state, slug) => {
  expect(liveInitiative(state, slug)).toBeNull();
});

const openDecision: PluginInitiativeDecision = {
  cardId: "dispatch.decision:alpha",
  decisionId: "confirm-checkout",
  kind: "dispatch.decision",
  question: "Continue checkout?",
  part: "part-a",
  options: [{ key: "continue", label: "Continue", recommended: true }],
  defaultKey: null,
  applyAfter: null,
  protection: null,
  needsPerson: false,
  raisedAt: at,
};

function board(needsYou: PluginInitiativeBoard["needsYou"]): PluginInitiativeBoard {
  return {
    slug: "alpha",
    title: null,
    closed: false,
    startedAt: null,
    asOf: at,
    headline: { kind: "waiting", nextPart: null },
    parts: { settled: 0, total: 0 },
    spend: { usd: null, state: "unknown", ceilingUsd: null },
    currentWave: 0,
    waves: [],
    needsYou,
  };
}

function liveDecision(overrides: Partial<PluginLiveDecision> = {}): PluginLiveDecision {
  return {
    cardId: openDecision.cardId,
    decisionId: "checkout-confirmation",
    kind: "dispatch.decision",
    question: "Continue checkout?",
    part: "part-a",
    needsPerson: false,
    raisedAt: at,
    applyAfter: null,
    dir: "/acme/app",
    initiative: "alpha",
    threadId: t("checkout-chat"),
    ...overrides,
  };
}

it("joins board decisions by card ID in board order, even when live decisions arrive in a different order", () => {
  const second = { ...openDecision, cardId: "dispatch.decision:beta" };
  const state = live({
    decisions: [
      liveDecision({ cardId: second.cardId, threadId: t("review-chat") }),
      liveDecision(),
    ],
  });
  expect(initiativeNeedsYou(board([openDecision, second]), state)).toStrictEqual([
    { ...openDecision, threadId: "checkout-chat", answerableInPlace: true },
    { ...second, threadId: "review-chat", answerableInPlace: true },
  ]);
});

it.each(["outward", "always-ask"] as const)(
  "keeps the chat for a decision protected by %s",
  (protection) => {
    const decision = { ...openDecision, protection };
    expect(
      initiativeNeedsYou(board([decision]), live({ decisions: [liveDecision()] })),
    ).toStrictEqual([{ ...decision, threadId: "checkout-chat", answerableInPlace: false }]);
  },
);

it.each([
  ["a matched card with no chat", live({ decisions: [liveDecision({ threadId: null })] })],
  [
    "an unrelated live card",
    live({
      decisions: [
        liveDecision({ cardId: "dispatch.decision:beta", decisionId: openDecision.decisionId }),
      ],
    }),
  ],
  ["missing live state", null],
] as const)("leaves the decision unanswered in place with %s", (_name, state) => {
  expect(initiativeNeedsYou(board([openDecision]), state)).toStrictEqual([
    { ...openDecision, threadId: null, answerableInPlace: false },
  ]);
});

it("returns an empty needs-you list when the board has no open decisions", () => {
  expect(initiativeNeedsYou(board([]), live({ decisions: [liveDecision()] }))).toStrictEqual([]);
});

it("hasOpenDecision is true only for a thread listed as waiting", () => {
  const state = live({ waitingThreadIds: [t("a")] });
  expect(hasOpenDecision(state, t("a"))).toBe(true);
  expect(hasOpenDecision(state, t("b"))).toBe(false);
  expect(hasOpenDecision(live(), t("a"))).toBe(false);
  expect(hasOpenDecision(null, t("a"))).toBe(false);
});

it.each([
  ["orchestrator chat", initiative({ orchestratorThreadId: t("x") }), [], "alpha"],
  ["part chat", initiative({ parts: [part("p1", ["x"])] }), [], "alpha"],
  ["child chat", initiative(), [child({ threadId: t("x"), initiative: "alpha" })], "alpha"],
])("initiativeForThread resolves a %s", (_name, init, children, slug) => {
  expect(initiativeForThread(live({ initiatives: [init], children }), t("x"))?.slug).toBe(slug);
});

it("initiativeForThread prefers the orchestrator rule over part and child rules", () => {
  const state = live({
    initiatives: [
      initiative({ slug: "by-child" }),
      initiative({ slug: "by-part", parts: [part("p1", ["x"])] }),
      initiative({ slug: "by-orchestrator", orchestratorThreadId: t("x") }),
    ],
    children: [child({ threadId: t("x"), initiative: "by-child" })],
  });
  expect(initiativeForThread(state, t("x"))?.slug).toBe("by-orchestrator");
});

it("initiativeForThread prefers the part rule over the child rule", () => {
  const state = live({
    initiatives: [
      initiative({ slug: "by-child" }),
      initiative({ slug: "by-part", parts: [part("p1", ["x"])] }),
    ],
    children: [child({ threadId: t("x"), initiative: "by-child" })],
  });
  expect(initiativeForThread(state, t("x"))?.slug).toBe("by-part");
});

it("initiativeForThread ignores closed initiatives, unknown chats and missing state", () => {
  const closed = initiative({ closed: true, orchestratorThreadId: t("x") });
  expect(initiativeForThread(live({ initiatives: [closed] }), t("x"))).toBeNull();
  const closedByChild = live({
    initiatives: [initiative({ closed: true })],
    children: [child({ threadId: t("x") })],
  });
  expect(initiativeForThread(closedByChild, t("x"))).toBeNull();
  expect(initiativeForThread(live({ initiatives: [initiative()] }), t("y"))).toBeNull();
  expect(initiativeForThread(null, t("x"))).toBeNull();
});

it("cliSessionForThread finds the thread's terminal session, and none from an older server", () => {
  const held = {
    threadId: t("x"),
    sessionId: "s-1",
    owner: "terminal",
    status: "idle",
    name: "rucode-b0",
    inTmux: true,
    backgroundWorkKept: false,
  } as const;
  const state = live({ cliSessions: [held] });
  expect(cliSessionForThread(state, t("x"))).toEqual(held);
  expect(cliSessionForThread(state, t("y"))).toBeNull();
  expect(cliSessionForThread(live(), t("x"))).toBeNull();
  expect(cliSessionForThread(null, t("x"))).toBeNull();
});

const agentRun = (role: PluginAgentRun["role"], part: string | null = null): PluginAgentRun => ({
  engine: "claude",
  model: "opus",
  role,
  part,
});

const labelled = (metrics: ReturnType<typeof initiativeMetrics>, label: string) =>
  metrics.find((metric) => metric.label === label)!;

it("metrics for zero parts have no bars and the stated wording", () => {
  expect(initiativeMetrics(initiative())).toMatchObject([
    { label: "Wave 1 of 1", value: "None", fill: null, tone: null },
    { label: "Agents", value: "0 running", fill: null, tone: null },
    { label: "Decisions", value: "None", fill: null, tone: null },
    { label: "Spend", value: "Unknown", fill: null, tone: null },
  ]);
});

it("metrics omit the wave row for an initiative with no waves", () => {
  const unsplit = initiative({ wave: { current: 0, total: 0, partsSettled: 0, partsTotal: 0 } });
  expect(initiativeMetrics(unsplit).map((metric) => metric.label)).toStrictEqual([
    "Agents",
    "Decisions",
    "Spend",
  ]);
});

it("the wave row counts merged parts across every wave, not the current wave's settled parts", () => {
  const metrics = initiativeMetrics(
    initiative({
      wave: { current: 2, total: 4, partsSettled: 1, partsTotal: 3 },
      parts: [
        { ...part("a", [], 1), status: "merged" },
        { ...part("b", [], 1), status: "merged" },
        { ...part("c", [], 2), status: "mr-open" },
        { ...part("d", [], 2), status: "running" },
        { ...part("e", [], 3), status: "planned" },
        { ...part("f", [], 4), status: "queued" },
        { ...part("g", [], 4), status: "gate-fail" },
      ],
    }),
  );
  expect(labelled(metrics, "Wave 2 of 4")).toMatchObject({
    value: "2 of 7 merged",
    fill: 2 / 7,
    tone: null,
    tooltip: "2 merged · 1 in review · 2 in progress · 2 not started",
  });
});

it("the wave tooltip names only the buckets that have parts", () => {
  const metrics = initiativeMetrics(
    initiative({
      parts: [
        { ...part("a", [], 1), status: "gate-pass" },
        { ...part("b", [], 1), status: "gating" },
      ],
    }),
  );
  expect(labelled(metrics, "Wave 1 of 1").tooltip).toBe("1 in review · 1 in progress");
  expect(labelled(metrics, "Wave 1 of 1").value).toBe("0 of 2 merged");
  expect(labelled(metrics, "Wave 1 of 1").fill).toBe(0);
});

it("agents count the running list when the server sends one, and the running number otherwise", () => {
  const withList = initiativeMetrics(
    initiative({
      running: 9,
      agents: {
        running: [agentRun("driver"), agentRun("executor", "p1"), agentRun("reviewer", "p1")],
        soFar: null,
      },
    }),
  );
  expect(labelled(withList, "Agents")).toMatchObject({
    value: "3 running",
    fill: null,
    tone: null,
    agents: [agentRun("driver"), agentRun("executor", "p1"), agentRun("reviewer", "p1")],
  });

  const emptyList = initiativeMetrics(
    initiative({ running: 2, agents: { running: [], soFar: null } }),
  );
  expect(labelled(emptyList, "Agents").value).toBe("0 running");

  const noList = labelled(initiativeMetrics(initiative({ running: 2 })), "Agents");
  expect(noList.value).toBe("2 running");
  expect(noList.tooltip).toBe("Agents working right now");
  expect(noList.agents).toBeUndefined();
});

it("the Runs settled and Running rows are gone", () => {
  const labels = initiativeMetrics(initiative({ running: 2, settled: { count: 6, total: 8 } })).map(
    ({ label }) => label,
  );
  expect(labels).not.toContain("Runs settled");
  expect(labels).not.toContain("Running");
});

it("decisions keep their open count and warning tone", () => {
  const metrics = initiativeMetrics(initiative({ openDecisions: 3 }));
  expect(labelled(metrics, "Decisions")).toMatchObject({
    value: "3 open",
    tone: "warning",
    tooltip: "Decisions waiting for an answer",
  });
});

it.each([
  ["under the ceiling", 84, 600, "estimated", "~$84.00 of $600.00", 0.14, null],
  ["just under 80% of the ceiling", 79, 100, "exact", "$79.00 of $100.00", 0.79, null],
  ["at 80% of the ceiling", 80, 100, "exact", "$80.00 of $100.00", 0.8, "warning"],
  ["just under the ceiling", 99, 100, "exact", "$99.00 of $100.00", 0.99, "warning"],
  ["at the ceiling", 600, 600, "exact", "$600.00 of $600.00", 1, "error"],
  ["a cent over the ceiling", 600.01, 600, "exact", "$600.01 of $600.00", 1, "error"],
  ["far over the ceiling", 750, 600, "estimated", "~$750.00 of $600.00", 1, "error"],
  ["no spend yet", 0, 600, "exact", "$0.00 of $600.00", 0, null],
  ["spend with no ceiling to divide by", 5, 0, "exact", "$5.00 of $0.00", null, null],
] as const)("spend %s reads %s", (_name, usd, ceilingUsd, state, value, fill, tone) => {
  expect(
    labelled(initiativeMetrics(initiative({ spend: { usd, state, ceilingUsd } })), "Spend"),
  ).toMatchObject({ value, fill, tone });
});

it("spend with a ceiling but no amount reads Unknown without a bar", () => {
  expect(
    labelled(
      initiativeMetrics(initiative({ spend: { usd: null, state: "unknown", ceilingUsd: 600 } })),
      "Spend",
    ),
  ).toMatchObject({ value: "Unknown", fill: null, tone: null, tooltip: "Unknown" });
});

it("spend without a ceiling keeps the plain amount, and a null ceiling is the same", () => {
  for (const spend of [
    { usd: 12.345, state: "estimated" },
    { usd: 12.345, state: "estimated", ceilingUsd: null },
  ] as const) {
    expect(labelled(initiativeMetrics(initiative({ spend })), "Spend")).toMatchObject({
      value: "~$12.35",
      fill: null,
      tone: null,
      tooltip: "Estimated",
    });
  }
});

// The initiative block's copy passes through the resolver; counts and money stay as computed.
const marked = ((message, variables) => `⟦${m(message, variables)}⟧`) as MessageResolver;

it("metrics take their copy from the resolver", () => {
  const busy = initiative({
    wave: { current: 2, total: 3, partsSettled: 1, partsTotal: 4 },
    running: 2,
    openDecisions: 3,
    parts: [
      { ...part("a", [], 1), status: "merged" },
      { ...part("b", [], 2), status: "running" },
    ],
    spend: { usd: 12.345, state: "estimated", ceilingUsd: 100 },
  });
  expect(initiativeMetrics(busy, marked)).toMatchObject([
    {
      label: "⟦Wave 2 of 3⟧",
      value: "⟦1 of 2 merged⟧",
      tooltip: "⟦1 merged⟧ · ⟦1 in progress⟧",
    },
    { label: "⟦Agents⟧", value: "⟦2 running⟧", tooltip: "⟦Agents working right now⟧" },
    { label: "⟦Decisions⟧", value: "⟦3 open⟧", tooltip: "⟦Decisions waiting for an answer⟧" },
    { label: "⟦Spend⟧", value: "⟦~$12.35 of $100.00⟧", tooltip: "⟦Estimated⟧" },
  ]);

  const idle = initiative({ wave: { current: 1, total: 1, partsSettled: 0, partsTotal: 1 } });
  expect(initiativeMetrics(idle, marked).map(({ value, tooltip }) => [value, tooltip])).toEqual([
    ["⟦None⟧", "⟦None⟧"],
    ["⟦0 running⟧", "⟦Agents working right now⟧"],
    ["⟦None⟧", "⟦Decisions waiting for an answer⟧"],
    ["⟦Unknown⟧", "⟦Unknown⟧"],
  ]);
  expect(formatAsOf(at, "2026-11-21T09:00:30Z", marked)).toBe("⟦updated just now⟧");
  expect(formatAsOf(at, "2026-11-21T09:03:00Z", marked)).toBe("⟦updated 3m ago⟧");
});

it.each([
  [12.3, "exact", "$12.30", "Exact"],
  [12.345, "estimated", "~$12.35", "Estimated"],
  [0.5, "incomplete", "~$0.50", "Incomplete: some runs have no cost yet"],
  [null, "unknown", "Unknown", "Unknown"],
  [null, "exact", "Unknown", "Exact"],
] as const)("spend %s in state %s reads %s", (usd, state, value, tooltip) => {
  expect(spendValue(usd, state)).toMatchObject({ value, tooltip });
});

it.each([
  ["2026-11-21T09:00:30Z", "updated just now"],
  ["2026-11-21T09:00:59.999Z", "updated just now"],
  ["2026-11-21T09:01:00Z", "updated 1m ago"],
  ["2026-11-21T09:03:00Z", "updated 3m ago"],
  ["2026-11-21T09:59:59Z", "updated 59m ago"],
  ["2026-11-21T10:00:00Z", "updated 1h ago"],
  ["2026-11-21T11:00:00Z", "updated 2h ago"],
  ["2026-11-22T08:59:59Z", "updated 23h ago"],
  ["2026-11-22T09:00:00Z", "updated 1d ago"],
  ["2026-11-25T09:00:00Z", "updated 4d ago"],
  ["2026-11-21T08:00:00Z", "updated just now"],
])("formatAsOf at %s reads %s", (now, expected) => {
  expect(formatAsOf(at, now)).toBe(expected);
});

type MemberShell = Pick<
  OrchestrationV2ThreadShell,
  "id" | "latestUserMessageAt" | "latestUserAuthoredMessageAt"
>;

function shell(id: string, userAt: string | null, authoredAt?: string | null): MemberShell {
  const toUtc = (iso: string | null) => (iso === null ? null : DateTime.makeUnsafe(iso));
  return {
    id: t(id),
    latestUserMessageAt: toUtc(userAt),
    ...(authoredAt === undefined ? {} : { latestUserAuthoredMessageAt: toUtc(authoredAt) }),
  };
}

it("member activity covers the orchestrator and part threads of open initiatives only", () => {
  const state = live({
    initiatives: [
      initiative({
        orchestratorThreadId: t("lead"),
        parts: [part("p1", ["part-a"]), part("p2", ["part-b"])],
      }),
      initiative({ slug: "old", closed: true, orchestratorThreadId: t("closed-lead") }),
    ],
    children: [child({ threadId: t("child-only") })],
  });
  const activity = initiativeMemberActivity(state, [
    shell("lead", "2026-11-20T10:00:00.000Z", "2026-11-20T10:00:00.000Z"),
    shell("part-a", "2026-11-19T10:00:00.000Z", "2026-11-19T10:00:00.000Z"),
    shell("closed-lead", "2026-11-21T08:00:00.000Z", "2026-11-21T08:00:00.000Z"),
    shell("child-only", "2026-11-21T08:00:00.000Z", "2026-11-21T08:00:00.000Z"),
    shell("stranger", "2026-11-21T08:00:00.000Z", "2026-11-21T08:00:00.000Z"),
  ]);
  // part-b is named but has no shell in the client, so it has no entry.
  expect([...activity]).toStrictEqual([
    [t("lead"), "2026-11-20T10:00:00.000Z"],
    [t("part-a"), "2026-11-19T10:00:00.000Z"],
  ]);
});

it.each([
  [
    "prefers the person-authored time over a newer wake",
    shell("lead", "2026-11-21T08:00:00.000Z", "2026-11-18T08:00:00.000Z"),
    "2026-11-18T08:00:00.000Z",
  ],
  [
    "falls back to the user-message time when the server sends no authored time",
    shell("lead", "2026-11-21T08:00:00.000Z"),
    "2026-11-21T08:00:00.000Z",
  ],
  [
    "keeps an authored time of none rather than counting wakes",
    shell("lead", "2026-11-21T08:00:00.000Z", null),
    null,
  ],
  ["reads none when the thread has no user message at all", shell("lead", null), null],
] as const)("member activity %s", (_name, thread, expected) => {
  const state = live({ initiatives: [initiative({ orchestratorThreadId: t("lead") })] });
  expect(initiativeMemberActivity(state, [thread]).get(t("lead"))).toBe(expected);
});

it("member activity is empty without live state", () => {
  expect(initiativeMemberActivity(null, [shell("lead", "2026-11-21T08:00:00.000Z")]).size).toBe(0);
});

it.each([
  ["no environments are known", [], false],
  ["the only online environment is still loading", [["online", "loading", false]], true],
  [
    "every online environment is loading and an offline one never answered",
    [
      ["online", "loading", false],
      ["online", "loading", false],
      ["offline", "loading", false],
    ],
    true,
  ],
  [
    "one of two online environments has answered",
    [
      ["online", "loading", false],
      ["online", "ready", true],
    ],
    false,
  ],
  [
    "an online environment failed while the other still loads",
    [
      ["online", "loading", false],
      ["online", "failed", false],
    ],
    false,
  ],
  [
    "an offline environment still has its last snapshot",
    [
      ["online", "loading", false],
      ["offline", "ready", true],
    ],
    false,
  ],
  [
    "only offline environments that never answered are known",
    [["offline", "loading", false]],
    false,
  ],
] as const)("the Board loading state when %s", (_name, environments, expected) => {
  expect(
    boardIsLoading(
      environments.map(([connection, status, hasState]) => ({
        online: connection === "online",
        status,
        state: hasState ? live() : null,
      })),
    ),
  ).toBe(expected);
});
