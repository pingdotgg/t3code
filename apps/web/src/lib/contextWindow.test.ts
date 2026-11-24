import { describe, expect, it } from "vite-plus/test";
import type { ThreadStructureTurnItem } from "@t3tools/client-runtime/state/shell";
import { OrchestrationV2ProviderTurnTokenUsage } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { formatContextWindowCompactionMessage } from "../components/chat/compaction.logic";
import * as DateTime from "effect/DateTime";
import { ContextTransferId, ProviderThreadId, RunId, ThreadId } from "@t3tools/contracts";
import { makeThreadProjectionFixture } from "../test-fixtures";
import { formatContextWindowTokens } from "./contextWindow";
import {
  deriveLatestContextWindowSnapshot,
  latestProviderTurnTokenUsage,
  shouldOfferResumeCompaction,
} from "@t3tools/client-runtime/state/context-window";

const decodeTokenUsage = Schema.decodeSync(OrchestrationV2ProviderTurnTokenUsage);

const compactionEntry = (providerThreadId: string | null) =>
  ({
    item: {
      id: "compaction-1" as never,
      threadId: "thread-1" as never,
      runId: null,
      nodeId: null,
      providerThreadId: providerThreadId as never,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"),
      type: "compaction",
      driver: null,
      beforeTokenCount: 10_000,
      afterTokenCount: 2_000,
    },
  }) satisfies { item: ThreadStructureTurnItem };

describe("V2 context window presentation", () => {
  it("prefers a completed compaction over usage reported before it", () => {
    const usageBeforeCompaction = decodeTokenUsage({
      usedTokens: 985_000,
      maxTokens: 1_000_000,
      updatedAt: "2026-06-19T23:55:00.000Z",
    });
    const snapshot = deriveLatestContextWindowSnapshot(
      [compactionEntry(null)],
      usageBeforeCompaction,
    );
    expect(snapshot?.usedTokens).toBe(2_000);
    expect(snapshot?.maxTokens).toBe(1_000_000);

    // A report in the compaction's own millisecond is the provider's post-compaction usage.
    const reportedWithCompaction = decodeTokenUsage({
      usedTokens: 2_000,
      maxTokens: 1_000_000,
      autoCompactThreshold: 900_000,
      updatedAt: "2026-06-20T00:00:00.000Z",
    });
    expect(
      deriveLatestContextWindowSnapshot([compactionEntry(null)], reportedWithCompaction)
        ?.autoCompactThreshold,
    ).toBe(900_000);

    const { afterTokenCount: _, ...withoutCount } = compactionEntry(null).item;
    expect(
      deriveLatestContextWindowSnapshot([{ item: withoutCount }], usageBeforeCompaction),
    ).toBeNull();
    // A metadata-only provider thread update reports no usage, so an older count stays hidden.
    const olderCompaction = {
      item: {
        ...compactionEntry(null).item,
        updatedAt: DateTime.makeUnsafe("2026-06-19T00:00:00.000Z"),
      },
    };
    expect(
      deriveLatestContextWindowSnapshot([olderCompaction, { item: withoutCount }], null, {
        id: ProviderThreadId.make("thread"),
        contextUsage: null,
        updatedAt: DateTime.makeUnsafe("2026-06-21T00:00:00.000Z"),
      }),
    ).toBeNull();
  });
});

describe("live provider-turn usage (#8144)", () => {
  it("prefers the provider's live report over compaction items", () => {
    const usage = decodeTokenUsage({
      usedTokens: 42_000,
      maxTokens: 200_000,
      inputTokens: 40_000,
      outputTokens: 2_000,
      autoCompactThreshold: 150_000,
      updatedAt: "2026-08-27T00:00:00.000Z",
    });
    const snapshot = deriveLatestContextWindowSnapshot([], usage);
    expect(snapshot).not.toBeNull();
    expect(snapshot?.usedTokens).toBe(42_000);
    expect(snapshot?.maxTokens).toBe(200_000);
    expect(snapshot?.remainingTokens).toBe(158_000);
    expect(snapshot?.usedPercentage).toBe(21);
    expect(snapshot?.autoCompactThreshold).toBe(150_000);
    expect(formatContextWindowCompactionMessage(snapshot?.autoCompactThreshold)).toBe(
      "Compacts automatically at about 150,000 tokens.",
    );
  });
});

describe("latestProviderTurnTokenUsage", () => {
  it("picks the newest report, not the last turn in snapshot order", () => {
    const providerThreadId = ProviderThreadId.make("provider-thread");
    const usage = (usedTokens: number, updatedAt: string) => ({
      providerThreadId,
      tokenUsage: { usedTokens, updatedAt },
    });
    const latest = latestProviderTurnTokenUsage([
      usage(300_000, "2026-06-20T12:00:00.000Z"),
      { providerThreadId },
      usage(90_000, "2026-06-20T09:00:00.000Z"),
    ]);
    expect(latest?.usedTokens).toBe(300_000);
  });

  const sourceUsage = {
    usedTokens: 513_000,
    maxTokens: 1_000_000,
    promptCacheTtlMs: 5 * 60_000,
    updatedAt: "2026-10-19T12:00:00.000Z",
  };
  function forkProjection() {
    const projection = makeThreadProjectionFixture();
    const sourceThreadId = ThreadId.make("parent");
    const runId = RunId.make("fork-point");
    return {
      thread: {
        ...projection.thread,
        forkedFrom: { type: "run" as const, threadId: sourceThreadId, runId },
      },
      contextTransfers: [
        {
          id: ContextTransferId.make("fork-transfer"),
          type: "fork" as const,
          sourceThreadId,
          targetThreadId: projection.thread.id,
          sourcePoint: { threadId: sourceThreadId, runId },
          basePoint: null,
          sourceProviderInstanceId: projection.thread.modelSelection.instanceId,
          sourceTokenUsage: sourceUsage,
          targetProviderInstanceId: null,
          targetRunId: null,
          status: "pending" as const,
          resolution: null,
          createdBy: "user" as const,
          error: null,
          createdAt: projection.updatedAt,
          updatedAt: projection.updatedAt,
          consumedAt: null,
        },
      ],
    };
  }

  it("keeps fork-point context and its cache expiry before the fork reports usage", () => {
    const usage = latestProviderTurnTokenUsage([], forkProjection());
    expect(usage).toEqual(sourceUsage);
    const snapshot = deriveLatestContextWindowSnapshot([], usage);
    expect(snapshot?.usedTokens).toBe(513_000);
    expect(
      shouldOfferResumeCompaction({
        provider: "claudeAgent",
        usedTokens: snapshot?.usedTokens,
        updatedAt: snapshot?.updatedAt,
        promptCacheTtlMs: usage?.promptCacheTtlMs,
        now: "2026-10-19T12:06:00.000Z",
      }),
    ).toBe(true);
  });

  it("keeps percentage-only provider context usage without inventing tokens", () => {
    const providerThread = {
      id: ProviderThreadId.make("kiro-thread"),
      contextUsage: {
        usedPercentage: 9.38,
      },
      updatedAt: DateTime.makeUnsafe("2026-10-19T12:10:00.000Z"),
    };

    expect(
      deriveLatestContextWindowSnapshot(
        [],
        latestProviderTurnTokenUsage([], null, providerThread),
        providerThread,
      ),
    ).toMatchObject({
      usedTokens: null,
      maxTokens: null,
      usedPercentage: 9.38,
      remainingPercentage: 90.62,
    });
  });
});

describe("formatContextWindowTokens", () => {
  it("rounds exact half-step token counts up in both units", () => {
    expect(
      [1_149, 1_150, 1_151, 9_950, 999_499, 999_500, 9_950_000].map((value) =>
        formatContextWindowTokens(value, "en"),
      ),
    ).toEqual(["1.1k", "1.2k", "1.2k", "10k", "999k", "1m", "10m"]);
  });

  it("uses the formatting locale's decimal separator for fractional values", () => {
    expect(
      [1_500, 12_000, 1_500_000].map((value) => formatContextWindowTokens(value, "de")),
    ).toEqual(["1,5k", "12k", "1,5m"]);
  });
});
