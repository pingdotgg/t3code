import {
  EnvironmentId,
  PluginCardError,
  PluginCardId,
  type PluginBoardEdit,
  type PluginBoardState,
  type PluginClosedInitiative,
  type PluginLiveState,
  type PluginInitiativeBoard,
  type PluginInitiativeCost,
  type PluginInitiativeDecision,
  type PluginInitiativeGate,
  type PluginInitiativePart,
  type PluginInitiativePhase,
  type PluginInitiativeWave,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { boardSearchFromUrl } from "../boardSearch";
import { PART_STATUS_LOOK } from "./boardLook";
import type { BoardCard, BoardLaneCard } from "./boardList.logic";
import {
  BOARD_COLUMNS,
  boardCardActions,
  boardDropAction,
  boardEditInput,
  boardEnvironmentInputs,
  boardMoveFailure,
  boardMoveInput,
  boardNotices,
  boardProjectOptions,
  boardTarget,
  closeDialogTarget,
  dispatchMissing,
  pairHealth,
  reviewCards,
  reviewCloseKind,
  failedCheckCount,
  failedPhase,
  formatCost,
  headlineWithoutDecisions,
  mergeRequestLabel,
  minutesUntil,
  optionsPrimaryLast,
  partTitle,
  phaseNameWithoutNumber,
  type PhaseSummary,
  phaseSummary,
  previousWave,
  primaryOptionKey,
  runningParts,
  settledFill,
  type SpendView,
  spendView,
} from "./board.logic";

describe("boardTarget", () => {
  const alpha = EnvironmentId.make("alpha");
  const beta = EnvironmentId.make("beta");
  const checkout = { environmentId: alpha, slug: "checkout-retries" };
  const otherCheckout = { environmentId: beta, slug: "checkout-retries" };
  const billing = { environmentId: beta, slug: "billing" };
  const selected = { kind: "initiative", ...checkout };
  const choose = { kind: "choose" };
  const list = { kind: "list" };

  it.each([
    [
      "prefers the explicit environment over an open match elsewhere",
      checkout,
      [otherCheckout],
      [beta, alpha],
      selected,
    ],
    [
      "opens an explicit connected target absent from the open list",
      checkout,
      [],
      [alpha],
      selected,
    ],
    [
      "reports disconnection even when another environment has the slug",
      checkout,
      [otherCheckout],
      [beta],
      { kind: "disconnected", ...checkout },
    ],
    [
      "reports disconnection with no connected environments",
      checkout,
      [],
      [],
      { kind: "disconnected", ...checkout },
    ],
    [
      "finds the sole slug match among unrelated open initiatives",
      { slug: "checkout-retries" },
      [billing, checkout],
      [beta, alpha],
      selected,
    ],
    [
      "resolves the sole open slug match independently of connected fallback",
      { slug: "checkout-retries" },
      [checkout],
      [beta],
      selected,
    ],
    [
      "asks for a choice when a slug is open in two environments",
      { slug: "checkout-retries" },
      [checkout, otherCheckout],
      [alpha, beta],
      choose,
    ],
    [
      "opens a closed initiative through the sole connected environment",
      { slug: "checkout-retries" },
      [billing],
      [beta],
      { kind: "initiative", ...otherCheckout },
    ],
    [
      "asks for a choice when no slug matches and two environments are connected",
      { slug: "checkout-retries" },
      [billing],
      [beta, alpha],
      choose,
    ],
    [
      "asks for a choice when no slug matches and nothing is connected",
      { slug: "checkout-retries" },
      [],
      [],
      choose,
    ],
    ["shows the list for a bare URL with one open initiative", {}, [checkout], [alpha], list],
    ["shows the list for a bare URL when nothing is open", {}, [], [alpha], list],
    [
      "shows the list for a bare URL with several open initiatives",
      {},
      [checkout, billing],
      [alpha, beta],
      list,
    ],
    ["shows the list for a bare URL with nothing connected", {}, [], [], list],
    [
      "treats an environment without a slug as the list",
      { environmentId: beta },
      [checkout],
      [alpha, beta],
      list,
    ],
    [
      "treats an environment with an empty slug as the list",
      { environmentId: alpha, slug: "" },
      [checkout, billing],
      [alpha, beta],
      list,
    ],
    [
      "treats a malformed slug as the list",
      { environmentId: beta, slug: ["checkout-retries"] },
      [checkout],
      [alpha, beta],
      list,
    ],
    [
      "keeps the list for the review view and a project filter",
      { view: "review", project: "/home/dev/acme" },
      [checkout],
      [alpha],
      list,
    ],
    [
      "uses the slug-only path when the environment is malformed",
      { environmentId: {}, slug: "checkout-retries" },
      [checkout, otherCheckout],
      [alpha, beta],
      choose,
    ],
  ] as const)("%s", (_name, raw, open, connected, expected) => {
    expect(boardTarget(boardSearchFromUrl(raw), open, connected)).toStrictEqual(expected);
  });
});

describe("phaseSummary", () => {
  const prepare = { id: "prepare", name: "Prepare", state: "done", attempt: 1 } as const;
  const build = { id: "build", name: "Build", state: "running", attempt: 1 } as const;
  const failed = { ...build, state: "failed", attempt: 2 } as const;
  const check = { id: "check", name: "Check", state: "pending", attempt: null } as const;
  const publish = { id: "publish", name: "Publish", state: "stale", attempt: null } as const;
  const built = { ...build, state: "done" } as const;

  it.each([
    [
      "reports zero counts and no selections for an empty list",
      [],
      { done: 0, total: 0, current: null, next: null, attempt: null },
    ],
    [
      "reports all phases done and no current or next phase",
      [prepare, { ...check, state: "done" }],
      { done: 2, total: 2, current: null, next: null, attempt: 1 },
    ],
    [
      "indexes a running phase from one and picks the first pending phase after it",
      [prepare, build, check, publish],
      { done: 1, total: 4, current: { index: 2, phase: build }, next: check, attempt: 1 },
    ],
    [
      "picks the running phase over an earlier failed one and a stale phase before a pending one",
      [prepare, failed, build, publish, check],
      { done: 1, total: 5, current: { index: 3, phase: build }, next: publish, attempt: 2 },
    ],
    [
      "names the running phase 3 when the phases are failed, done and running",
      [failed, prepare, build],
      { done: 1, total: 3, current: { index: 3, phase: build }, next: null, attempt: 2 },
    ],
    [
      "falls back to the failed phase when no phase is running",
      [prepare, failed, check],
      { done: 1, total: 3, current: { index: 2, phase: failed }, next: check, attempt: 2 },
    ],
    [
      "keeps the first running phase when a later phase failed",
      [build, failed, check],
      { done: 0, total: 3, current: { index: 1, phase: build }, next: check, attempt: 2 },
    ],
    [
      "skips a stale phase before the last done phase",
      [prepare, publish, built, check],
      { done: 2, total: 4, current: null, next: check, attempt: 1 },
    ],
    [
      "starts at the first stale phase with no current or done phase",
      [publish, check],
      { done: 0, total: 2, current: null, next: publish, attempt: null },
    ],
    [
      "never wraps to an eligible phase before current",
      [check, build, prepare],
      { done: 1, total: 3, current: { index: 2, phase: build }, next: null, attempt: 1 },
    ],
    [
      "uses current as the start even when a done phase comes later",
      [build, check, prepare],
      { done: 1, total: 3, current: { index: 1, phase: build }, next: check, attempt: 1 },
    ],
    [
      "does not wrap when the last done phase ends the list",
      [check, prepare],
      { done: 1, total: 2, current: null, next: null, attempt: 1 },
    ],
    [
      "keeps an attempt of zero",
      [{ ...check, attempt: 0 }],
      { done: 0, total: 1, current: null, next: { ...check, attempt: 0 }, attempt: 0 },
    ],
    [
      "keeps the highest negative attempt when no nonnegative attempt is set",
      [{ ...prepare, attempt: -2 }, { ...check, attempt: -1 }, publish],
      { done: 1, total: 3, current: null, next: { ...check, attempt: -1 }, attempt: -1 },
    ],
  ] as const satisfies ReadonlyArray<
    readonly [string, ReadonlyArray<PluginInitiativePhase>, PhaseSummary]
  >)("%s", (_name, phases, expected) => {
    expect(phaseSummary(phases)).toStrictEqual(expected);
  });
});

describe("failedPhase", () => {
  const prepare = { id: "prepare", name: "Prepare", state: "done", attempt: 1 } as const;
  const build = { id: "build", name: "Build", state: "running", attempt: 1 } as const;
  const failed = { ...build, id: "lint", name: "Lint", state: "failed", attempt: 2 } as const;

  it("reports the first failed phase even when a later phase is current", () => {
    expect(failedPhase([failed, prepare, build])).toStrictEqual({ index: 1, phase: failed });
    expect(phaseSummary([failed, prepare, build]).current?.index).toBe(3);
  });

  it("reports nothing when no phase failed", () => {
    expect(failedPhase([prepare, build])).toBeNull();
    expect(failedPhase([])).toBeNull();
  });
});

describe("phaseNameWithoutNumber", () => {
  it.each([
    ["drops the number and an em dash", "Phase 1 — Schema", 1, "Schema"],
    ["drops the number and a hyphen", "Phase 3 - Watcher", 3, "Watcher"],
    ["drops the number and a colon", "phase 2: Parser", 2, "Parser"],
    ["drops the number alone", "Phase 4", 4, ""],
    ["keeps a different number", "Phase 2 — Parser", 1, "Phase 2 — Parser"],
    ["keeps a longer number sharing its first digit", "Phase 12 — Docs", 1, "Phase 12 — Docs"],
    ["keeps a name that merely mentions the number later", "Schema, phase 1", 1, "Schema, phase 1"],
    ["keeps a name without a number", "Schema", 1, "Schema"],
  ] as const)("%s", (_name, name, index, expected) => {
    expect(phaseNameWithoutNumber(name, index)).toBe(expected);
  });
});

describe("formatCost", () => {
  it.each([
    ["formats exact positive cost as dollars and cents", 1234.5, "exact", "$1,234.50"],
    ["prefixes estimated cost", 12, "estimated", "~$12.00"],
    ["suffixes incomplete cost", 12, "incomplete", "$12.00+"],
    ["hides unknown cost even with a numeric amount", 12, "unknown", null],
    ["hides a missing amount even when estimated", null, "estimated", null],
    ["hides zero", 0, "exact", null],
    ["hides negative cost", -1, "incomplete", null],
    ["keeps a positive cost that rounds down to zero", 0.001, "exact", "$0.00"],
  ] as const satisfies ReadonlyArray<
    readonly [string, number | null, PluginInitiativeCost["state"], string | null]
  >)("%s", (_name, usd, state, expected) => {
    expect(formatCost({ usd, state })).toBe(expected);
  });
});

describe("spendView", () => {
  it.each([
    [
      "shows exact zero and an empty bar",
      0,
      "exact",
      100,
      { value: "$0.00", ceiling: "$100.00", fill: 0, tone: null },
    ],
    [
      "prefixes estimated zero",
      0,
      "estimated",
      null,
      { value: "~$0.00", ceiling: null, fill: null, tone: null },
    ],
    [
      "suffixes incomplete zero",
      0,
      "incomplete",
      null,
      { value: "$0.00+", ceiling: null, fill: null, tone: null },
    ],
    [
      "fills estimated spend without a warning below 80%",
      79.5,
      "estimated",
      100,
      { value: "~$79.50", ceiling: "$100.00", fill: 79.5, tone: null },
    ],
    [
      "warns on incomplete spend at exactly 80%",
      80,
      "incomplete",
      100,
      { value: "$80.00+", ceiling: "$100.00", fill: 80, tone: "warning" },
    ],
    [
      "keeps the warning above 80% and below 100%",
      99.5,
      "exact",
      100,
      { value: "$99.50", ceiling: "$100.00", fill: 99.5, tone: "warning" },
    ],
    [
      "errors at exactly 100%",
      100,
      "exact",
      100,
      { value: "$100.00", ceiling: "$100.00", fill: 100, tone: "error" },
    ],
    [
      "caps fill above 100% and keeps the error",
      101,
      "exact",
      100,
      { value: "$101.00", ceiling: "$100.00", fill: 100, tone: "error" },
    ],
    [
      "hides unknown spend despite an amount and a ceiling",
      100,
      "unknown",
      100,
      { value: null, ceiling: "$100.00", fill: null, tone: null },
    ],
    [
      "hides missing spend while retaining its ceiling",
      null,
      "incomplete",
      100,
      { value: null, ceiling: "$100.00", fill: null, tone: null },
    ],
    [
      "shows positive spend without a ceiling",
      5,
      "exact",
      null,
      { value: "$5.00", ceiling: null, fill: null, tone: null },
    ],
    [
      "formats a zero ceiling without filling the bar",
      5,
      "exact",
      0,
      { value: "$5.00", ceiling: "$0.00", fill: null, tone: null },
    ],
    [
      "formats a negative ceiling without filling the bar",
      5,
      "exact",
      -20,
      { value: "$5.00", ceiling: "-$20.00", fill: null, tone: null },
    ],
    [
      "uses the ceiling as denominator and keeps fractional fill",
      1,
      "exact",
      8,
      { value: "$1.00", ceiling: "$8.00", fill: 12.5, tone: null },
    ],
    [
      "formats a negative amount and preserves its ratio",
      -2,
      "exact",
      8,
      { value: "-$2.00", ceiling: "$8.00", fill: -25, tone: null },
    ],
  ] as const satisfies ReadonlyArray<
    readonly [string, number | null, PluginInitiativeCost["state"], number | null, SpendView]
  >)("%s", (_name, usd, state, ceilingUsd, expected) => {
    expect(spendView({ usd, state, ceilingUsd })).toStrictEqual(expected);
  });
});

describe("primaryOptionKey", () => {
  const narrow = { key: "narrow", label: "Narrow", recommended: false };
  const broad = { key: "broad", label: "Broad", recommended: false };
  const recommended = { ...broad, recommended: true };

  it.each([
    ["prefers a recommended option over a valid default", [narrow, recommended], "narrow", "broad"],
    ["keeps a recommendation even with no default", [recommended], null, "broad"],
    [
      "keeps the first of multiple recommendations",
      [recommended, { ...narrow, recommended: true }],
      "narrow",
      "broad",
    ],
    ["finds a valid default without a recommendation", [narrow, broad], "broad", "broad"],
    ["rejects a default key that matches no option", [narrow], "missing", null],
    ["returns null with neither a recommendation nor a default", [narrow], null, null],
    ["rejects a default when there are no options", [], "broad", null],
    ["honors a matching empty-string default key", [{ ...narrow, key: "" }], "", ""],
  ] as const)("%s", (_name, options, defaultKey, expected) => {
    const decision: PluginInitiativeDecision = {
      cardId: PluginCardId.make("dispatch.decision:alpha"),
      decisionId: "alpha",
      kind: "scope",
      question: "Which scope?",
      part: "part-a",
      options,
      defaultKey,
      applyAfter: null,
      protection: null,
      needsPerson: false,
      raisedAt: "2026-11-21T09:00:00Z",
    };
    expect(primaryOptionKey(decision)).toBe(expected);
  });
});

describe("optionsPrimaryLast", () => {
  const keep = { key: "keep", label: "Keep", recommended: false };
  const skip = { key: "skip", label: "Skip", recommended: false };
  const pause = { key: "pause", label: "Pause", recommended: false };
  const decision = (options: PluginInitiativeDecision["options"], defaultKey: string | null) => ({
    cardId: PluginCardId.make("dispatch.decision:alpha"),
    decisionId: "alpha",
    kind: "scope",
    question: "Which scope?",
    part: "part-a",
    options,
    defaultKey,
    applyAfter: null,
    protection: null,
    needsPerson: false,
    raisedAt: "2026-11-21T09:00:00Z",
  });

  it.each([
    [
      "moves a leading recommended option to the end",
      [{ ...keep, recommended: true }, skip, pause],
      null,
      ["skip", "pause", "keep"],
    ],
    [
      "leaves a trailing recommended option in place",
      [skip, pause, { ...keep, recommended: true }],
      null,
      ["skip", "pause", "keep"],
    ],
    [
      "moves a default with no recommendation to the end",
      [keep, skip, pause],
      "keep",
      ["skip", "pause", "keep"],
    ],
    [
      "keeps the given order when nothing is primary",
      [keep, skip, pause],
      null,
      ["keep", "skip", "pause"],
    ],
  ] as const)("%s", (_name, options, defaultKey, expected) => {
    expect(optionsPrimaryLast(decision(options, defaultKey)).map(({ key }) => key)).toStrictEqual(
      expected,
    );
  });
});

it.each([
  ["clamps a past time to zero", "2026-11-21T08:57:59Z", 0],
  ["returns zero at the reference time", "2026-11-21T09:00:00Z", 0],
  ["rounds one second up to one minute", "2026-11-21T09:00:01Z", 1],
  ["keeps an exact minute whole", "2026-11-21T09:01:00Z", 1],
  ["rounds 61 seconds up to two minutes", "2026-11-21T09:01:01Z", 2],
  ["returns zero when the deadline cannot be parsed", "", 0],
] as const)("minutesUntil %s", (_name, deadline, expected) => {
  expect(minutesUntil(deadline, "2026-11-21T09:00:00Z")).toBe(expected);
});

it.each([
  ["counts zero for a null gate", null, 0],
  ["counts zero for an empty failed gate", { state: "failed", at: null, checks: [] }, 0],
  [
    "counts only failed checks independently of the gate state",
    {
      state: "running",
      at: null,
      checks: [
        { id: "lint", state: "fail", summary: "" },
        { id: "build", state: "pass", summary: "" },
        { id: "test", state: "fail", summary: "" },
        { id: "format", state: "skipped", summary: "" },
        { id: "types", state: "stale", summary: "" },
        { id: "review", state: "running", summary: "" },
        { id: "package", state: "pending", summary: "" },
      ],
    },
    2,
  ],
] as const satisfies ReadonlyArray<readonly [string, PluginInitiativeGate | null, number]>)(
  "failedCheckCount %s",
  (_name, gate, expected) => {
    expect(failedCheckCount(gate)).toBe(expected);
  },
);

it.each([
  ["has no fill for a zero total", 0, 0, null],
  ["shows zero fill when none are settled", 0, 4, 0],
  ["calculates percentage from the counts", 1, 8, 12.5],
  ["reaches 100% when all are settled", 4, 4, 100],
] as const)("settledFill %s", (_name, settled, total, expected) => {
  expect(settledFill({ settled, total })).toBe(expected);
});

it.each([
  ["prefers a number over the ref", 12, "acme/app!12", "!12"],
  ["uses a number of zero when present", 0, "acme/app!12", "!0"],
  ["falls back to the ref without a number", null, "acme/app!12", "acme/app!12"],
] as const)("mergeRequestLabel %s", (_name, number, ref, expected) => {
  expect(mergeRequestLabel({ number, ref, url: null })).toBe(expected);
});

describe("board wave helpers", () => {
  function part(
    id: string,
    title: string,
    wave: number,
    status: PluginInitiativePart["status"],
  ): PluginInitiativePart {
    return {
      id,
      title,
      wave,
      status,
      phases: [],
      gate: null,
      branch: null,
      mergeRequest: null,
      cost: { usd: null, state: "unknown" },
      startedAt: null,
      lastEventAt: null,
    };
  }

  function wave(number: number, parts: ReadonlyArray<PluginInitiativePart>): PluginInitiativeWave {
    return {
      number,
      name: "Checkout",
      moreParts: 0,
      state: "active",
      partsSettled: 0,
      partsTotal: parts.length,
      parts,
    };
  }

  const gating = part("part-c", "", 1, "gating");
  const running = part("part-a", "Retry checkout", 3, "running");
  const later = part("part-b", "Check checkout", 3, "gating");
  const firstWave = wave(1, [part("part-d", "Plan checkout", 1, "planned"), gating]);
  const thirdWave = wave(3, [running, part("part-e", "Merge checkout", 3, "gate-pass"), later]);
  const board: PluginInitiativeBoard = {
    slug: "checkout-retries",
    title: null,
    closed: false,
    startedAt: null,
    asOf: "2026-11-21T09:00:00Z",
    headline: { kind: "waiting", nextPart: null },
    parts: { settled: 1, total: 5 },
    spend: { usd: null, state: "unknown", ceilingUsd: null },
    currentWave: 3,
    waves: [firstWave, thirdWave],
    needsYou: [],
  };

  it.each([
    ["finds a named part in the first wave", "part-d", "Plan checkout"],
    ["finds a named part beyond the first wave", "part-a", "Retry checkout"],
    ["falls back to the id for an empty title", "part-c", "part-c"],
    ["falls back to the id for an absent part", "part-f", "part-f"],
  ] as const)("partTitle %s", (_name, id, expected) => {
    expect(partTitle(board, id)).toBe(expected);
  });

  it.each([
    ["has no predecessor for the first wave", 1, null],
    ["looks up the predecessor by wave number", 4, thirdWave],
    ["returns null for a gap between wave numbers", 3, null],
  ] as const)("previousWave %s", (_name, number, expected) => {
    expect(previousWave(board, number)).toBe(expected);
  });

  it.each([
    [
      "keeps running and gating parts in wave and list order",
      [firstWave, thirdWave],
      [gating, running, later],
    ],
    ["returns an empty list when there are no waves", [], []],
  ] as const)("runningParts %s", (_name, waves, expected) => {
    expect(runningParts({ ...board, waves })).toStrictEqual(expected);
  });

  describe("headlineWithoutDecisions", () => {
    const planned = part("part-p", "Plan", 3, "planned");
    const failed = part("part-f", "Fail", 3, "gate-fail");

    it.each([
      [
        "prefers a failing gate over a running gate",
        [wave(1, [gating, failed])],
        { kind: "failing", part: "part-f", failedChecks: 0 },
      ],
      [
        "ignores a failing gate in a later wave",
        [wave(1, [gating]), wave(4, [part("part-l", "Late", 4, "gate-fail")])],
        { kind: "gating", part: "part-c" },
      ],
      [
        "reports the running part with the next queued one",
        [wave(3, [running, part("part-q", "Queue", 3, "queued")])],
        { kind: "running", part: "part-a", phase: null, nextPart: "part-q" },
      ],
      [
        "names the running phase when an earlier phase failed",
        [
          wave(3, [
            {
              ...running,
              phases: [
                { id: "1", name: "Schema", state: "failed", attempt: 2 },
                { id: "2", name: "Parser", state: "done", attempt: null },
                { id: "3", name: "Watcher", state: "running", attempt: null },
              ],
            },
          ]),
        ],
        { kind: "running", part: "part-a", phase: { index: 3, total: 3 }, nextPart: null },
      ],
      [
        "reports done when every part is settled",
        [wave(3, [part("part-m", "M", 3, "merged"), part("part-g", "G", 3, "gate-pass")])],
        { kind: "done" },
      ],
      [
        "waits on the first unstarted part at or after the current wave",
        [wave(1, [part("part-o", "Old", 1, "planned")]), wave(3, [planned])],
        { kind: "waiting", nextPart: "part-p" },
      ],
      [
        "waits without a next part when there are no parts",
        [],
        { kind: "waiting", nextPart: null },
      ],
    ] as const)("%s", (_name, waves, expected) => {
      expect(headlineWithoutDecisions({ ...board, waves })).toStrictEqual(expected);
    });
  });
});

it("gives every part status its own icon so no status relies on colour alone", () => {
  const icons = Object.values(PART_STATUS_LOOK).map(({ icon }) => icon);
  expect(new Set(icons).size).toBe(icons.length);
});

const envA = EnvironmentId.make("env-a");

function boardCard(overrides: Partial<BoardCard> = {}): BoardCard {
  return {
    key: "env-a:checkout",
    environmentId: envA,
    slug: "checkout",
    title: "Checkout retries",
    section: "next",
    column: "next",
    activityAt: "2026-11-20T09:00:00Z",
    partsMerged: 1,
    partsTotal: 3,
    partsFailing: 0,
    waitingDecisions: 0,
    running: 0,
    pairState: null,
    pairFlags: [],
    checkout: "/home/dev/acme/.worktrees/checkout",
    repoRoots: ["/home/dev/acme"],
    closed: null,
    interactive: true,
    ...overrides,
  };
}

const closedRecord: PluginClosedInitiative = {
  slug: "checkout",
  title: "Checkout retries",
  outcome: "verified",
  closedAt: "2026-11-20T09:00:00Z",
  note: "Shipped",
  repoRoots: [],
};

function laneCard(overrides: Partial<BoardLaneCard> = {}): BoardLaneCard {
  return {
    environmentId: envA,
    environmentLabel: "Alpha",
    online: true,
    slug: "checkout",
    title: "Checkout retries",
    lane: "next",
    index: 0,
    orchestratorThreadId: null,
    merged: 1,
    total: 3,
    activityAt: null,
    movedItselfFrom: null,
    closedAt: null,
    outcome: null,
    run: null,
    waitingDecisions: 0,
    initiativeSpendUsd: null,
    checkout: null,
    repoRoots: [],
    ...overrides,
  };
}

const emptyLanes = { parked: [], later: [], next: [], now: [], done: [] };

describe("boardDropAction on a section", () => {
  it("lists the four columns in shelf order", () => {
    expect(BOARD_COLUMNS).toStrictEqual(["now", "next", "later", "parked"]);
  });

  it.each([
    ["now", { kind: "move", column: "now" }],
    ["later", { kind: "move", column: "later" }],
    ["parked", { kind: "move", column: "parked" }],
    ["done", { kind: "close", closeKind: "done" }],
    ["dropped", { kind: "close", closeKind: "dropped" }],
    ["next", null],
    ["quiet", null],
  ] as const)("dropping a Next card on %s asks for %j", (section, expected) => {
    expect(boardDropAction(boardCard(), section)).toStrictEqual(expected);
  });

  it("moves a Later card to another column but not onto its own", () => {
    const later = boardCard({ section: "later", column: "later" });
    expect(boardDropAction(later, "later")).toBeNull();
    expect(boardDropAction(later, "now")).toStrictEqual({ kind: "move", column: "now" });
  });

  it.each(["now", "next", "later", "parked", "done", "dropped"] as const)(
    "ignores a closed card dropped on %s",
    (section) => {
      const closed = boardCard({ section: "done", column: null, closed: closedRecord });
      expect(boardDropAction(closed, section)).toBeNull();
    },
  );
});

describe("boardDropAction", () => {
  it.each(["parked", "later", "next", "now"] as const)(
    "asks to hold a %s card in Done and close it without any edit",
    (lane) => {
      expect(
        boardDropAction(laneCard({ lane }), { lane: "done", index: 0 }, emptyLanes),
      ).toStrictEqual({ kind: "close", holdInDone: true });
    },
  );

  it.each(["parked", "later", "next", "now"] as const)(
    "moves an open card to index zero of an empty %s lane",
    (lane) => {
      expect(
        boardDropAction(
          laneCard({ lane: lane === "now" ? "next" : "now" }),
          { lane, index: 0 },
          emptyLanes,
        ),
      ).toStrictEqual({ kind: "move", edit: { kind: "move", slug: "checkout", lane, index: 0 } });
    },
  );

  it.each(["parked", "later", "next", "now", "done"] as const)(
    "ignores a Done card dropped on %s",
    (lane) => {
      const card = laneCard({ lane: "done" });
      expect(boardDropAction(card, { lane, index: 0 }, emptyLanes)).toStrictEqual({ kind: "none" });
    },
  );

  it.each(["now", "done"] as const)("ignores an offline card dropped on %s", (lane) => {
    const card = laneCard({ online: false });
    expect(boardDropAction(card, { lane, index: 0 }, emptyLanes)).toStrictEqual({ kind: "none" });
  });

  it.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "ignores the invalid target index %s",
    (index) => {
      expect(boardDropAction(laneCard(), { lane: "now", index }, emptyLanes)).toStrictEqual({
        kind: "none",
      });
    },
  );

  it.each([
    [0, 0],
    [1, 1],
    [2, 1],
    [3, 2],
    [4, 2],
    [5, 2],
    [Number.MAX_SAFE_INTEGER, 2],
  ])("translates mixed-lane display index %s to machine index %s", (displayIndex, index) => {
    const other = EnvironmentId.make("env-b");
    const lanes = {
      ...emptyLanes,
      now: [
        laneCard({ lane: "now", slug: "first" }),
        laneCard({ lane: "now", slug: "checkout", environmentId: other }),
        laneCard({ lane: "now", slug: "last", index: 1 }),
        laneCard({ lane: "now", slug: "elsewhere", index: 1, environmentId: other }),
      ],
    };

    expect(boardDropAction(laneCard(), { lane: "now", index: displayIndex }, lanes)).toStrictEqual({
      kind: "move",
      edit: { kind: "move", slug: "checkout", lane: "now", index },
    });
  });

  const first = laneCard({ slug: "first" });
  const other = laneCard({ environmentId: EnvironmentId.make("env-b") });
  const middle = laneCard({ index: 1 });
  const last = laneCard({ slug: "last", index: 2 });
  const mixed = { ...emptyLanes, next: [first, other, middle, last] };

  it("ignores the same position and an adjacent position occupied only by another machine", () => {
    expect(boardDropAction(middle, { lane: "next", index: 2 }, mixed)).toStrictEqual({
      kind: "none",
    });
    expect(boardDropAction(middle, { lane: "next", index: 1 }, mixed)).toStrictEqual({
      kind: "none",
    });
    expect(boardDropAction(middle, { lane: "next", index: 1 }, emptyLanes)).toStrictEqual({
      kind: "none",
    });
  });

  it("moves up and down within the original lane with the index measured after removing the source", () => {
    expect(boardDropAction(middle, { lane: "next", index: 0 }, mixed)).toStrictEqual({
      kind: "move",
      edit: { kind: "move", slug: "checkout", lane: "next", index: 0 },
    });
    expect(boardDropAction(first, { lane: "next", index: 3 }, mixed)).toStrictEqual({
      kind: "move",
      edit: { kind: "move", slug: "first", lane: "next", index: 2 },
    });
  });

  it("inserts before a visible card without treating an omitted slot as empty", () => {
    const lanes = { ...emptyLanes, now: [laneCard({ lane: "now", slug: "visible", index: 2 })] };
    expect(boardDropAction(laneCard(), { lane: "now", index: 0 }, lanes)).toStrictEqual({
      kind: "move",
      edit: { kind: "move", slug: "checkout", lane: "now", index: 2 },
    });
  });
});

describe("pairHealth", () => {
  it.each([
    [null, [], null],
    ["closed", ["heartbeat-late-12m"], null],
    ["closing", ["pair-degraded-watch-missing"], "closing"],
    ["degraded", [], "degraded"],
    ["running", ["pair-degraded-arm-missing"], "degraded"],
    ["maintenance", [], "maintenance"],
    ["maintenance", ["heartbeat-late-3m"], "maintenance"],
    ["running", ["heartbeat-late-7m"], "late"],
    ["running", ["needs-person"], "healthy"],
    ["running", [], "healthy"],
  ] as const)("a %s pair with flags %j reads %s", (state, flags, expected) => {
    expect(pairHealth(state, flags)).toBe(expected);
  });
});

describe("boardCardActions", () => {
  const board: PluginBoardState = { revision: 4, placements: [], quietAfterDays: 7 };
  const allowed = { card: boardCard(), board, canMove: true, canClose: true };

  it("allows both on an online open card with a readable board and permission", () => {
    expect(boardCardActions(allowed)).toStrictEqual({ move: true, close: true });
  });

  it.each([
    ["the environment is offline", { card: boardCard({ interactive: false }) }],
    ["the card is closed", { card: boardCard({ closed: closedRecord }) }],
    ["the server sends no board state", { board: undefined }],
    ["the placement file is unreadable", { board: { ...board, unreadable: "bad JSON" } }],
  ] as const)("denies both when %s", (_name, override) => {
    expect(boardCardActions({ ...allowed, ...override })).toStrictEqual({
      move: false,
      close: false,
    });
  });

  it("follows each command's own permission", () => {
    expect(boardCardActions({ ...allowed, canMove: false })).toStrictEqual({
      move: false,
      close: true,
    });
    expect(boardCardActions({ ...allowed, canClose: false })).toStrictEqual({
      move: true,
      close: false,
    });
  });
});

describe("closeDialogTarget", () => {
  it("carries the card's checkout, title and the label it was given", () => {
    expect(closeDialogTarget(boardCard(), "done", "Laptop", true)).toStrictEqual({
      environmentLabel: "Laptop",
      slug: "checkout",
      title: "Checkout retries",
      kind: "done",
      suggested: null,
      checkout: "/home/dev/acme/.worktrees/checkout",
      pairOpen: false,
      interactive: true,
    });
  });

  it("suggests Dropped for a quiet card with nothing merged", () => {
    const quiet = boardCard({ section: "quiet", partsMerged: 0, partsTotal: 3 });
    expect(closeDialogTarget(quiet, "dropped", null, true).suggested).toBe("dropped");
  });

  it("suggests Unverified for a quiet card with some parts merged", () => {
    const quiet = boardCard({ section: "quiet", partsMerged: 1, partsTotal: 3 });
    expect(closeDialogTarget(quiet, "done", null, true).suggested).toBe("unverified");
  });

  it("suggests Unverified once every part merged", () => {
    const merged = boardCard({ partsMerged: 3, partsTotal: 3 });
    expect(closeDialogTarget(merged, "done", null, true).suggested).toBe("unverified");
  });

  it.each([
    ["running", true],
    ["degraded", true],
    ["maintenance", true],
    ["closing", false],
    ["closed", false],
    [null, false],
  ] as const)("treats a %s pair as open=%s", (pairState, expected) => {
    expect(closeDialogTarget(boardCard({ pairState }), "dropped", null, false).pairOpen).toBe(
      expected,
    );
  });
});

describe("reviewCloseKind", () => {
  it.each([
    ["every part merged", { partsMerged: 2, partsTotal: 2 }, "done"],
    ["one part still open and quiet", { section: "quiet", partsMerged: 1, partsTotal: 2 }, "done"],
    ["no part merged and quiet", { section: "quiet", partsMerged: 0, partsTotal: 2 }, "dropped"],
    ["no parts at all and quiet", { section: "quiet", partsMerged: 0, partsTotal: 0 }, "dropped"],
    [
      "one part still open and not quiet",
      { section: "now", partsMerged: 1, partsTotal: 2 },
      "done",
    ],
    ["no parts at all and not quiet", { section: "next", partsMerged: 0, partsTotal: 0 }, "done"],
  ] as const)("closes toward %s as %s", (_name, parts, expected) => {
    expect(reviewCloseKind(boardCard(parts))).toBe(expected);
  });
});

describe("boardNotices", () => {
  const now = Date.parse("2026-11-21T09:30:00Z");
  const live = (overrides: Partial<PluginLiveState> = {}): PluginLiveState => ({
    asOf: "2026-11-21T09:00:00Z",
    initiatives: [],
    children: [],
    decisions: [],
    waitingThreadIds: [],
    ...overrides,
  });
  const readiness = (status: "ok" | "missing" | "incompatible" | "failed") =>
    ({
      checkedAt: "2026-11-21T09:00:00Z",
      dp: { status, path: null, version: null, minimumVersion: "1.0.0", detail: null },
      tmux: { available: true, version: null, reason: null },
      claude: { found: true, version: null },
      messaging: { usable: true, reason: null },
      steering: { available: true, reason: null },
    }) satisfies PluginLiveState["dispatch"];
  const failure = { at: "2026-11-21T09:29:00Z", detail: "dp exited 1" };

  it.each([
    ["17 minutes and 59 seconds", "2026-11-21T09:12:01Z", 17],
    ["exactly 18 minutes", "2026-11-21T09:12:00Z", 18],
    ["under a minute", "2026-11-21T09:29:30Z", 0],
    ["a read stamped after now", "2026-11-21T09:31:00Z", 0],
  ] as const)("counts whole minutes since the last read for %s", (_name, readAt, minutes) => {
    expect(
      boardNotices(
        [{ environmentId: envA, label: "Laptop", state: live({ readAt, readFailure: failure }) }],
        now,
      ),
    ).toStrictEqual([
      { kind: "read-failed", environmentId: envA, label: "Laptop", minutesAgo: minutes },
    ]);
  });

  it("reports a failed read with no last read time as unknown minutes", () => {
    expect(
      boardNotices(
        [{ environmentId: envA, label: "Laptop", state: live({ readFailure: failure }) }],
        now,
      ),
    ).toStrictEqual([
      { kind: "read-failed", environmentId: envA, label: "Laptop", minutesAgo: null },
    ]);
  });

  it("says nothing for a healthy read, a null failure or a missing state", () => {
    expect(
      boardNotices(
        [
          { environmentId: envA, label: "Laptop", state: live({ readAt: "2026-11-21T09:00:00Z" }) },
          { environmentId: envA, label: "Laptop", state: live({ readFailure: null }) },
          { environmentId: envA, label: "Laptop", state: null },
        ],
        now,
      ),
    ).toStrictEqual([]);
  });

  it("reports missing dispatch alone, without the read failure it causes", () => {
    const state = live({ dispatch: readiness("missing"), readFailure: failure });
    expect(dispatchMissing(state)).toBe(true);
    expect(boardNotices([{ environmentId: envA, label: "Laptop", state }], now)).toStrictEqual([
      { kind: "dispatch-missing", environmentId: envA, label: "Laptop" },
    ]);
  });

  it.each(["ok", "incompatible", "failed"] as const)(
    "does not call a %s dispatch missing",
    (status) => {
      expect(dispatchMissing(live({ dispatch: readiness(status) }))).toBe(false);
    },
  );

  it("reports an unreadable placement file with its reason", () => {
    const state = live({
      board: { revision: 0, placements: [], quietAfterDays: null, unreadable: "Unexpected token" },
    });
    expect(boardNotices([{ environmentId: envA, label: "Laptop", state }], now)).toStrictEqual([
      {
        kind: "board-unreadable",
        environmentId: envA,
        label: "Laptop",
        detail: "Unexpected token",
      },
    ]);
  });
});

describe("boardProjectOptions", () => {
  const projects = [
    { workspaceRoot: "/home/dev/web", title: "Web" },
    { workspaceRoot: "/home/dev/acme", title: "Acme" },
    { workspaceRoot: "/home/dev/acme", title: "Acme on the workspace" },
    { workspaceRoot: "/home/dev/idle", title: "Idle" },
    { workspaceRoot: "/home/dev/ac", title: "Prefix only" },
  ];
  const cards = [
    boardCard({ repoRoots: ["/home/dev/acme/.worktrees/checkout"] }),
    boardCard({ repoRoots: ["/home/dev/web"] }),
  ];

  it("lists each project holding a card's checkout once, sorted by title", () => {
    expect(boardProjectOptions(projects, cards, null)).toStrictEqual([
      { root: "/home/dev/acme", title: "Acme" },
      { root: "/home/dev/web", title: "Web" },
    ]);
  });

  it("lists nothing when no card has a checkout", () => {
    expect(boardProjectOptions(projects, [boardCard({ repoRoots: [] })], null)).toStrictEqual([]);
  });

  it("keeps the chosen project even when no card lies inside it", () => {
    expect(boardProjectOptions(projects, [], "/home/dev/idle")).toStrictEqual([
      { root: "/home/dev/idle", title: "Idle" },
    ]);
    expect(boardProjectOptions([], [], "/srv/gone")).toStrictEqual([
      { root: "/srv/gone", title: "/srv/gone" },
    ]);
  });
});

describe("reviewCards", () => {
  it("lists open cards only, longest idle first, unknown activity last, ties by title", () => {
    const cards = [
      boardCard({ key: "a", title: "Recent", activityAt: "2026-11-20T09:00:00Z" }),
      boardCard({ key: "b", title: "Unknown", activityAt: null }),
      boardCard({ key: "c", title: "Oldest", activityAt: "2026-10-01T09:00:00Z" }),
      boardCard({
        key: "d",
        title: "Closed",
        closed: closedRecord,
        activityAt: "2026-09-01T09:00:00Z",
      }),
      boardCard({ key: "e", title: "Beta", activityAt: "2026-11-01T09:00:00Z", section: "quiet" }),
      boardCard({ key: "f", title: "Alpha", activityAt: "2026-11-01T09:00:00Z" }),
    ];
    expect(reviewCards(cards).map(({ title }) => title)).toStrictEqual([
      "Oldest",
      "Alpha",
      "Beta",
      "Recent",
      "Unknown",
    ]);
  });
});

describe("boardEditInput", () => {
  it.each([
    [{ kind: "move", slug: "checkout", lane: "later", index: 2 }, 0],
    [{ kind: "add", slug: "checkout" }, 12],
    [{ kind: "remove", slug: "checkout" }, 13],
    [{ kind: "seen", slug: "checkout" }, 14],
  ] satisfies Array<[PluginBoardEdit, number]>)("wraps %j with revision %s", (edit, revision) => {
    expect(boardEditInput(edit, { revision, placements: [], quietAfterDays: null })).toStrictEqual({
      edit,
      expectedRevision: revision,
    });
  });

  it("asks for nothing when the environment sends no board state", () => {
    expect(boardEditInput({ kind: "add", slug: "checkout" }, undefined)).toBeNull();
  });
});

describe("boardMoveInput", () => {
  it("names the environment's current board revision", () => {
    const board: PluginBoardState = { revision: 12, placements: [], quietAfterDays: null };
    expect(boardMoveInput(boardCard(), "later", board)).toStrictEqual({
      slug: "checkout",
      column: "later",
      expectedRevision: 12,
    });
    expect(boardMoveInput(boardCard(), "now", { ...board, revision: 0 })).toStrictEqual({
      slug: "checkout",
      column: "now",
      expectedRevision: 0,
    });
  });

  it("asks for nothing when the server sends no board state", () => {
    expect(boardMoveInput(boardCard(), "later", undefined)).toBeNull();
  });
});

describe("boardMoveFailure", () => {
  it("reads a placement conflict as the board changing elsewhere", () => {
    expect(boardMoveFailure(new PluginCardError({ reason: "placement-conflict" }))).toStrictEqual({
      kind: "conflict",
    });
  });

  it("passes another refusal's message through", () => {
    expect(
      boardMoveFailure(new PluginCardError({ reason: "placement-unreadable", detail: "bad JSON" })),
    ).toStrictEqual({
      kind: "refused",
      message: "The board's saved placements could not be read. bad JSON",
    });
  });

  it.each([
    ["an interrupted call", null],
    ["a lost connection", new Error("socket closed")],
    ["a bare string", "timeout"],
  ])("cannot tell whether %s moved the card", (_name, error) => {
    expect(boardMoveFailure(error)).toStrictEqual({ kind: "unknown" });
  });
});

describe("boardEnvironmentInputs", () => {
  const ready: PluginLiveState = {
    asOf: "2026-11-21T09:00:00Z",
    initiatives: [],
    children: [],
    decisions: [],
    waitingThreadIds: [],
  };
  const missing: PluginLiveState = {
    ...ready,
    dispatch: {
      checkedAt: "2026-11-21T09:00:00Z",
      dp: { status: "missing", path: null, version: null, minimumVersion: "1.0.0", detail: null },
      tmux: { available: true, version: null, reason: null },
      claude: { found: true, version: null },
      messaging: { usable: true, reason: null },
      steering: { available: true, reason: null },
    },
  };
  const envB = EnvironmentId.make("env-b");
  const memberActivity = new Map();

  it("labels each environment, marks it online only when connected and drops dispatch-less state", () => {
    expect(
      boardEnvironmentInputs(
        [
          { environmentId: envA, state: ready, memberActivity },
          { environmentId: envB, state: missing, memberActivity },
        ],
        new Map([[envA, "Laptop"]]),
        [envB],
      ),
    ).toStrictEqual([
      { environmentId: envA, label: "Laptop", online: false, state: ready, memberActivity },
      { environmentId: envB, label: "env-b", online: true, state: null, memberActivity },
    ]);
  });
});
