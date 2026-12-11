import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  DispatchLiveSnapshot,
  type DispatchLiveChild,
  type DispatchLivePart,
} from "../sources/dispatchWaveSnapshot.ts";
import {
  agentRole,
  agentRunsSoFar,
  childRunKey,
  runningAgents,
  type AgentSeat,
} from "./initiativeAgents.ts";

const decodeSnapshot = Schema.decodeUnknownSync(DispatchLiveSnapshot);

const T_10_00 = "2026-11-21T10:00:00Z";
const UNIX_10_00 = 1795255200;
const UNIX_10_30 = 1795257000;

const child = (overrides: Partial<DispatchLiveChild> = {}): DispatchLiveChild => ({
  id: "2",
  kind: "phase-executor",
  phase: "2",
  attempt: 1,
  state: "running",
  costUsd: null,
  stale: false,
  disposition: "",
  engine: "codex",
  model: "gpt-6.2",
  sessionId: "session-1",
  started: T_10_00,
  alive: true,
  ...overrides,
});

const withoutAlive = ({ alive: _alive, ...rest }: DispatchLiveChild): DispatchLiveChild => rest;
const withoutStarted = ({ started: _started, ...rest }: DispatchLiveChild): DispatchLiveChild =>
  rest;

const part = (
  children: ReadonlyArray<DispatchLiveChild>,
  overrides: Partial<DispatchLivePart> = {},
): DispatchLivePart => ({
  runId: "r-1",
  runStartedAt: T_10_00,
  alive: true,
  part: "ui",
  wave: 1,
  dir: "/w",
  complete: false,
  children,
  gate: null,
  phases: [],
  ...overrides,
});

const seat = (overrides: Partial<AgentSeat> = {}): AgentSeat => ({
  role: "driver",
  model: "opus",
  incarnations: 1,
  open: true,
  ...overrides,
});

const NO_COST = new Map<string, ReadonlyArray<string>>();

const soFar = (input: {
  parts?: ReadonlyArray<DispatchLivePart>;
  costKeys?: ReadonlyMap<string, ReadonlyArray<string>>;
  seats?: ReadonlyArray<AgentSeat>;
  complete?: boolean;
}) =>
  agentRunsSoFar({
    parts: input.parts ?? [],
    costKeys: input.costKeys ?? NO_COST,
    seats: input.seats ?? [],
    complete: input.complete ?? false,
  });

describe("agentRole", () => {
  it.each([
    ["phase-executor", "executor"],
    ["review-thread", "reviewer"],
    ["test-adversary", "reviewer"],
    ["fixer", "fixer"],
    ["classifier", "judge"],
    ["consult", "judge"],
    ["spec-judge", "judge"],
    ["judge-panel", "judge"],
    ["something-new", "other"],
    ["", "other"],
  ])("maps dp kind %j to %s", (kind, role) => {
    expect(agentRole(kind)).toBe(role);
  });
});

describe("childRunKey", () => {
  it("is kind:id|attempt|start in whole Unix seconds, as the registry keys costByChild", () => {
    expect(childRunKey(child({ kind: "review-thread", id: "2:review", attempt: 3 }))).toBe(
      `review-thread:2:review|3|${UNIX_10_00}`,
    );
  });

  it("drops the fraction of a second instead of rounding it", () => {
    expect(childRunKey(child({ started: "2026-11-21T10:00:05.900Z" }))).toBe(
      "phase-executor:2|1|1795255205",
    );
  });

  it.each([
    ["missing", undefined],
    ["null", null],
    ["empty", ""],
    ["unparseable", "yesterday-ish"],
  ])("is null when started is %s", (_name, started) => {
    expect(
      childRunKey(started === undefined ? withoutStarted(child()) : child({ started })),
    ).toBeNull();
  });
});

describe("decoding dp wave live children", () => {
  const snapshot = (children: ReadonlyArray<unknown>) => ({
    schema: "mc/1",
    parts: [
      {
        runId: "r-1",
        runStartedAt: T_10_00,
        alive: true,
        part: "ui",
        wave: 1,
        dir: "/w",
        complete: false,
        gate: null,
        phases: [],
        children,
      },
    ],
  });
  const wireChild = {
    id: "2",
    kind: "phase-executor",
    phase: "2",
    attempt: 1,
    state: "running",
    costUsd: null,
    stale: false,
    disposition: "",
  };

  it("keeps engine, model, session, start and liveness on the child", () => {
    const decoded = decodeSnapshot(
      snapshot([
        {
          ...wireChild,
          engine: "codex",
          model: "",
          sessionId: "s-1",
          started: T_10_00,
          alive: false,
        },
      ]),
    );
    expect(decoded.parts[0]?.children[0]).toMatchObject({
      engine: "codex",
      model: "",
      sessionId: "s-1",
      started: T_10_00,
      alive: false,
    });
  });

  it("still decodes a child from an older dp that reports none of them", () => {
    const decoded = decodeSnapshot(snapshot([wireChild]));
    expect(decoded.parts[0]?.children[0]).toStrictEqual(wireChild);
  });
});

describe("runningAgents", () => {
  it("lists running children and open seats with engine, model, role and part; seats first, then by part and id", () => {
    const running = runningAgents({
      parts: [
        part([
          child({ id: "2", engine: "codex", model: "gpt-6.2" }),
          withoutAlive(child({ id: "1", engine: "claude", model: "sonnet" })),
          child({ id: "2:review", kind: "review-thread", alive: false }),
          child({ id: "3", state: "settled" }),
        ]),
        part([child({ id: "9", kind: "test-adversary", engine: "", model: "" })], {
          part: "api",
        }),
      ],
      seats: [
        seat({ role: "supervisor", model: "sonnet" }),
        seat({ role: "driver", model: "opus" }),
      ],
    });
    expect(running).toEqual([
      { engine: "claude", model: "opus", role: "driver", part: null },
      { engine: "claude", model: "sonnet", role: "supervisor", part: null },
      { engine: null, model: null, role: "reviewer", part: "api" },
      { engine: "claude", model: "sonnet", role: "executor", part: "ui" },
      { engine: "codex", model: "gpt-6.2", role: "executor", part: "ui" },
    ]);
  });

  it("leaves out a seat that is not open and lists a seat with no model as model null", () => {
    expect(
      runningAgents({
        parts: [],
        seats: [seat({ role: "driver", open: false }), seat({ role: "supervisor", model: "" })],
      }),
    ).toEqual([{ engine: "claude", model: null, role: "supervisor", part: null }]);
  });

  it.each([
    ["settled", { state: "settled" }],
    ["failed", { state: "failed" }],
    ["marked dead", { alive: false }],
  ] as const)("leaves out a child that is %s", (_name, overrides) => {
    expect(runningAgents({ parts: [part([child(overrides)])], seats: [] })).toEqual([]);
  });

  it("lists nothing for no parts and no seats", () => {
    expect(runningAgents({ parts: [], seats: [] })).toEqual([]);
  });
});

describe("agentRunsSoFar", () => {
  it("is empty and passes complete through when nothing ran", () => {
    expect(soFar({ complete: true })).toEqual({ runs: 0, byModel: [], complete: true });
    expect(soFar({ complete: false }).complete).toBe(false);
  });

  it("counts a child that is also a costByChild key once, and a fixer seen only there as model null", () => {
    const result = soFar({
      parts: [part([child({ model: "" })])],
      costKeys: new Map([["ui", [`phase-executor:2|1|${UNIX_10_00}`, `fixer:2|1|${UNIX_10_30}`]]]),
    });
    expect(result).toEqual({
      runs: 2,
      complete: false,
      byModel: [
        { engine: "codex", model: null, runs: 1, roles: [{ role: "executor", runs: 1 }] },
        { engine: null, model: null, runs: 1, roles: [{ role: "fixer", runs: 1 }] },
      ],
    });
  });

  it("counts the same key under another part as another run, and a repeated key once", () => {
    const result = soFar({
      parts: [part([child()])],
      costKeys: new Map([
        ["ui", [`phase-executor:2|1|${UNIX_10_00}`]],
        ["api", [`phase-executor:2|1|${UNIX_10_00}`, `phase-executor:2|1|${UNIX_10_00}`]],
      ]),
    });
    expect(result.runs).toBe(2);
    expect(result.byModel).toEqual([
      { engine: "codex", model: "gpt-6.2", runs: 1, roles: [{ role: "executor", runs: 1 }] },
      { engine: null, model: null, runs: 1, roles: [{ role: "executor", runs: 1 }] },
    ]);
  });

  it("counts a costByChild key that has no colon under role other", () => {
    expect(soFar({ costKeys: new Map([["ui", ["odd|1|5"]]]) }).byModel).toEqual([
      { engine: null, model: null, runs: 1, roles: [{ role: "other", runs: 1 }] },
    ]);
  });

  it("counts every child state, including settled and dead ones", () => {
    const result = soFar({
      parts: [
        part([
          child({ id: "1", state: "settled", started: T_10_00 }),
          child({ id: "2", state: "running", alive: false, started: "2026-11-21T10:30:00Z" }),
        ]),
      ],
    });
    expect(result.runs).toBe(2);
  });

  it("counts a child with no start time once, and two such children twice", () => {
    const noStart = (id: string) =>
      id === "1" ? withoutStarted(child({ id })) : child({ id, started: "" });
    const same = soFar({ parts: [part([noStart("1")]), part([noStart("1")])] });
    expect(same.runs).toBe(1);
    const different = soFar({ parts: [part([noStart("1"), noStart("2")])] });
    expect(different.runs).toBe(2);
    const otherAttempt = soFar({
      parts: [part([child({ started: null, attempt: 1 }), child({ started: null, attempt: 2 })])],
    });
    expect(otherAttempt.runs).toBe(2);
  });

  it("gives a seat on incarnation 3 with a model one run under it and two not recorded", () => {
    expect(soFar({ seats: [seat({ model: "opus", incarnations: 3 })] })).toEqual({
      runs: 3,
      complete: false,
      byModel: [
        { engine: "claude", model: "opus", runs: 1, roles: [{ role: "driver", runs: 1 }] },
        { engine: null, model: null, runs: 2, roles: [{ role: "driver", runs: 2 }] },
      ],
    });
  });

  it("gives a seat with an empty model every incarnation as not recorded", () => {
    expect(soFar({ seats: [seat({ role: "supervisor", model: "", incarnations: 3 })] })).toEqual({
      runs: 3,
      complete: false,
      byModel: [{ engine: null, model: null, runs: 3, roles: [{ role: "supervisor", runs: 3 }] }],
    });
  });

  it("gives a seat on its first incarnation no not-recorded run, and a seat on none no run at all", () => {
    expect(soFar({ seats: [seat({ incarnations: 1 })] }).byModel).toEqual([
      { engine: "claude", model: "opus", runs: 1, roles: [{ role: "driver", runs: 1 }] },
    ]);
    expect(
      soFar({ seats: [seat({ incarnations: 0 }), seat({ model: null, incarnations: 0 })] }),
    ).toEqual({ runs: 0, byModel: [], complete: false });
  });

  it("counts seats whether or not they are open", () => {
    expect(soFar({ seats: [seat({ open: false, incarnations: 2 })] }).runs).toBe(2);
  });

  it("sorts by runs then model id, puts not recorded last however large, and totals the tallies", () => {
    const result = soFar({
      parts: [
        part([
          child({ id: "1", engine: "codex", model: "b-model", started: "2026-11-21T10:00:01Z" }),
          child({ id: "2", engine: "claude", model: "a-model", started: "2026-11-21T10:00:02Z" }),
          child({ id: "3", engine: "claude", model: "sonnet", started: "2026-11-21T10:00:03Z" }),
          child({ id: "4", engine: "claude", model: "sonnet", started: "2026-11-21T10:00:04Z" }),
        ]),
      ],
      costKeys: new Map([
        ["ui", ["fixer:7|1|1", "fixer:8|1|2", "review-thread:9|1|3", "fixer:10|1|4"]],
      ]),
      seats: [seat({ model: "opus", incarnations: 2, role: "supervisor" })],
    });
    expect(result.byModel.map((tally) => [tally.engine, tally.model, tally.runs])).toEqual([
      ["claude", "sonnet", 2],
      ["claude", "a-model", 1],
      ["codex", "b-model", 1],
      ["claude", "opus", 1],
      [null, null, 5],
    ]);
    expect(result.byModel.at(-1)?.roles).toEqual([
      { role: "fixer", runs: 3 },
      { role: "supervisor", runs: 1 },
      { role: "reviewer", runs: 1 },
    ]);
    expect(result.runs).toBe(10);
  });

  it("sorts a tally's roles by runs, then in role order", () => {
    const result = soFar({
      parts: [
        part([
          child({ id: "1", kind: "review-thread", started: "2026-11-21T10:00:01Z" }),
          child({ id: "2", kind: "phase-executor", started: "2026-11-21T10:00:02Z" }),
          child({ id: "3", kind: "review-thread", started: "2026-11-21T10:00:03Z" }),
          child({ id: "4", kind: "classifier", started: "2026-11-21T10:00:04Z" }),
        ]),
      ],
    });
    expect(result.byModel[0]?.roles).toEqual([
      { role: "reviewer", runs: 2 },
      { role: "executor", runs: 1 },
      { role: "judge", runs: 1 },
    ]);
  });
});
