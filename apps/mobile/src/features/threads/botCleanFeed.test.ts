import { describe, expect, it } from "vite-plus/test";
import { MessageId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts";

import {
  BOT_TIMESTAMP_GAP_MS,
  classifyBotTimestampDay,
  computeBotTimestampSeparators,
  feedRowBubbleTimestamp,
  filterBotCleanFeedEntries,
} from "./botCleanFeed";
import type { ThreadFeedRow } from "./pending-thread-feed";

const runId = RunId.make("run-1");
const threadId = ThreadId.make("bot-env-1");

function userRow(id: string, createdAt: string, text = "Hello"): ThreadFeedRow {
  return {
    type: "message",
    id,
    createdAt,
    message: {
      id: MessageId.make(id),
      role: "user",
      text,
      createdAt,
      updatedAt: createdAt,
      streaming: false,
      runId,
      attachments: [],
      visibility: "local",
      sourceThreadId: threadId,
    },
  };
}

function assistantRow(id: string, createdAt: string, updatedAt = createdAt): ThreadFeedRow {
  return {
    type: "message",
    id,
    createdAt,
    message: {
      id: MessageId.make(id),
      role: "assistant",
      text: "Hi there",
      createdAt,
      updatedAt,
      streaming: false,
      runId,
      attachments: [],
      visibility: "local",
      sourceThreadId: threadId,
    },
  };
}

function sentRow(id: string, createdAt: string): ThreadFeedRow {
  return {
    type: "sent-message",
    id,
    createdAt,
    runId,
    itemId: TurnItemId.make(`item-${id}`),
    text: "Working on it",
  };
}

function compactionGroup(id: string, status: "running" | "completed" | "failed"): ThreadFeedRow {
  return {
    type: "activity-group",
    id,
    createdAt: "2026-06-10T10:00:00.000Z",
    runId,
    continuesWorkLog: false,
    activities: [
      {
        id: `act-${id}`,
        summary: "Context compaction",
        prominent: false,
        workEntry: {
          id: `act-${id}`,
          itemType: "compaction",
          label: "Context compaction",
          status,
        },
        projectedItem: {
          sourceThreadId: threadId,
          sourceItemId: TurnItemId.make(`item-${id}`),
          item: {
            id: TurnItemId.make(`item-${id}`),
            ordinal: 1,
            type: "compaction",
            status,
            runId,
            startedAt: "2026-06-10T10:00:00.000Z",
            updatedAt: "2026-06-10T10:00:00.000Z",
            summary: status === "failed" ? "Out of quota" : null,
          },
        },
      },
    ],
  } as unknown as ThreadFeedRow;
}

describe("filterBotCleanFeedEntries", () => {
  it("strips thinking, run-fold, pending-fold, and non-failed compaction rows while keeping messages and failed compaction", () => {
    const entries: ThreadFeedRow[] = [
      userRow("u1", "2026-06-10T10:00:00.000Z"),
      {
        type: "pending-fold",
        id: "pending-fold:u1",
        createdAt: "2026-06-10T10:00:01.000Z",
        messageId: MessageId.make("u1"),
      },
      {
        type: "run-fold",
        id: "run-fold:run-1",
        createdAt: "2026-06-10T10:00:02.000Z",
        runId,
        label: "Agents",
        expanded: false,
        agentsOnly: true,
      } as unknown as ThreadFeedRow,
      {
        type: "thinking",
        id: "thinking:run-1",
        createdAt: "2026-06-10T10:00:03.000Z",
        runId,
        label: "Thinking",
      },
      compactionGroup("c-running", "running"),
      compactionGroup("c-done", "completed"),
      compactionGroup("c-failed", "failed"),
      sentRow("s1", "2026-06-10T10:00:04.000Z"),
      assistantRow("a1", "2026-06-10T10:00:05.000Z"),
    ];

    const filtered = filterBotCleanFeedEntries(entries);
    expect(filtered.map((entry) => entry.id)).toEqual(["u1", "c-failed", "s1", "a1"]);
  });
});

describe("computeBotTimestampSeparators", () => {
  it("places a separator on the first bubble, after a gap >= threshold, and on a calendar day change", () => {
    const entries: ThreadFeedRow[] = [
      userRow("u1", "2026-06-10T10:00:00.000Z"),
      assistantRow("a1", "2026-06-10T10:01:00.000Z"),
      userRow("u2", "2026-06-10T10:15:59.000Z"),
      userRow("u3", "2026-06-10T10:31:00.000Z"),
      sentRow("s1", "2026-06-10T10:32:00.000Z"),
      userRow("u4", "2026-06-11T00:01:00.000Z"),
    ];

    const separators = computeBotTimestampSeparators(entries, {
      gapMs: BOT_TIMESTAMP_GAP_MS,
      timeZone: "UTC",
    });

    expect([...separators.keys()]).toEqual(["u1", "u3", "u4"]);
  });

  it("extracts timestamps for user, assistant, sent-message, and failed error rows only", () => {
    expect(feedRowBubbleTimestamp(userRow("u1", "2026-06-10T10:00:00.000Z"))).toBe(
      "2026-06-10T10:00:00.000Z",
    );
    expect(
      feedRowBubbleTimestamp(
        assistantRow("a1", "2026-06-10T10:00:00.000Z", "2026-06-10T10:02:00.000Z"),
      ),
    ).toBe("2026-06-10T10:02:00.000Z");
    expect(feedRowBubbleTimestamp(sentRow("s1", "2026-06-10T10:01:00.000Z"))).toBe(
      "2026-06-10T10:01:00.000Z",
    );
    expect(feedRowBubbleTimestamp(compactionGroup("c1", "failed"))).toBeNull();
    const errorGroup = {
      ...compactionGroup("e1", "failed"),
      activities: [
        {
          id: "act-e1",
          createdAt: "2026-06-10T10:05:00.000Z",
          summary: "Rate limited",
          prominent: true,
          workEntry: { id: "act-e1", itemType: "error", label: "Rate limited", status: "failed" },
          projectedItem: {
            sourceThreadId: threadId,
            sourceItemId: TurnItemId.make("item-e1"),
            item: {
              id: TurnItemId.make("item-e1"),
              ordinal: 1,
              type: "error",
              status: "failed",
              runId,
              startedAt: "2026-06-10T10:05:00.000Z",
              updatedAt: "2026-06-10T10:05:00.000Z",
              failure: {
                class: "usage_limit",
                message: "Rate limited",
                code: null,
                retryable: null,
              },
            },
          },
        },
      ],
    } as unknown as ThreadFeedRow;
    expect(feedRowBubbleTimestamp(errorGroup)).toBe("2026-06-10T10:05:00.000Z");
  });
});

describe("classifyBotTimestampDay", () => {
  it("distinguishes today, yesterday, and older accurately across a 25-hour DST fall-back day", () => {
    // 2026-11-01 is US DST fall-back day in America/New_York (25 hours long).
    // At 00:30 EDT on Nov 2 (05:30 UTC), subtracting 24h lands at 01:30 EDT on Nov 1 (05:30 UTC),
    // and at 00:30 EST on Nov 2 (05:30 UTC) vs Nov 1 23:30 EST (04:30 UTC).
    const nowMs = Date.parse("2026-11-02T05:30:00.000Z"); // Nov 2, 00:30 EST in America/New_York
    expect(
      classifyBotTimestampDay("2026-11-02T05:05:00.000Z", {
        nowMs,
        timeZone: "America/New_York",
      }),
    ).toBe("today");
    expect(
      classifyBotTimestampDay("2026-11-01T14:00:00.000Z", {
        nowMs,
        timeZone: "America/New_York",
      }),
    ).toBe("yesterday");
    expect(
      classifyBotTimestampDay("2026-10-31T23:00:00.000Z", {
        nowMs,
        timeZone: "America/New_York",
      }),
    ).toBe("older");
  });
});
