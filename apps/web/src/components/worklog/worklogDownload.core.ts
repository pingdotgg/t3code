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
    readonly localEnvironmentId: string | null;
  },
): string {
  const singleEnvironment = new Set(blocks.map((block) => block.environmentId)).size === 1;
  return generateWorklogIcalFeed(
    blocks.map((block) => ({
      id: getWorklogBlockCalendarId(block),
      environmentId: block.environmentId,
      uidOwnership:
        singleEnvironment || block.environmentId === options.localEnvironmentId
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
