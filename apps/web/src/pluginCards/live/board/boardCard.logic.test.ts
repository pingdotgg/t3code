import {
  EnvironmentId,
  ProviderDriverKind,
  type PluginAgentRun,
  type PluginBoardCard,
  type PluginLiveInitiative,
  type PluginRun,
  type PluginRunRoleState,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { AgentModelCatalog } from "../agentModels.logic";
import {
  boardCardAgentsLine,
  boardCardSpend,
  boardCardStatus,
  boardCardWaitsOnYou,
  type BoardCardSpend,
  type BoardCardStatus,
} from "./boardCard.logic";
import { buildBoardLanes, type BoardLaneCard } from "./boardList.logic";

const nowMs = 1796040000000;
const cutoff = 1795435200000;
const stateAt = "2026-11-29T12:00:00.000Z";
const environmentId = EnvironmentId.make("workstation");

function role(role: PluginRunRoleState["role"]): PluginRunRoleState {
  return {
    role,
    sessionId: null,
    threadId: null,
    incarnation: 0,
    incarnations: 0,
    threadIds: [],
    model: null,
    name: null,
    paneId: null,
    attachCommand: null,
  };
}

function pair(overrides: Partial<PluginRun> = {}): PluginRun {
  return {
    slug: "checkout",
    dir: "/work/checkout",
    state: "running",
    stateReason: null,
    stateAt,
    admission: "open",
    done: false,
    needsPersonCount: 0,
    flags: [],
    flagsAt: null,
    lastCheckIn: null,
    spend: { usd: 61, ceilingUsd: 150, state: "exact", asOf: null },
    roles: { driver: role("driver"), supervisor: role("supervisor") },
    messages: [],
    updatedAt: "2026-11-30T12:00:00.000Z",
    closedAt: null,
    ...overrides,
  };
}

function card(overrides: Partial<BoardLaneCard> = {}): BoardLaneCard {
  return {
    environmentId,
    environmentLabel: "Workstation",
    online: true,
    slug: "checkout",
    title: "Checkout retries",
    lane: "next",
    index: 0,
    orchestratorThreadId: null,
    merged: 0,
    total: 2,
    activityAt: null,
    movedItselfFrom: null,
    closedAt: null,
    outcome: null,
    run: null,
    waitingDecisions: 0,
    initiativeSpendUsd: null,
    agentsRunning: [],
    checkout: null,
    repoRoots: [],
    ...overrides,
  };
}

const stale = { kind: "status-stale", raw: "status-stale-20m" } as const;
const stopped = pair({
  state: "degraded",
  needsPersonCount: 1,
  flags: [stale],
  spend: { usd: 150, ceilingUsd: 150, state: "exact", asOf: null },
});
const done = {
  lane: "done",
  outcome: "dropped",
  closedAt: 1795953600000,
  waitingDecisions: 1,
  run: stopped,
} as const;

describe("boardCardStatus", () => {
  it.each([
    [
      "offline wins over a closed card with pending work",
      { ...done, online: false },
      { kind: "offline" },
      false,
    ],
    [
      "Done wins over any waiting signal",
      done,
      { kind: "closed", outcome: "dropped", atMs: 1795953600000 },
      false,
    ],
    [
      "zero is a valid close time",
      { lane: "done", outcome: "verified", closedAt: 0 },
      { kind: "closed", outcome: "verified", atMs: 0 },
      false,
    ],
    [
      "missing Done metadata leaves age without inventing a closure",
      { lane: "done", run: stopped, waitingDecisions: 1 },
      { kind: "age", sinceMs: null },
      false,
    ],
    ["decision needs no matching pair", { waitingDecisions: 1 }, { kind: "decision" }, true],
    [
      "decision wins over input and ceiling",
      { waitingDecisions: 1, run: stopped },
      { kind: "decision" },
      true,
    ],
    [
      "input needs no spending data",
      {
        run: pair({
          needsPersonCount: 1,
          spend: { usd: null, ceilingUsd: null, state: "unknown", asOf: null },
        }),
      },
      { kind: "input" },
      true,
    ],
    [
      "input wins over ceiling at zero waiting decisions",
      { waitingDecisions: 0, run: stopped },
      { kind: "input" },
      true,
    ],
    [
      "ceiling at equality wins over degraded with no positive input count",
      { waitingDecisions: -1, run: { ...stopped, needsPersonCount: -1 } },
      { kind: "ceiling" },
      true,
    ],
    [
      "ceiling above the limit",
      { run: pair({ spend: { usd: 151, ceilingUsd: 150, state: "estimated", asOf: null } }) },
      { kind: "ceiling" },
      true,
    ],
    [
      "ceiling with zero as both amount and limit",
      { run: pair({ spend: { usd: 0, ceilingUsd: 0, state: "exact", asOf: null } }) },
      { kind: "ceiling" },
      true,
    ],
    [
      "a degraded run alone is Failed even without a gate failure",
      { run: pair({ state: "degraded" }) },
      { kind: "failed" },
      false,
    ],
    [
      "a degraded run wins over failed gates and stale status",
      { run: pair({ state: "degraded", flags: [stale] }), partsFailing: 1 },
      { kind: "failed" },
      false,
    ],
    [
      "a gate failure wins over working",
      { run: pair(), partsFailing: 1 },
      { kind: "stuck" },
      false,
    ],
    ["a stale flag wins over working", { run: pair({ flags: [stale] }) }, { kind: "stuck" }, false],
    [
      "a closed pair contributes no input, ceiling or stale signal",
      { run: { ...stopped, state: "closed" }, partsFailing: 1 },
      { kind: "age", sinceMs: null },
      false,
    ],
    [
      "a closing but still open pair can wait for input",
      { run: { ...stopped, state: "closing", admission: "closed" } },
      { kind: "input" },
      true,
    ],
    [
      "a gate without an open pair does not replace age",
      { partsFailing: 1, activityAt: cutoff },
      { kind: "age", sinceMs: 1795435200000 },
      false,
    ],
    [
      "unrelated flags and spend just below the ceiling still permit working",
      {
        activityAt: 0,
        run: pair({
          flags: [{ kind: "heartbeat-late", raw: "heartbeat-late-20m" }],
          spend: { usd: 149.99, ceilingUsd: 150, state: "exact", asOf: null },
        }),
      },
      { kind: "working", sinceMs: 1795953600000 },
      false,
    ],
    [
      "maintenance is working with its state timestamp",
      { run: pair({ state: "maintenance" }) },
      { kind: "working", sinceMs: 1795953600000 },
      false,
    ],
    [
      "unknown spend and missing state time",
      {
        run: pair({
          spend: { usd: null, ceilingUsd: 0, state: "unknown", asOf: null },
          stateAt: null,
        }),
      },
      { kind: "working", sinceMs: null },
      false,
    ],
    [
      "malformed state time and absent ceiling",
      {
        run: pair({
          stateAt: "malformed",
          spend: { usd: 150, ceilingUsd: null, state: "exact", asOf: null },
        }),
      },
      { kind: "working", sinceMs: null },
      false,
    ],
  ] satisfies Array<[string, Partial<BoardLaneCard>, BoardCardStatus, boolean]>)(
    "%s",
    (_name, fields, status, waits) => {
      const result = boardCardStatus(card(fields), nowMs, 7);
      expect(result).toStrictEqual(status);
      expect(boardCardWaitsOnYou(result)).toBe(waits);
    },
  );

  it.each([
    [
      "Now one millisecond past the window",
      "now",
      cutoff - 1,
      7,
      { kind: "idle", sinceMs: 1795435199999 },
    ],
    [
      "Next one millisecond past the window",
      "next",
      cutoff - 1,
      7,
      { kind: "idle", sinceMs: 1795435199999 },
    ],
    ["exactly at the window", "now", cutoff, 7, { kind: "age", sinceMs: 1795435200000 }],
    [
      "one millisecond before the window",
      "next",
      cutoff + 1,
      7,
      { kind: "age", sinceMs: 1795435200001 },
    ],
    ["Later despite old activity", "later", cutoff - 1, 7, { kind: "age", sinceMs: 1795435199999 }],
    [
      "Parked despite old activity",
      "parked",
      cutoff - 1,
      7,
      { kind: "age", sinceMs: 1795435199999 },
    ],
    ["a zero timestamp", "next", 0, 7, { kind: "idle", sinceMs: 0 }],
    ["missing activity", "next", null, 7, { kind: "age", sinceMs: null }],
    ["malformed activity", "next", Number.NaN, 7, { kind: "age", sinceMs: null }],
    ["future activity", "next", nowMs + 1, 7, { kind: "age", sinceMs: 1796040000001 }],
    ["a custom longer window", "next", cutoff - 1, 8, { kind: "age", sinceMs: 1795435199999 }],
    [
      "a zero-day window with past activity",
      "now",
      nowMs - 1,
      0,
      { kind: "idle", sinceMs: 1796039999999 },
    ],
    [
      "a zero-day window with current activity",
      "now",
      nowMs,
      0,
      { kind: "age", sinceMs: 1796040000000 },
    ],
    ["a negative window", "now", 0, -1, { kind: "age", sinceMs: 0 }],
  ] satisfies Array<[string, BoardLaneCard["lane"], number | null, number, BoardCardStatus]>)(
    "%s",
    (_name, lane, activityAt, idleAfterDays, expected) => {
      const placed = card({ lane, activityAt, index: 2 });
      const status = boardCardStatus(placed, nowMs, idleAfterDays);
      expect(status).toStrictEqual(expected);
      expect(boardCardWaitsOnYou(status)).toBe(false);
      expect([placed.lane, placed.index]).toStrictEqual([lane, 2]);
    },
  );

  it("treats a gate failure in the live initiative as Stuck for its matching open pair", () => {
    const initiative: PluginLiveInitiative = {
      slug: "checkout",
      title: null,
      closed: false,
      wave: { current: 1, total: 1, partsSettled: 0, partsTotal: 2 },
      settled: { count: 0, total: 2 },
      running: 0,
      openDecisions: 0,
      spend: { usd: 108, state: "exact" },
      orchestratorThreadId: null,
      asOf: stateAt,
      parts: [
        { id: "first", title: null, wave: 1, status: "gating", threadIds: [] },
        { id: "second", title: null, wave: 1, status: "gate-fail", threadIds: [] },
      ],
    };
    const placement: PluginBoardCard = {
      slug: "checkout",
      lane: "next",
      index: 0,
      movedAt: stateAt,
      movedItselfFrom: null,
      returnTo: null,
      closedAt: null,
      outcome: null,
    };
    const matchingRun = pair({
      spend: { usd: null, ceilingUsd: null, state: "unknown", asOf: null },
    });
    const lanes = buildBoardLanes(
      [
        {
          environmentId,
          label: "Workstation",
          online: true,
          memberActivity: new Map(),
          state: {
            asOf: stateAt,
            initiatives: [initiative],
            children: [],
            decisions: [],
            waitingThreadIds: [],
            runs: [pair({ slug: "other", state: "degraded" }), matchingRun],
            board: { revision: 0, placements: [], quietAfterDays: null, cards: [placement] },
          },
        },
      ],
      { environmentId: null, projectRoot: null },
    );
    const placed = lanes.next[0]!;
    expect(boardCardStatus(placed, nowMs, 7)).toStrictEqual({ kind: "stuck" });
    expect(boardCardSpend(placed)).toStrictEqual({ kind: "total", usd: 108, estimated: false });
  });
});

describe("boardCardSpend", () => {
  it.each([
    ["exact", false],
    ["estimated", true],
    ["incomplete", true],
    ["unknown", true],
  ] as const)("marks a lane card's %s initiative total as estimated: %s", (state, estimated) => {
    const lanes = buildBoardLanes(
      [
        {
          environmentId,
          label: "Workstation",
          online: true,
          memberActivity: new Map(),
          state: {
            asOf: stateAt,
            initiatives: [
              {
                slug: "checkout",
                title: null,
                closed: false,
                wave: { current: 1, total: 1, partsSettled: 0, partsTotal: 0 },
                settled: { count: 0, total: 0 },
                running: 0,
                openDecisions: 0,
                spend: { usd: 108, state },
                orchestratorThreadId: null,
                asOf: stateAt,
                parts: [],
              },
            ],
            children: [],
            decisions: [],
            waitingThreadIds: [],
            board: {
              revision: 0,
              placements: [],
              quietAfterDays: null,
              cards: [
                {
                  slug: "checkout",
                  lane: "next",
                  index: 0,
                  movedAt: stateAt,
                  movedItselfFrom: null,
                  returnTo: null,
                  closedAt: null,
                  outcome: null,
                },
              ],
            },
          },
        },
      ],
      { environmentId: null, projectRoot: null },
    );
    expect(boardCardSpend(lanes.next[0]!)).toStrictEqual({ kind: "total", usd: 108, estimated });
  });

  const spend = (
    usd: number | null,
    ceilingUsd: number | null,
    state: PluginRun["spend"]["state"] = "exact",
  ) => pair({ spend: { usd, ceilingUsd, state, asOf: null } });

  it.each([
    ["unknown spend", {}, { kind: "none" }],
    [
      "unknown run and initiative amounts with a ceiling",
      { run: spend(null, 150) },
      { kind: "none" },
    ],
    [
      "61 of 150",
      { run: spend(61, 150) },
      { kind: "of", usd: 61, ceilingUsd: 150, near: false, estimated: false },
    ],
    [
      "just short of 90 percent",
      { run: spend(134.99, 150) },
      { kind: "of", usd: 134.99, ceilingUsd: 150, near: false, estimated: false },
    ],
    [
      "135 of 150 is near",
      { run: spend(135, 150, "estimated") },
      { kind: "of", usd: 135, ceilingUsd: 150, near: true, estimated: true },
    ],
    [
      "just short of the ceiling",
      { run: spend(149.99, 150, "incomplete") },
      { kind: "of", usd: 149.99, ceilingUsd: 150, near: true, estimated: true },
    ],
    [
      "exactly at the ceiling",
      { run: spend(150, 150) },
      { kind: "ceiling-reached", ceilingUsd: 150 },
    ],
    ["past the ceiling", { run: spend(151, 150) }, { kind: "ceiling-reached", ceilingUsd: 150 }],
    [
      "zero spend on a zero ceiling",
      { run: spend(0, 0) },
      { kind: "ceiling-reached", ceilingUsd: 0 },
    ],
    [
      "Done uses 108 total even with a ceiling",
      { lane: "done", run: spend(108, 100, "estimated"), initiativeSpendUsd: 99 },
      { kind: "total", usd: 108, estimated: true },
    ],
    [
      "a closed pair shows its total in an open lane",
      { run: { ...spend(150, 150), state: "closed" } },
      { kind: "total", usd: 150, estimated: false },
    ],
    [
      "a missing ceiling shows the exact run total",
      { run: spend(0, null), initiativeSpendUsd: 35 },
      { kind: "total", usd: 0, estimated: false },
    ],
    [
      "an unknown run amount falls back to the initiative total",
      { run: spend(null, 150), initiativeSpendUsd: 35, initiativeSpendState: "incomplete" },
      { kind: "total", usd: 35, estimated: true },
    ],
    [
      "an initiative total without a pair retains its estimate",
      { initiativeSpendUsd: 108, initiativeSpendState: "estimated" },
      { kind: "total", usd: 108, estimated: true },
    ],
  ] satisfies Array<[string, Partial<BoardLaneCard>, BoardCardSpend]>)(
    "%s",
    (_name, fields, expected) => {
      expect(boardCardSpend(card(fields))).toStrictEqual(expected);
    },
  );
});

describe("boardCardAgentsLine", () => {
  const catalog: AgentModelCatalog = [
    {
      driverKind: ProviderDriverKind.make("claudeAgent"),
      models: [
        { slug: "claude-opus-5-5", name: "Claude Opus 5.5", aliases: ["opus"] },
        { slug: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", aliases: ["sonnet"] },
      ],
    },
    {
      driverKind: ProviderDriverKind.make("codex"),
      models: [{ slug: "gpt-6.2-sol", name: "GPT-6.2 Sol" }],
    },
  ];
  const run = (
    engine: string,
    model: string | null,
    role: PluginAgentRun["role"] = "executor",
  ): PluginAgentRun => ({ engine, model, role, part: null });
  const line = (agentsRunning: ReadonlyArray<PluginAgentRun>) =>
    boardCardAgentsLine(card({ agentsRunning }), catalog);

  it.each([
    ["no agents", [], null],
    ["one agent", [run("claude", "opus", "driver")], "1 agent · Opus"],
    [
      "four agents grouped by model, most first",
      [
        run("codex", "gpt-6.2-sol", "reviewer"),
        run("claude", "claude-opus-5-5"),
        run("claude", "claude-sonnet-5-5", "driver"),
        run("claude", "claude-opus-5-5", "fixer"),
      ],
      "4 agents · Opus ×2, Sonnet, Sol",
    ],
    [
      "two agents of different models keep a count of one each",
      [run("claude", "sonnet"), run("claude", "opus")],
      "2 agents · Opus, Sonnet",
    ],
    ["an agent with no recorded model", [run("claude", null)], "1 agent · Claude"],
  ] satisfies Array<[string, ReadonlyArray<PluginAgentRun>, string | null]>)(
    "%s",
    (_name, agents, text) => {
      expect(line(agents)).toBe(text);
    },
  );
});
