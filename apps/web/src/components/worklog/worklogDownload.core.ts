import { generateWorklogIcalFeed } from "@t3tools/shared/icalGenerator.core";
import {
  getWorklogBlockCalendarId,
  type MergedWorklogCoreBlock,
} from "@t3tools/shared/worklogGrouping.core";

export function generateWorklogDownload(
  blocks: ReadonlyArray<MergedWorklogCoreBlock>,
  options: {
    readonly timeZone: string;
    readonly generatedAt: number;
    readonly localStoreEntries: ReadonlyArray<{
      readonly id: string;
      readonly environmentId: string;
      readonly queriedEnvironmentId?: string | undefined;
    }>;
  },
): string {
  const singleEnvironment =
    new Set(blocks.map((block) => block.queriedEnvironmentId ?? block.environmentId)).size === 1;
  const localEntryIds = new Set(
    options.localStoreEntries.map((entry) =>
      JSON.stringify([entry.queriedEnvironmentId, entry.environmentId, entry.id]),
    ),
  );
  return generateWorklogIcalFeed(
    blocks.map((block) => ({
      id: getWorklogBlockCalendarId(block),
      environmentId:
        block.queriedEnvironmentId === undefined
          ? block.environmentId
          : JSON.stringify([block.queriedEnvironmentId, block.environmentId]),
      uidOwnership:
        singleEnvironment ||
        block.entryIds.every((id) =>
          localEntryIds.has(JSON.stringify([block.queriedEnvironmentId, block.environmentId, id])),
        )
          ? "legacy"
          : "scoped",
      provider: block.provider,
      title: block.title,
      startedAt: block.startedAt,
      endedAt: block.endedAt,
      durationMs: block.durationMs,
      turnCount: block.turnCount,
      status: block.status,
      source: block.source,
      threadRole: block.threadRole,
      ...(block.projectTitle !== undefined ? { projectTitle: block.projectTitle } : {}),
      ...(block.summary !== undefined ? { summary: block.summary } : {}),
      stats: block.stats,
      ...(block.threadUrl !== undefined ? { threadUrl: block.threadUrl } : {}),
    })),
    {
      calendarName: "T3 Code Agent Worklog",
      timeZone: options.timeZone,
      generatedAt: options.generatedAt,
    },
  );
}
