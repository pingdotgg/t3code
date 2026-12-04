import { describe, expect, it } from "vite-plus/test";

import {
  compareWireSnapshots,
  formatWireSummary,
  normalizeWireSnapshot,
  type ClientWireBenchmark,
  type WireSnapshot,
  type WireTransferBenchmark,
} from "./report.ts";

function makeServerBenchmark(overrides?: {
  readonly remoteWire?: number;
  readonly uncompressedWire?: number;
  readonly decoded?: number;
  readonly remoteCeiling?: number;
}): WireTransferBenchmark {
  const makeMode = (mode: "remote" | "uncompressed") => {
    const totalWireBytes =
      mode === "remote"
        ? (overrides?.remoteWire ?? 4_000)
        : (overrides?.uncompressedWire ?? 120_000);
    const totalDecodedBytes = overrides?.decoded ?? 120_000;
    const scenario = {
      bucket: "active-streaming-ws",
      id: "turn-streaming-chunks",
      label: "WS active turn 50 streaming chunks",
      transport: "ws" as const,
      rxWireBytes: totalWireBytes - 600,
      txWireBytes: 600,
      totalWireBytes,
      rxDecodedBytes: totalDecodedBytes - 4_000,
      txDecodedBytes: 4_000,
      totalDecodedBytes,
      rxMessages: 52,
      txMessages: 52,
      ceiling: {
        totalWireBytes: mode === "remote" ? (overrides?.remoteCeiling ?? 4_600) : 136_000,
        totalDecodedBytes: 136_000,
      },
    };
    const raw = {
      rxWireBytes: scenario.rxWireBytes,
      txWireBytes: scenario.txWireBytes,
      totalWireBytes: scenario.totalWireBytes,
      rxDecodedBytes: scenario.rxDecodedBytes,
      txDecodedBytes: scenario.txDecodedBytes,
      totalDecodedBytes: scenario.totalDecodedBytes,
    };
    const weight = 6;
    const weighted = {
      rxWireBytes: raw.rxWireBytes * weight,
      txWireBytes: raw.txWireBytes * weight,
      totalWireBytes: raw.totalWireBytes * weight,
      rxDecodedBytes: raw.rxDecodedBytes * weight,
      txDecodedBytes: raw.txDecodedBytes * weight,
      totalDecodedBytes: raw.totalDecodedBytes * weight,
    };
    return {
      mode,
      buckets: [
        {
          id: "active-streaming-ws",
          label: "Active Streaming and WS Framing",
          weight,
          raw,
          weighted,
          scenarios: [scenario],
        },
      ],
      composite: {
        ...weighted,
        ceiling: {
          totalWireBytes: mode === "remote" ? 30_000 : 850_000,
          totalDecodedBytes: 850_000,
        },
      },
    };
  };
  return {
    schemaVersion: 1,
    modes: {
      remote: makeMode("remote"),
      uncompressed: makeMode("uncompressed"),
    },
  };
}

function makeClientBenchmark(overrides?: {
  readonly lifecycle?: number;
  readonly ackBytes?: number;
}): ClientWireBenchmark {
  return {
    schemaVersion: 1,
    metrics: [
      {
        id: "lifecycle-subscriptions-on-connect",
        label: "Lifecycle streams opened on connect",
        unit: "count",
        observed: overrides?.lifecycle ?? 3,
        ceiling: 3,
      },
      {
        id: "ws-client-ack-tx-bytes-per-50-chunks",
        label: "Client WS Ack TX bytes per 50 stream chunks",
        unit: "bytes",
        observed: overrides?.ackBytes ?? 1_400,
        ceiling: 1_550,
      },
    ],
  };
}

describe("wire metrics report helpers", () => {
  it("normalizes standalone server, standalone client, and combined snapshots", () => {
    const server = makeServerBenchmark();
    const client = makeClientBenchmark();
    const combined: WireSnapshot = { schemaVersion: 1, server, client };

    expect(normalizeWireSnapshot(server)).toEqual({ schemaVersion: 1, server });
    expect(normalizeWireSnapshot(client)).toEqual({ schemaVersion: 1, client });
    expect(normalizeWireSnapshot(combined)).toEqual(combined);
    expect(normalizeWireSnapshot({ schemaVersion: 1 })).toBeNull();
    expect(normalizeWireSnapshot({ schemaVersion: 1, metrics: [] })).toBeNull();
    expect(normalizeWireSnapshot("not-json")).toBeNull();
  });

  it("formats a readable summary for combined snapshots", () => {
    const summary = formatWireSummary({
      schemaVersion: 1,
      server: makeServerBenchmark(),
      client: makeClientBenchmark(),
    });
    expect(summary).toContain("### Server wire transfer (RX + TX)");
    expect(summary).toContain("Active Streaming and WS Framing");
    expect(summary).toContain("### Client wire efficiency");
    expect(summary).toContain("Lifecycle streams opened on connect");
  });

  it("ignores tiny remote compression jitter while flagging real regressions and improvements", () => {
    const base: WireSnapshot = {
      schemaVersion: 1,
      server: makeServerBenchmark(),
      client: makeClientBenchmark(),
    };
    const jitter: WireSnapshot = {
      schemaVersion: 1,
      server: makeServerBenchmark({ remoteWire: 4_020 }),
      client: makeClientBenchmark(),
    };
    const jitterComparison = compareWireSnapshots(base, jitter);
    expect(jitterComparison.hasCeilingViolation).toBe(false);
    expect(jitterComparison.hasRegression).toBe(false);
    expect(jitterComparison.markdown).toContain("No scenario changed beyond compression noise");

    const improved: WireSnapshot = {
      schemaVersion: 1,
      server: makeServerBenchmark({ remoteWire: 2_000, uncompressedWire: 60_000, decoded: 60_000 }),
      client: makeClientBenchmark({ lifecycle: 1, ackBytes: 140 }),
    };
    const improvedComparison = compareWireSnapshots(base, improved);
    expect(improvedComparison.hasCeilingViolation).toBe(false);
    expect(improvedComparison.hasRegression).toBe(false);
    expect(improvedComparison.markdown).toContain("-50.0%");
    expect(improvedComparison.markdown).toContain("-2 (-66.7%)");

    const regressed: WireSnapshot = {
      schemaVersion: 1,
      server: makeServerBenchmark({ remoteWire: 5_000 }),
      client: makeClientBenchmark({ lifecycle: 4 }),
    };
    const regressedComparison = compareWireSnapshots(base, regressed);
    expect(regressedComparison.hasCeilingViolation).toBe(true);
    expect(regressedComparison.hasRegression).toBe(true);
    expect(regressedComparison.markdown).toContain("FAIL");

    const missingClient: WireSnapshot = {
      schemaVersion: 1,
      server: makeServerBenchmark(),
    };
    expect(compareWireSnapshots(base, missingClient).hasRegression).toBe(true);
  });
});
