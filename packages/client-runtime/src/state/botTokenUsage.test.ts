import {
  EnvironmentId,
  ThreadId,
  type BotPeerWorkSnapshot,
  type BotTokenUsage,
  type BotTokenUsageItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  assemblePairedBotTokenUsage,
  botTokenUsageBars,
  botTokenUsageFromPeerSnapshot,
  mergeBotTokenUsages,
} from "./botTokenUsage.ts";

const totals = (input: number, cacheRead: number, cacheWrite: number, output: number) => ({
  uncachedInputTokens: input,
  cachedInputTokens: cacheRead,
  cacheCreationTokens: cacheWrite,
  outputTokens: output,
  reasoningTokens: 0,
});

const item = (overrides: Partial<BotTokenUsageItem> & Pick<BotTokenUsageItem, "key" | "source">) =>
  ({
    title: null,
    threadId: null,
    status: null,
    model: null,
    runs: 1,
    totals: totals(0, 0, 0, 0),
    cacheWriteReported: true,
    costUsd: null,
    unpricedTurns: 0,
    unmeasuredTurns: 0,
    otherTokens: null,
    lastActivityAt: null,
    running: [],
    ...overrides,
  }) satisfies BotTokenUsageItem;

const usage = (overrides: Partial<BotTokenUsage>): BotTokenUsage => ({
  window: "24h",
  since: "2026-12-18T21:30:00.000Z",
  readAt: "2026-12-19T21:30:00.000Z",
  items: [],
  hours: [],
  remoteDelegations: [],
  pricing: "fresh",
  ...overrides,
});

describe("mergeBotTokenUsages (single machine)", () => {
  it("splits what the user asked for from the bot's own work, running counts and other requests included", () => {
    const summary = mergeBotTokenUsages([
      {
        environmentId: EnvironmentId.make("environment-local"),
        label: "Local",
        usage: usage({
          items: [
            item({
              key: "main",
              source: "main",
              totals: totals(10, 100, 5, 20),
              costUsd: 1.5,
              otherTokens: { inputTokens: 7, outputTokens: 3 },
            }),
            item({
              key: "routine:a",
              source: "routine",
              totals: totals(1, 10, 0, 2),
              costUsd: null,
            }),
            item({
              key: "delegation:b",
              source: "delegation",
              totals: totals(5, 50, 5, 10),
              costUsd: 0.5,
              running: [
                {
                  threadId: ThreadId.make("thread:b"),
                  startedAt: "2026-12-19T21:00:00.000Z",
                  totals: totals(1, 2, 3, 4),
                  costUsd: 0.25,
                  contextTokens: 9,
                },
              ],
            }),
          ],
        }),
      },
    ])!;
    expect(summary.multiMachine).toBe(false);
    expect(summary.live).toEqual({ asked: 135 + 10, own: 13 + 70 + 10, costUsd: 2.25 });
    expect(summary.tokens).toBe(135 + 10 + 13 + 70);
    expect(summary.otherTokens).toBe(10);
    expect(summary.costUsd).toBe(2);
    expect(summary.groups.map((group) => [group.source, group.costUsd])).toEqual([
      ["main", 1.5],
      ["routine", null],
      ["delegation", 0.5],
    ]);
    expect(summary.running).toHaveLength(1);
  });
});

describe("botTokenUsageBars", () => {
  it("folds the 25-hour day DST ends on into one local day", () => {
    const bars = botTokenUsageBars(
      usage({
        window: "7d",
        since: "2026-10-30T12:00:00.000Z",
        readAt: "2026-11-06T12:00:00.000Z",
        hours: [
          { hourStart: "2026-11-01T04:00:00.000Z", main: 1, routine: 0, delegation: 0 },
          { hourStart: "2026-11-02T04:00:00.000Z", main: 0, routine: 2, delegation: 0 },
          { hourStart: "2026-11-02T05:00:00.000Z", main: 0, routine: 0, delegation: 3 },
        ],
      }),
      "America/New_York",
    );
    expect(bars.map((bar) => bar.key)).toEqual([
      "2026-10-30",
      "2026-10-31",
      "2026-11-01",
      "2026-11-02",
      "2026-11-03",
      "2026-11-04",
      "2026-11-05",
      "2026-11-06",
    ]);
    expect(bars.find((bar) => bar.key === "2026-11-01")).toMatchObject({ main: 1, routine: 2 });
    expect(bars.find((bar) => bar.key === "2026-11-02")).toMatchObject({ delegation: 3 });
  });

  it("keeps the partial first and last hours of a rolling day", () => {
    const bars = botTokenUsageBars(
      usage({
        hours: [{ hourStart: "2026-12-18T21:00:00.000Z", main: 4, routine: 0, delegation: 0 }],
      }),
      "UTC",
    );
    expect(bars).toHaveLength(25);
    expect(bars[0]).toMatchObject({ key: "2026-12-18T21:00:00.000Z", main: 4 });
    expect(bars.at(-1)?.key).toBe("2026-12-19T21:00:00.000Z");
  });
});

describe("mergeBotTokenUsages", () => {
  const mbp4 = EnvironmentId.make("environment-mbp4");
  const mbp3 = EnvironmentId.make("environment-mbp3");
  const remoteThread = ThreadId.make("thread:remote-on-mbp3");

  const mbp4Usage = usage({
    since: "2026-12-18T21:30:00.000Z",
    readAt: "2026-12-19T21:30:00.000Z",
    items: [
      item({
        key: "main",
        source: "main",
        runs: 2,
        totals: totals(100, 500, 20, 80),
        costUsd: 2.0,
      }),
      item({
        key: "delegation:thread-a",
        source: "delegation",
        title: "Build feature",
        threadId: ThreadId.make("thread-a"),
        runs: 1,
        totals: totals(50, 200, 0, 50),
        costUsd: 0.75,
        running: [
          {
            threadId: ThreadId.make("thread-a"),
            startedAt: "2026-12-19T21:20:00.000Z",
            totals: totals(10, 0, 0, 5),
            costUsd: 0.1,
            contextTokens: 12_000,
          },
        ],
      }),
    ],
    hours: [{ hourStart: "2026-12-19T20:00:00.000Z", main: 700, routine: 0, delegation: 300 }],
    remoteDelegations: [
      { environmentId: mbp3, threadId: remoteThread, title: "Remote task", status: "completed" },
    ],
  });

  const mbp3Usage = usage({
    since: "2026-12-18T21:31:00.000Z",
    readAt: "2026-12-19T21:31:00.000Z",
    items: [
      item({
        key: "main",
        source: "main",
        runs: 0,
        totals: totals(0, 0, 0, 0),
        costUsd: null,
      }),
      item({
        key: `delegation:${remoteThread}`,
        source: "delegation",
        title: "Remote task",
        threadId: remoteThread,
        runs: 1,
        totals: totals(40, 100, 10, 50),
        costUsd: 0.5,
      }),
    ],
    hours: [
      { hourStart: "2026-12-19T20:00:00.000Z", main: 0, routine: 0, delegation: 200 },
      { hourStart: "2026-12-19T21:00:00.000Z", main: 0, routine: 50, delegation: 0 },
    ],
  });

  it("aggregates tokens, hours, machines, and running turns while filtering by machine", () => {
    const sources = [
      { environmentId: mbp4, label: "MBP4", usage: mbp4Usage },
      { environmentId: mbp3, label: "MBP3", usage: mbp3Usage },
    ];
    const combined = mergeBotTokenUsages(sources, "all")!;
    expect(combined.multiMachine).toBe(true);
    expect(combined.tokens).toBe(700 + 300 + 200);
    expect(combined.costUsd).toBe(3.25);
    expect(combined.live).toEqual({ asked: 700, own: 300 + 200 + 15, costUsd: 3.35 });
    expect(combined.machines.map((machine) => [machine.label, machine.tokens])).toEqual([
      ["MBP4", 1000],
      ["MBP3", 200],
    ]);
    // Idle standby `main` placeholder is suppressed when another machine has active main usage.
    expect(combined.groups.find((group) => group.source === "main")?.items).toHaveLength(1);
    expect(combined.hours).toEqual([
      { hourStart: "2026-12-19T20:00:00.000Z", main: 700, routine: 0, delegation: 500 },
      { hourStart: "2026-12-19T21:00:00.000Z", main: 0, routine: 50, delegation: 0 },
    ]);
    // Remote delegation already accounted for by MBP3 is dropped from the uncounted footnote.
    expect(combined.remoteDelegations).toEqual([]);
    expect(combined.running[0]).toMatchObject({ environmentId: mbp4, machineLabel: "MBP4" });

    // Filtering to one machine preserves multiMachine=true so the filter stays visible.
    const onlyMbp3 = mergeBotTokenUsages(sources, mbp3)!;
    expect(onlyMbp3.multiMachine).toBe(true);
    expect(onlyMbp3.tokens).toBe(200);
    expect(onlyMbp3.costUsd).toBe(0.5);
    expect(onlyMbp3.machines.map((machine) => machine.environmentId)).toEqual([mbp3]);
    expect(onlyMbp3.running).toEqual([]);
  });

  it("anchors the rolling window to the latest live read when merging an older offline snapshot", () => {
    const merged = mergeBotTokenUsages([
      {
        environmentId: mbp3,
        label: "MBP3",
        usage: usage({
          window: "24h",
          since: "2026-12-20T00:00:00.000Z",
          readAt: "2026-12-21T00:00:00.000Z",
        }),
      },
      {
        environmentId: mbp4,
        label: "MBP4",
        offline: true,
        snapshotAt: "2026-12-20T18:00:00.000Z",
        usage: usage({
          window: "24h",
          since: "2026-12-19T18:00:00.000Z",
          readAt: "2026-12-20T18:00:00.000Z",
          hours: [
            { hourStart: "2026-12-19T20:00:00.000Z", main: 999, routine: 0, delegation: 0 },
            { hourStart: "2026-12-20T12:00:00.000Z", main: 123, routine: 0, delegation: 0 },
          ],
        }),
      },
    ])!;
    expect(merged.since).toBe("2026-12-20T00:00:00.000Z");
    expect(merged.readAt).toBe("2026-12-21T00:00:00.000Z");
    const bars = botTokenUsageBars(merged, "UTC");
    expect(bars.find((bar) => bar.key === "2026-12-19T20:00:00.000Z")).toBeUndefined();
    expect(bars.find((bar) => bar.key === "2026-12-20T12:00:00.000Z")?.main).toBe(123);
  });
});

describe("botTokenUsageFromPeerSnapshot", () => {
  const mbp4 = EnvironmentId.make("environment-mbp4");
  const mbp3 = EnvironmentId.make("environment-mbp3");
  const delThread = ThreadId.make("thread:del-1");

  const snapshot: BotPeerWorkSnapshot = {
    version: 1,
    sourceEnvironmentId: mbp4,
    sourceMachineLabel: "MBP4",
    capturedAt: "2026-12-20T15:00:00.000Z",
    contentHash: "a".repeat(64),
    agents: [],
    tokenItems: [
      {
        key: "main",
        source: "main",
        title: null,
        threadId: null,
        status: null,
        model: "claude-opus-4-6",
        lastActivityAt: "2026-12-20T14:30:00.000Z",
      },
      {
        key: `delegation:${delThread}`,
        source: "delegation",
        title: "Refactor auth",
        threadId: delThread,
        status: "completed",
        model: "gpt-5.4",
        lastActivityAt: "2026-12-16T10:00:00.000Z",
      },
    ],
    tokenBuckets: [
      {
        hourStart: "2026-12-20T14:00:00.000Z",
        itemKey: "main",
        source: "main",
        runs: 2,
        totals: totals(100, 400, 50, 150),
        cacheWriteReported: true,
        costUsd: 1.25,
        unpricedTurns: 0,
        unmeasuredTurns: 0,
        otherTokens: { inputTokens: 10, outputTokens: 5 },
      },
      {
        hourStart: "2026-12-16T10:00:00.000Z",
        itemKey: `delegation:${delThread}`,
        source: "delegation",
        runs: 1,
        totals: totals(200, 800, 0, 100),
        cacheWriteReported: false,
        costUsd: 2.5,
        unpricedTurns: 0,
        unmeasuredTurns: 0,
        otherTokens: null,
      },
      {
        hourStart: "2026-12-01T08:00:00.000Z",
        itemKey: "main",
        source: "main",
        runs: 1,
        totals: totals(500, 0, 0, 500),
        cacheWriteReported: false,
        costUsd: 4.0,
        unpricedTurns: 0,
        unmeasuredTurns: 0,
        otherTokens: null,
      },
    ],
    pricing: "fresh",
  };

  it("slices 24h, 7d, and 30d rolling windows accurately from synced hourly buckets", () => {
    const nowIso = "2026-12-20T18:00:00.000Z";
    const day = botTokenUsageFromPeerSnapshot(snapshot, "24h", nowIso);
    expect(day.items).toHaveLength(1);
    expect(day.items[0]).toMatchObject({
      key: "main",
      runs: 2,
      costUsd: 1.25,
      otherTokens: { inputTokens: 10, outputTokens: 5 },
      running: [],
    });
    expect(day.hours).toEqual([
      { hourStart: "2026-12-20T14:00:00.000Z", main: 715, routine: 0, delegation: 0 },
    ]);

    const week = botTokenUsageFromPeerSnapshot(snapshot, "7d", nowIso);
    expect(week.items.map((entry) => entry.key)).toEqual(["main", `delegation:${delThread}`]);
    expect(week.items[1]).toMatchObject({
      title: "Refactor auth",
      costUsd: 2.5,
      model: "gpt-5.4",
    });

    const month = botTokenUsageFromPeerSnapshot(snapshot, "30d", nowIso);
    expect(month.items[0]?.costUsd).toBe(5.25);
    expect(month.hours).toHaveLength(3);
  });

  it("merges offline snapshot usage seamlessly with a live paired machine", () => {
    const nowIso = "2026-12-20T18:00:00.000Z";
    const offlineUsage = botTokenUsageFromPeerSnapshot(snapshot, "7d", nowIso);
    const liveUsage = usage({
      window: "7d",
      since: "2026-12-13T18:00:00.000Z",
      readAt: nowIso,
      items: [
        item({
          key: "main",
          source: "main",
          runs: 1,
          totals: totals(50, 0, 0, 50),
          costUsd: 0.5,
        }),
      ],
      hours: [{ hourStart: "2026-12-20T17:00:00.000Z", main: 100, routine: 0, delegation: 0 }],
    });

    const merged = mergeBotTokenUsages(
      [
        { environmentId: mbp3, label: "MBP3", usage: liveUsage },
        {
          environmentId: mbp4,
          label: "MBP4",
          usage: offlineUsage,
          offline: true,
          snapshotAt: snapshot.capturedAt,
        },
      ],
      "all",
    )!;
    expect(merged.multiMachine).toBe(true);
    expect(merged.tokens).toBe(100 + 715 + 1100);
    expect(merged.costUsd).toBe(4.25);
    expect(
      merged.machines.map((machine) => ({
        label: machine.label,
        offline: machine.offline,
        snapshotAt: machine.snapshotAt,
        tokens: machine.tokens,
      })),
    ).toEqual([
      { label: "MBP4", offline: true, snapshotAt: snapshot.capturedAt, tokens: 1815 },
      { label: "MBP3", offline: false, snapshotAt: null, tokens: 100 },
    ]);
  });
});

describe("assemblePairedBotTokenUsage", () => {
  const mbp4 = EnvironmentId.make("environment-mbp4");
  const mbp3 = EnvironmentId.make("environment-mbp3");
  const macMini = EnvironmentId.make("environment-mini");

  const makeSnapshot = (
    sourceEnvironmentId: EnvironmentId,
    label: string,
    capturedAt: string,
  ): BotPeerWorkSnapshot => ({
    version: 1,
    sourceEnvironmentId,
    sourceMachineLabel: label,
    capturedAt,
    contentHash: "a".repeat(64),
    agents: [],
    tokenItems: [],
    tokenBuckets: [
      {
        hourStart: "2026-12-20T14:00:00.000Z",
        itemKey: "main",
        source: "main",
        runs: 1,
        totals: totals(10, 20, 0, 30),
        cacheWriteReported: false,
        costUsd: 0.4,
        unpricedTurns: 0,
        unmeasuredTurns: 0,
        otherTokens: null,
      },
    ],
    pricing: "fresh",
  });

  it("anchors offline snapshots to the latest live read, falls back on failure, strips stale running turns, and includes snapshot-only peers", () => {
    const liveReadAt = "2026-12-20T18:00:00.000Z";
    const liveMbp4 = usage({
      window: "24h",
      readAt: liveReadAt,
      items: [item({ key: "main", source: "main", totals: totals(5, 0, 0, 5), costUsd: 0.1 })],
    });
    const staleDisconnectedMbp3 = usage({
      window: "24h",
      readAt: "2026-12-20T16:00:00.000Z",
      items: [
        item({
          key: "main",
          source: "main",
          totals: totals(1, 0, 0, 1),
          running: [
            {
              threadId: ThreadId.make("thread-stale"),
              startedAt: "2026-12-20T15:55:00.000Z",
              totals: totals(1, 0, 0, 1),
              costUsd: 0.05,
              contextTokens: 500,
            },
          ],
        }),
      ],
    });
    const miniSnapshot = makeSnapshot(macMini, "Mac mini", "2026-12-20T15:00:00.000Z");

    const assembled = assemblePairedBotTokenUsage({
      entries: [
        {
          environmentId: mbp4,
          label: "MBP4",
          connected: true,
          supported: true,
          active: true,
          waiting: false,
          data: liveMbp4,
          failure: null,
        },
        {
          environmentId: mbp3,
          label: "MBP3",
          connected: false,
          supported: true,
          active: false,
          waiting: false,
          data: staleDisconnectedMbp3,
          failure: null,
        },
      ],
      peerWorkSnapshots: [miniSnapshot],
      usageWindow: "24h",
      fallbackNowIso: "2026-12-20T17:00:00.000Z",
      formatError: (err) => String(err),
    });

    expect(assembled.supported).toBe(true);
    expect(assembled.active).toBe(true);
    expect(assembled.isPending).toBe(false);
    expect(assembled.effectiveNowIso).toBe(liveReadAt);
    expect(assembled.failures).toEqual([]);
    expect(assembled.machines).toEqual([
      { environmentId: mbp4, label: "MBP4", offline: false, snapshotAt: null },
      { environmentId: mbp3, label: "MBP3", offline: true, snapshotAt: "2026-12-20T16:00:00.000Z" },
      {
        environmentId: macMini,
        label: "Mac mini",
        offline: true,
        snapshotAt: "2026-12-20T15:00:00.000Z",
      },
    ]);
    // Disconnected supported peer drops stale in-flight running turns.
    expect(assembled.sources[1]?.usage.items[0]?.running).toEqual([]);
    // Snapshot-only peer is anchored to the latest live read.
    expect(assembled.sources[2]?.usage.readAt).toBe(liveReadAt);
  });

  it("reports failures only when a connected machine fails with no cached snapshot fallback", () => {
    const assembled = assemblePairedBotTokenUsage({
      entries: [
        {
          environmentId: mbp4,
          label: "MBP4",
          connected: true,
          supported: true,
          active: false,
          waiting: false,
          data: null,
          failure: { _tag: "some", error: "timeout" },
        },
      ],
      peerWorkSnapshots: [],
      usageWindow: "24h",
      fallbackNowIso: "2026-12-20T17:00:00.000Z",
      formatError: (err) => `failed: ${err}`,
    });

    expect(assembled.sources).toEqual([]);
    expect(assembled.failures).toEqual([
      { environmentId: mbp4, label: "MBP4", error: "failed: timeout" },
    ]);
  });
});
