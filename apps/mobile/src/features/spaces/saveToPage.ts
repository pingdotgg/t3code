import { spaceSaveToPageModes } from "@t2code/client-runtime/spaces";
import type {
  SpacePageId,
  SpacePageSessionsResult,
  SpacePageSummary,
  SpaceSummary,
} from "@t2code/contracts/spaces";

export const SAVE_PAGE_ROWS = 8;

export const saveToPageAvailable = (capability: Parameters<typeof spaceSaveToPageModes>[0]) => {
  const modes = spaceSaveToPageModes(capability);
  return modes.create || modes.append;
};

/** Live pages from search hits or recents, one row per page, in order. */
export function savePageChoices(
  hits: ReadonlyArray<{ readonly page: SpacePageSummary }>,
  max = SAVE_PAGE_ROWS,
): SpacePageSummary[] {
  const seen = new Set<SpacePageId>();
  const rows: SpacePageSummary[] = [];
  for (const { page } of hits) {
    if (page.trash || seen.has(page.id)) continue;
    seen.add(page.id);
    rows.push(page);
    if (rows.length === max) break;
  }
  return rows;
}

export const defaultSaveSpace = (spaces: ReadonlyArray<SpaceSummary>): SpaceSummary | null =>
  spaces.find((space) => space.isDefault) ?? spaces[0] ?? null;

/** Whether the session's agent changed this page, from the sessions listed for that session. */
export const editedInSession = (
  sessions: Pick<SpacePageSessionsResult, "items"> | null | undefined,
  pageId: SpacePageId | undefined,
) =>
  pageId !== undefined &&
  (sessions?.items.some((item) => item.pageId === pageId && item.reasons.includes("edited")) ??
    false);
