import { DEFAULT_THREAD_DELIVERY_STATUS_RULES } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildThreadDeliveryStatusPrompt } from "./threadDeliveryStatusPrompt.ts";

const rules = DEFAULT_THREAD_DELIVERY_STATUS_RULES.map((rule) => ({
  id: rule.id,
  label: rule.label,
  condition: rule.condition,
  persistAcrossTurns: rule.persistAcrossTurns,
}));

describe("buildThreadDeliveryStatusPrompt", () => {
  it("omits linked PR sections and instructions when no PRs are linked", () => {
    const { prompt } = buildThreadDeliveryStatusPrompt({
      assistantMessage: "Committed locally. Should I push?",
      rules,
    });

    expect(prompt).not.toContain("Linked pull requests");
    expect(prompt).not.toContain("When all linked pull requests are merged");
  });

  it("summarizes all-merged linked PRs and marks merges after the latest reply", () => {
    const { prompt } = buildThreadDeliveryStatusPrompt({
      assistantMessage: "Opened PR #10 and PR #11 for review.",
      assistantMessageAt: "2026-12-20T10:00:00.000Z",
      linkedPullRequests: [
        {
          repository: "kargnas/t3code",
          number: 10,
          title: "First layer",
          state: "merged",
          isDraft: false,
          mergedAt: "2026-12-20T10:15:00.000Z",
          syncedAt: "2026-12-20T10:16:00.000Z",
        },
        {
          repository: "kargnas/t3code",
          number: 11,
          title: "Second layer",
          state: "merged",
          isDraft: false,
          mergedAt: "2026-12-20T10:20:00.000Z",
          syncedAt: "2026-12-20T10:21:00.000Z",
        },
      ],
      rules,
    });

    expect(prompt).toContain("Linked pull requests (current live state):");
    expect(prompt).toContain(
      "Summary: All 2 linked pull request(s) are merged (no open pull requests remain).",
    );
    expect(prompt).toContain(
      '- kargnas/t3code#11 | state: merged | title: "Second layer" | mergedAt: 2026-12-20T10:20:00.000Z (after latest message)',
    );
    expect(prompt).toContain("Latest assistant message (at 2026-12-20T10:00:00.000Z):");
    expect(prompt).toContain("When all linked pull requests are merged");
  });

  it("orders open and unsynced PRs ahead of merged ones and notes draft, review, checks, and sync freshness", () => {
    const { prompt } = buildThreadDeliveryStatusPrompt({
      assistantMessage: "Merged PR #10 and started follow-up PR #12.",
      assistantMessageAt: "2026-12-20T10:00:00.000Z",
      linkedPullRequests: [
        {
          repository: "kargnas/t3code",
          number: 10,
          title: "Landed work",
          state: "merged",
          isDraft: false,
          mergedAt: "2026-12-20T09:50:00.000Z",
          syncedAt: "2026-12-20T09:55:00.000Z",
        },
        {
          repository: "kargnas/t3code",
          number: 12,
          title: "Follow-up work",
          state: "open",
          isDraft: true,
          reviewDecision: "review-required",
          checksState: "pending",
          updatedAt: "2026-12-20T10:05:00.000Z",
          syncedAt: "2026-12-20T10:06:00.000Z",
        },
        {
          repository: "kargnas/t3code",
          number: 13,
          state: "unknown",
        },
      ],
      rules,
    });

    expect(prompt).toContain("Summary: 1 open (1 draft), 1 merged, 0 closed, 1 unsynced.");
    expect(prompt).toContain(
      '- kargnas/t3code#12 | state: open (draft) | title: "Follow-up work" | review: review-required | checks: pending | updatedAt: 2026-12-20T10:05:00.000Z (after latest message) | snapshot (synced after latest message)',
    );
    expect(prompt).toContain("- kargnas/t3code#13 | state: unknown (not synced yet)");
    expect(prompt.indexOf("kargnas/t3code#12")).toBeLessThan(prompt.indexOf("kargnas/t3code#13"));
    expect(prompt.indexOf("kargnas/t3code#13")).toBeLessThan(prompt.indexOf("kargnas/t3code#10"));
  });

  it("summarizes closed-without-merging PRs clearly", () => {
    const { prompt } = buildThreadDeliveryStatusPrompt({
      assistantMessage: "Opened PR #20 for review.",
      assistantMessageAt: "2026-12-20T10:00:00.000Z",
      linkedPullRequests: [
        {
          repository: "kargnas/t3code",
          number: 20,
          title: "Abandoned experiment",
          state: "closed",
          isDraft: false,
          closedAt: "2026-12-20T11:00:00.000Z",
          syncedAt: "2026-12-20T11:01:00.000Z",
        },
      ],
      rules,
    });

    expect(prompt).toContain(
      "Summary: All 1 linked pull request(s) are closed without merging (no open pull requests remain).",
    );
    expect(prompt).toContain("closedAt: 2026-12-20T11:00:00.000Z (after latest message)");
  });
});
