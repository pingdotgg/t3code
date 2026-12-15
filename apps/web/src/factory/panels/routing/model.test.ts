import { describe, expect, it } from "vite-plus/test";

import type { FactoryStatus } from "../../types";
import {
  buildRoutingChains,
  capacityCheckLine,
  classifyJobKind,
  formatRound,
  roundsForWorker,
  routingReason,
  ROUTING_TABLE,
} from "./model";

const worker = (
  overrides: Partial<FactoryStatus["workers"][number]> = {},
): FactoryStatus["workers"][number] => ({
  key: "w1",
  state: "ready",
  stage: "building",
  liveness: "live",
  flag: null,
  attention: [],
  project: "synthetic-almanac",
  worktree: "ledger-panel",
  crew: "grok",
  model: "synthetic-model-m",
  ...overrides,
});

const status = (overrides: Partial<FactoryStatus> = {}): FactoryStatus =>
  ({
    schemaVersion: 1,
    mac: { label: "Synthetic Mac" },
    capturedAt: 1_765_814_400_000,
    sources: {
      agents: { ok: true, at: 1, errorCategory: null },
      workers: { ok: true, at: 1, errorCategory: null },
      runs: { ok: true, at: 1, errorCategory: null },
      crews: { ok: true, at: 1, errorCategory: null },
      pullRequests: { ok: true, at: 1, errorCategory: null },
    },
    omitted: { agents: 0, workers: 0, runs: 0, pullRequests: 0 },
    agents: [],
    workers: [],
    runs: [],
    crews: [],
    projects: [],
    ...overrides,
  }) as FactoryStatus;

describe("routing table", () => {
  it("keeps the foreman routing rows in plain words", () => {
    expect(ROUTING_TABLE.map((row) => row.label)).toEqual([
      "Spine or core job",
      "Security, PHI, keys, vault, e-sign, payments",
      "Feature backend",
      "Small tickets, tests, mocks, docs",
      "UI and restyle",
      "Bake-off builds",
      "Read-only reviews",
      "Merge worker",
    ]);
    expect(routingReason("feature-backend")).toContain("Grok medium, then Copilot");
    expect(routingReason("feature-backend")).toContain("Reviewer A or B");
  });

  it("classifies a job kind from its display name", () => {
    expect(classifyJobKind("Wave 2: routing panel")).toBe("ui");
    expect(classifyJobKind("Security review for auth RPC")).toBe("security");
    expect(classifyJobKind("Merge queue integrator")).toBe("merge");
    expect(classifyJobKind("Docs and fixture cleanup")).toBe("small");
    expect(classifyJobKind("Backend workflow data")).toBe("feature-backend");
    expect(classifyJobKind("Spine contract")).toBe("spine");
    expect(classifyJobKind("Something else")).toBe("unknown");
  });
});

describe("checklist 18: routing rationale and capacity at start", () => {
  it("shows why a job went to a crew and the capacity check line", () => {
    const chains = buildRoutingChains(
      status({
        crews: [
          {
            id: "claude",
            name: "Claude Max",
            state: "capped",
            detail: "resets soon",
            checkedAt: 1_765_813_920_000,
            resetsAt: null,
          },
          {
            id: "grok",
            name: "Grok Build",
            state: "live",
            detail: "answered",
            checkedAt: 1_765_813_920_000,
            resetsAt: null,
          },
          {
            id: "opencode",
            name: "OpenCode",
            state: "needs-top-up",
            detail: "balance",
            checkedAt: 1_765_813_920_000,
            resetsAt: null,
          },
        ],
        workers: [
          worker({
            key: "w-route",
            branch: "factory/wave2-routing",
            worktree: "routing-panel",
            crew: "grok",
            model: "grok-4.7",
          }),
        ],
      }),
    );

    expect(chains).toHaveLength(1);
    expect(chains[0]?.reason).toContain("UI and restyle");
    expect(chains[0]?.reason).toContain("Grok medium, then Copilot");
    expect(chains[0]?.capacityAtStart).toContain("Capacity checked");
    expect(chains[0]?.capacityAtStart).toContain("Live: Grok Build");
    expect(chains[0]?.capacityAtStart).toContain("Capped: Claude Max, OpenCode");
  });

  it("keeps an explicit routing reason and capacity line from the worker record", () => {
    const chains = buildRoutingChains(
      status({
        crews: [
          { id: "grok", name: "Grok", state: "live", detail: "ok", checkedAt: 5, resetsAt: null },
        ],
        workers: [
          worker({
            routing: {
              reason: "Feature backend: Grok medium, then Copilot.",
              capacityAtStart: "Claude capped, Grok live.",
            },
          }),
        ],
      }),
    );
    expect(chains[0]?.reason).toBe("Feature backend: Grok medium, then Copilot.");
    expect(chains[0]?.capacityAtStart).toBe("Claude capped, Grok live.");
  });

  it("returns null capacity when no crew probe is known", () => {
    expect(capacityCheckLine([])).toBeNull();
    const chains = buildRoutingChains(status({ workers: [worker()] }));
    expect(chains[0]?.capacityAtStart).toBeNull();
  });
});

describe("checklist 19: fix and rescue chain", () => {
  it("formats rounds and marks a rescue by a different crew", () => {
    expect(
      formatRound({
        number: 1,
        kind: "build",
        crew: "opencode",
        model: "gpt-6-luna",
        outcome: "failed review",
      }),
    ).toBe("Round 1, build by opencode (gpt-6-luna): failed review");
    expect(
      formatRound({ number: 2, kind: "rescue", crew: "grok", model: "grok-4.7", outcome: null }),
    ).toBe("Round 2, rescued by grok (grok-4.7)");
  });

  it("builds a chain from same-task dispatches when rounds are missing", () => {
    const rounds = roundsForWorker(
      worker({ key: "a", runKey: "run-1", crew: "opencode", startedAt: 100, stage: "failed" }),
      [
        worker({ key: "a", runKey: "run-1", crew: "opencode", startedAt: 100, stage: "failed" }),
        worker({ key: "b", runKey: "run-1", crew: "opencode", startedAt: 200, stage: "failed" }),
        worker({
          key: "c",
          runKey: "run-1",
          crew: "grok",
          model: "grok-4.7",
          startedAt: 300,
          stage: "building",
        }),
      ],
    );
    expect(
      rounds.map((round) => ({ number: round.number, kind: round.kind, crew: round.crew })),
    ).toEqual([
      { number: 1, kind: "build", crew: "opencode" },
      { number: 2, kind: "fix", crew: "opencode" },
      { number: 3, kind: "rescue", crew: "grok" },
    ]);
  });

  it("keeps explicit rounds from the worker record", () => {
    const rounds = roundsForWorker(
      worker({
        rounds: [
          { number: 1, kind: "build", crew: "opencode", model: null, outcome: "failed review" },
          { number: 2, kind: "rescue", crew: "grok", model: "grok-4.7", outcome: null },
        ],
      }),
      [],
    );
    expect(rounds).toHaveLength(2);
    expect(rounds[1]?.kind).toBe("rescue");
  });
});
