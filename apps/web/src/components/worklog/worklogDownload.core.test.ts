import { expect, it } from "vite-plus/test";
import { groupWorklogEntries } from "@t3tools/shared/worklogGrouping.core";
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
