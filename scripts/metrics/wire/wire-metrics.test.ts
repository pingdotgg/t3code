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
  readonly includeCommandStream?: boolean;
}): WireTransferBenchmark {
  const includeCommandStream = overrides?.includeCommandStream ?? false;
  const makeMode = (mode: "remote" | "uncompressed") => {
    const totalWireBytes =
      mode === "remote"
        ? (overrides?.remoteWire ?? 4_000)
        : (overrides?.uncompressedWire ?? 120_000);
    const totalDecodedBytes = overrides?.decoded ?? 120_000;
    const streamingScenario = {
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
    const commandScenario = {
      bucket: "active-streaming-ws",
      id: "command-output-stream",
      label: "WS subscribeCommandOutput 20 bursts",
      transport: "ws" as const,
      rxWireBytes: mode === "remote" ? 430 : 4_500,
      txWireBytes: mode === "remote" ? 430 : 1_100,
      totalWireBytes: mode === "remote" ? 860 : 5_600,
      rxDecodedBytes: 4_400,
      txDecodedBytes: 1_000,
      totalDecodedBytes: 5_400,
      rxMessages: 22,
      txMessages: 23,
      ceiling: {
        totalWireBytes: mode === "remote" ? 1_000 : 6_100,
        totalDecodedBytes: 5_900,
      },
    };
    const scenarios = includeCommandStream
      ? [streamingScenario, commandScenario]
      : [streamingScenario];
    const raw = {
      rxWireBytes: scenarios.reduce((sum, s) => sum + s.rxWireBytes, 0),
      txWireBytes: scenarios.reduce((sum, s) => sum + s.txWireBytes, 0),
      totalWireBytes: scenarios.reduce((sum, s) => sum + s.totalWireBytes, 0),
      rxDecodedBytes: scenarios.reduce((sum, s) => sum + s.rxDecodedBytes, 0),
      txDecodedBytes: scenarios.reduce((sum, s) => sum + s.txDecodedBytes, 0),
      totalDecodedBytes: scenarios.reduce((sum, s) => sum + s.totalDecodedBytes, 0),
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
          scenarios,
        },
      ],
      composite: {
        ...weighted,
        ceiling: {
          totalWireBytes: mode === "remote" ? 40_000 : 900_000,
          totalDecodedBytes: 900_000,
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

    const staleComposite = makeServerBenchmark({ remoteWire: 5_000 });
    const tamperedServer: WireTransferBenchmark = {
      ...staleComposite,
      modes: {
        ...staleComposite.modes,
        remote: {
          ...staleComposite.modes.remote,
          composite: {
            ...staleComposite.modes.remote.composite,
            totalWireBytes: 24_000,
          },
        },
      },
    };
    expect(normalizeWireSnapshot(tamperedServer)).toBeNull();
    expect(normalizeWireSnapshot({ schemaVersion: 1, server: tamperedServer, client })).toBeNull();

    const duplicateClient: ClientWireBenchmark = {
      ...client,
      metrics: [client.metrics[0]!, { ...client.metrics[0]!, observed: 0 }],
    };
    expect(normalizeWireSnapshot(duplicateClient)).toBeNull();
    expect(normalizeWireSnapshot({ schemaVersion: 1, server, client: duplicateClient })).toBeNull();
  });

  it("formats a readable summary for combined snapshots and surfaces per-scenario ceiling failures", () => {
    const summary = formatWireSummary({
      schemaVersion: 1,
      server: makeServerBenchmark(),
      client: makeClientBenchmark(),
    });
    expect(summary).toContain("### Server wire transfer (RX + TX)");
    expect(summary).toContain("Active Streaming and WS Framing");
    expect(summary).toContain("### Client wire efficiency");
    expect(summary).toContain("Lifecycle streams opened on connect");
    expect(summary).not.toContain("FAIL");

    // Composite remains under ceiling (5,000 * 6 = 30,000 <= 40,000), but turn-streaming-chunks exceeds 4,600.
    const scenarioViolationSummary = formatWireSummary({
      schemaVersion: 1,
      server: makeServerBenchmark({ remoteWire: 5_000 }),
      client: makeClientBenchmark(),
    });
    const [compositeSection, failingSection] =
      scenarioViolationSummary.split("#### Failing scenarios");
    expect(compositeSection).toMatch(/^\| Remote \|[^|]+\|[^|]+\|[^|]+\|[^|]+\| FAIL \|$/m);
    expect(compositeSection).toMatch(/^\| Uncompressed \|[^|]+\|[^|]+\|[^|]+\|[^|]+\| PASS \|$/m);
    expect(failingSection).toContain("| Remote | turn-streaming-chunks |");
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

    // A raw remote increase within the 64 B floor must stay noise even when scaled by bucket weight (6x -> +240 B).
    const smallBase: WireSnapshot = {
      schemaVersion: 1,
      server: makeServerBenchmark({ remoteWire: 1_000 }),
      client: makeClientBenchmark(),
    };
    const smallWeightedNoise: WireSnapshot = {
      schemaVersion: 1,
      server: makeServerBenchmark({ remoteWire: 1_040 }),
      client: makeClientBenchmark(),
    };
    const smallNoiseComparison = compareWireSnapshots(smallBase, smallWeightedNoise);
    expect(smallNoiseComparison.hasCeilingViolation).toBe(false);
    expect(smallNoiseComparison.hasRegression).toBe(false);
    expect(smallNoiseComparison.markdown).toContain("No scenario changed beyond compression noise");

    // Newly added passing scenarios should still appear in the default comparison table with an absent baseline.
    const withAddedScenario: WireSnapshot = {
      schemaVersion: 1,
      server: makeServerBenchmark({ includeCommandStream: true }),
      client: makeClientBenchmark(),
    };
    const addedComparison = compareWireSnapshots(base, withAddedScenario);
    expect(addedComparison.hasCeilingViolation).toBe(false);
    expect(addedComparison.markdown).not.toContain("No scenario changed beyond compression noise");
    expect(addedComparison.markdown).toContain("| Remote | command-output-stream | — |");
    expect(addedComparison.markdown).toContain("| Uncompressed | command-output-stream | — |");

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

    // Isolate server-only and client-only regressions so neither suite masks the other.
    const serverRegressed: WireSnapshot = {
      schemaVersion: 1,
      server: makeServerBenchmark({ remoteWire: 5_000 }),
      client: makeClientBenchmark(),
    };
    const serverRegressedComparison = compareWireSnapshots(base, serverRegressed);
    expect(serverRegressedComparison.hasCeilingViolation).toBe(true);
    expect(serverRegressedComparison.hasRegression).toBe(true);
    expect(serverRegressedComparison.markdown).toContain("turn-streaming-chunks");
    expect(serverRegressedComparison.markdown).toContain("FAIL");

    const clientRegressed: WireSnapshot = {
      schemaVersion: 1,
      server: makeServerBenchmark(),
      client: makeClientBenchmark({ lifecycle: 4 }),
    };
    const clientRegressedComparison = compareWireSnapshots(base, clientRegressed);
    expect(clientRegressedComparison.hasCeilingViolation).toBe(true);
    expect(clientRegressedComparison.hasRegression).toBe(true);
    expect(clientRegressedComparison.markdown).toContain("Lifecycle streams opened on connect");

    // Lowering a bucket weight shrinks totals, so only the weight-change check can flag a regression.
    const reweightedServer = makeServerBenchmark();
    const reweightedRemoteBuckets = reweightedServer.modes.remote.buckets.map((bucket) => {
      const nextWeight = bucket.weight - 1;
      return {
        ...bucket,
        weight: nextWeight,
        weighted: {
          rxWireBytes: bucket.raw.rxWireBytes * nextWeight,
          txWireBytes: bucket.raw.txWireBytes * nextWeight,
          totalWireBytes: bucket.raw.totalWireBytes * nextWeight,
          rxDecodedBytes: bucket.raw.rxDecodedBytes * nextWeight,
          txDecodedBytes: bucket.raw.txDecodedBytes * nextWeight,
          totalDecodedBytes: bucket.raw.totalDecodedBytes * nextWeight,
        },
      };
    });
    const reweighted: WireSnapshot = {
      schemaVersion: 1,
      server: {
        ...reweightedServer,
        modes: {
          ...reweightedServer.modes,
          remote: {
            ...reweightedServer.modes.remote,
            buckets: reweightedRemoteBuckets,
            composite: {
              rxWireBytes: reweightedRemoteBuckets.reduce((s, b) => s + b.weighted.rxWireBytes, 0),
              txWireBytes: reweightedRemoteBuckets.reduce((s, b) => s + b.weighted.txWireBytes, 0),
              totalWireBytes: reweightedRemoteBuckets.reduce(
                (s, b) => s + b.weighted.totalWireBytes,
                0,
              ),
              rxDecodedBytes: reweightedRemoteBuckets.reduce(
                (s, b) => s + b.weighted.rxDecodedBytes,
                0,
              ),
              txDecodedBytes: reweightedRemoteBuckets.reduce(
                (s, b) => s + b.weighted.txDecodedBytes,
                0,
              ),
              totalDecodedBytes: reweightedRemoteBuckets.reduce(
                (s, b) => s + b.weighted.totalDecodedBytes,
                0,
              ),
              ceiling: reweightedServer.modes.remote.composite.ceiling,
            },
          },
        },
      },
      client: makeClientBenchmark(),
    };
    expect(normalizeWireSnapshot(reweighted)).not.toBeNull();
    expect(compareWireSnapshots(base, reweighted).hasRegression).toBe(true);

    const missingClient: WireSnapshot = {
      schemaVersion: 1,
      server: makeServerBenchmark(),
    };
    expect(compareWireSnapshots(base, missingClient).hasRegression).toBe(true);
  });

  it("flags a removed server scenario in both modes even when totals are recalculated", () => {
    const before: WireSnapshot = {
      schemaVersion: 1,
      server: makeServerBenchmark({ includeCommandStream: true }),
      client: makeClientBenchmark(),
    };
    // Remove command-output-stream from both modes with recalculated bucket/composite sums.
    const afterMissingScenario: WireSnapshot = {
      schemaVersion: 1,
      server: makeServerBenchmark({ includeCommandStream: false }),
      client: makeClientBenchmark(),
    };
    const missingComparison = compareWireSnapshots(before, afterMissingScenario);
    expect(missingComparison.hasRegression).toBe(true);
    expect(missingComparison.markdown).toContain("Remote | command-output-stream");
    expect(missingComparison.markdown).toContain("Uncompressed | command-output-stream");
    expect(missingComparison.markdown).toContain("MISSING");

    // Complete snapshot with lower measurements still passes cleanly.
    const improvedComplete: WireSnapshot = {
      schemaVersion: 1,
      server: makeServerBenchmark({
        includeCommandStream: true,
        remoteWire: 2_000,
        uncompressedWire: 60_000,
        decoded: 60_000,
      }),
      client: makeClientBenchmark(),
    };
    const improvedComparison = compareWireSnapshots(before, improvedComplete);
    expect(improvedComparison.hasRegression).toBe(false);
    expect(improvedComparison.hasCeilingViolation).toBe(false);
  });
});
