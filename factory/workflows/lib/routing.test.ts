import { describe, expect, it } from "vite-plus/test";

import {
  ROUTING_TABLE,
  buildRoutingChains,
  capacityCheckLine,
  classifyJobKind,
  formatRound,
  roundsForWorker,
  routingReason,
} from "./routing.ts";

const worker = (overrides: Record<string, unknown> = {}) => ({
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

const status = (overrides: Record<string, unknown> = {}) =>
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
  }) as any;

describe("routing workflow lib", () => {
  it("exposes the fixed routing table", () => {
    expect(ROUTING_TABLE).toHaveLength(8);
    expect(routingReason("spine")).toContain("Grok high, then Claude");
  });

  it("classifies job names", () => {
    expect(classifyJobKind("routing panel")).toBe("ui");
    expect(classifyJobKind("security pass")).toBe("security");
  });

  it("builds capacity line from crews", () => {
    expect(
      capacityCheckLine([
        {
          id: "grok",
          name: "Grok",
          state: "live",
          detail: "ok",
          checkedAt: 10,
          resetsAt: null,
        } as any,
      ]),
    ).toContain("Live: Grok");
  });

  it("groups rounds and marks rescue", () => {
    const rounds = roundsForWorker(
      worker({ key: "a", runKey: "r1", crew: "opencode", startedAt: 1 }) as any,
      [
        worker({ key: "a", runKey: "r1", crew: "opencode", startedAt: 1, stage: "failed" }) as any,
        worker({ key: "b", runKey: "r1", crew: "grok", startedAt: 2, stage: "building" }) as any,
      ],
    );
    expect(rounds[1]?.kind).toBe("rescue");
    expect(formatRound(rounds[1]!)).toContain("rescued by grok");
  });

  it("builds chains", () => {
    const chains = buildRoutingChains(
      status({ workers: [worker({ worktree: "routing-panel" })] }) as any,
    );
    expect(chains[0]?.reason).toContain("UI and restyle");
  });
});
