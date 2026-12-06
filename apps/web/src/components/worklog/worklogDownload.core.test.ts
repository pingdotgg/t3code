import { EnvironmentId, AgentWorklogEntry } from "@t3tools/contracts";
import { mergeEnvironmentWorklogs } from "@t3tools/client-runtime/state/worklog";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { getWorklogBlockEntries, groupWorklogEntries } from "@t3tools/shared/worklogGrouping.core";
import { generateWorklogDownload } from "./worklogDownload.core";

it("preserves legacy UIDs for single-environment downloads and local entries alongside peers", () => {
  const blocks = groupWorklogEntries(
    ["backfilled-label", "peer"].map((environmentId) => ({
      id: "existing",
      environmentId,
      source: "t3_run" as const,
      projectId: null,
      threadId: null,
      threadRole: "standard" as const,
      provider: "codex",
      title: environmentId,
      status: "completed" as const,
      startedAt: "2026-11-22T09:00:00.000Z",
      endedAt: "2026-11-22T10:00:00.000Z",
      turnCount: 1,
      stats: {
        changedFilesCount: 0,
        commandsCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        estimatedCostUsd: 0,
      },
    })),
    { mode: "raw" },
  );
  const options = {
    timeZone: "UTC",
    generatedAt: 0,
    localStoreEntries: [{ id: "existing", environmentId: "backfilled-label" }],
  };
  for (const block of blocks) {
    expect(generateWorklogDownload([block], options)).toContain("UID:existing@t3.codes");
  }
  const combined = generateWorklogDownload(blocks, options).replace(/\r\n /g, "");
  expect(combined.match(/^UID:.*$/gm)).toEqual([
    "UID:existing@t3.codes",
    "UID:006500780069007300740069006e0067:env:0070006500650072@env.t3.codes",
  ]);
});

const decodeWorklogEntry = Schema.decodeUnknownSync(AgentWorklogEntry);

it.each([
  ["raw", "env-c"],
  ["merged", "env-c"],
  ["raw", "env-b"],
  ["merged", "env-b"],
] as const)(
  "keeps primary backfill distinct from matching peer rows in %s downloads with third-server label %s",
  (mode, thirdLabel) => {
    const entriesByEnvironment = ["env-a", "env-b", "env-c"].map((server, index) => ({
      environmentId: EnvironmentId.make(server),
      entries: [
        decodeWorklogEntry({
          id: "existing",
          environmentId: index === 2 ? thirdLabel : "env-b",
          source: "t3_run",
          projectId: null,
          threadId: "shared-thread",
          runId: "shared-run",
          threadRole: "standard",
          provider: "codex",
          title: server,
          status: "completed",
          startedAt: "2026-11-22T09:00:00.000Z",
          endedAt: "2026-11-22T10:00:00.000Z",
          durationMs: 3600000,
          turnCount: 1,
          stats: {
            changedFilesCount: 0,
            commandsCount: 0,
            inputTokens: 0,
            outputTokens: 0,
            cachedTokens: 0,
            estimatedCostUsd: 0,
          },
        }),
      ],
    }));
    const merged = mergeEnvironmentWorklogs({ entriesByEnvironment, mode, timeZone: "UTC" });
    expect(merged.entries).toHaveLength(3);
    expect(merged.blocks).toHaveLength(3);
    for (const block of merged.blocks) {
      expect(getWorklogBlockEntries(merged.entries, block).map((entry) => entry.title)).toEqual([
        block.title,
      ]);
    }
    expect(new Set(merged.blocks.map((block) => block.id)).size).toBe(3);
    expect(merged.dailySummaries[0]?.sliceCount).toBe(3);
    expect(merged.stats.totalEntriesCount).toBe(3);
    const feed = generateWorklogDownload(merged.blocks, {
      timeZone: "UTC",
      generatedAt: 0,
      localStoreEntries: mergeEnvironmentWorklogs({
        entriesByEnvironment: entriesByEnvironment.slice(0, 1),
        mode: "raw",
        timeZone: "UTC",
      }).entries,
    }).replace(/\r\n /g, "");
    const uids = Object.fromEntries(
      feed
        .split("BEGIN:VEVENT\r\n")
        .slice(1)
        .map((event) => [event.match(/^SUMMARY:(.*)\r$/m)![1], event.match(/^UID:(.*)\r$/m)![1]]),
    );
    expect(uids["[cx] env-a"]).toBe("existing@t3.codes");
    expect(uids["[cx] env-b"]).toMatch(/@env\.t3\.codes$/);
    expect(new Set(Object.values(uids)).size).toBe(3);
  },
);
