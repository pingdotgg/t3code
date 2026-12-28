import { describe, expect, it } from "vite-plus/test";

import {
  WIRE_BENCHMARK_BUCKETS,
  buildWireTransferBenchmarkReport,
  formatWireBenchmarkMarkdown,
  wireTransferBenchmarkViolations,
  type WireScenarioId,
  type WireScenarioInput,
} from "./WireTransferBenchmarkReport.integration.ts";

const SCENARIO_BUCKET_MAP: ReadonlyArray<
  readonly [WireScenarioId, (typeof WIRE_BENCHMARK_BUCKETS)[number]["id"]]
> = [
  ["config-cold-open", "cold-connect-config"],
  ["config-late-discovery", "cold-connect-config"],
  ["config-provider-refresh", "cold-connect-config"],
  ["settings-single-field-edit", "cold-connect-config"],
  ["server-lifecycle-subscribe", "cold-connect-config"],
  ["shell-snapshot-cold", "cold-connect-config"],
  ["shell-snapshot-conditional", "cold-connect-config"],
  ["shell-live-updates", "cold-connect-config"],
  ["thread-folded-cold-open", "thread-open-paging"],
  ["thread-folded-socket-open", "thread-open-paging"],
  ["thread-running-cold-open", "thread-open-paging"],
  ["thread-history-page", "thread-open-paging"],
  ["thread-work-page", "thread-open-paging"],
  ["message-dispatch-tx", "active-streaming-ws"],
  ["turn-streaming-chunks", "active-streaming-ws"],
  ["command-output-stream", "active-streaming-ws"],
  ["ws-control-and-activity-tx", "active-streaming-ws"],
  ["shell-resume-check", "reconnect-resume"],
  ["config-reconnect-unchanged", "reconnect-resume"],
  ["resume-idle-thread", "reconnect-resume"],
  ["resume-short-turn", "reconnect-resume"],
  ["terminal-burst-and-reattach", "terminal-vcs-diff-sse"],
  ["vcs-status-stream", "terminal-vcs-diff-sse"],
  ["review-diff-preview", "terminal-vcs-diff-sse"],
  ["projects-list-entries", "terminal-vcs-diff-sse"],
  ["pr-diff-http", "terminal-vcs-diff-sse"],
  ["sse-event-stream", "terminal-vcs-diff-sse"],
  ["telemetry-history-poll", "telemetry-diagnostics"],
];

function makeScenarios(
  override?: Partial<Record<WireScenarioId, Partial<WireScenarioInput>>>,
): ReadonlyArray<WireScenarioInput> {
  return SCENARIO_BUCKET_MAP.map(([id, bucket]) => ({
    bucket,
    id,
    label: `Scenario ${id}`,
    transport: "ws",
    rxWireBytes: 100,
    txWireBytes: 25,
    totalWireBytes: 125,
    rxDecodedBytes: 40,
    txDecodedBytes: 10,
    totalDecodedBytes: 50,
    rxMessages: 2,
    txMessages: 2,
    ...override?.[id],
  }));
}

describe("WireTransferBenchmarkReport", () => {
  it("computes weighted bucket totals, composite sums, and clean passing reports", () => {
    const report = buildWireTransferBenchmarkReport({
      remote: { mode: "remote", scenarios: makeScenarios() },
      uncompressed: { mode: "uncompressed", scenarios: makeScenarios() },
    });

    expect(report.schemaVersion).toBe(1);
    expect(wireTransferBenchmarkViolations(report)).toEqual([]);

    const remote = report.modes.remote;
    expect(remote.buckets).toHaveLength(WIRE_BENCHMARK_BUCKETS.length);
    const activeBucket = remote.buckets.find((b) => b.id === "active-streaming-ws")!;
    // 4 scenarios * 125 B raw * weight 6 = 3000 B weighted
    expect(activeBucket.raw.totalWireBytes).toBe(500);
    expect(activeBucket.weighted.totalWireBytes).toBe(3_000);
    expect(activeBucket.weighted.rxWireBytes).toBe(2_400);
    expect(activeBucket.weighted.txWireBytes).toBe(600);

    const expectedCompositeWire = remote.buckets.reduce(
      (sum, bucket) => sum + bucket.weighted.totalWireBytes,
      0,
    );
    expect(remote.composite.totalWireBytes).toBe(expectedCompositeWire);

    const markdown = formatWireBenchmarkMarkdown(report);
    expect(markdown).toContain("# Pipeline Wire Transfer Benchmark (RX + TX)");
    expect(markdown).toContain("Active Streaming and WS Framing");
  });

  it("reports both scenario and composite ceiling violations", () => {
    const report = buildWireTransferBenchmarkReport({
      remote: {
        mode: "remote",
        scenarios: makeScenarios({
          "turn-streaming-chunks": {
            rxWireBytes: 90_000,
            txWireBytes: 10_000,
            totalWireBytes: 100_000,
            totalDecodedBytes: 200_000,
          },
        }),
      },
      uncompressed: { mode: "uncompressed", scenarios: makeScenarios() },
    });

    const violations = wireTransferBenchmarkViolations(report);
    expect(violations.some((v) => v.includes("remote: composite total wire bytes"))).toBe(true);
    expect(
      violations.some((v) => v.includes("remote: turn-streaming-chunks total wire bytes")),
    ).toBe(true);
    expect(
      violations.some((v) => v.includes("remote: turn-streaming-chunks total decoded bytes")),
    ).toBe(true);
  });

  it("rejects missing or duplicate scenarios", () => {
    const partial = makeScenarios().slice(1);
    expect(() =>
      buildWireTransferBenchmarkReport({
        remote: { mode: "remote", scenarios: partial },
        uncompressed: { mode: "uncompressed", scenarios: makeScenarios() },
      }),
    ).toThrow(/Missing wire benchmark scenarios/);

    const duplicate = [...makeScenarios(), makeScenarios()[0]!];
    expect(() =>
      buildWireTransferBenchmarkReport({
        remote: { mode: "remote", scenarios: duplicate },
        uncompressed: { mode: "uncompressed", scenarios: makeScenarios() },
      }),
    ).toThrow(/Duplicate wire benchmark scenario/);
  });
});
