import type { Section, SpecWorkspace } from "@t3tools/shared/sakuban";

const SAKUBAN_SEARCH_LIMIT = 30;

export function rankSearchSections(
  workspace: SpecWorkspace | null,
  query: string,
  limit = SAKUBAN_SEARCH_LIMIT,
): ReadonlyArray<Section> {
  if (!workspace || limit <= 0) return [];
  const normalized = query.trim().toLowerCase();
  if (!normalized) {
    return workspace.sections.slice(0, limit);
  }

  const tier0: Section[] = [];
  const tier1: Section[] = [];
  const tier2: Section[] = [];
  const tier3: Section[] = [];

  for (const section of workspace.sections) {
    const title = section.title.toLowerCase();
    if (title.startsWith(normalized)) {
      tier0.push(section);
      continue;
    }
    if (title.includes(normalized)) {
      tier1.push(section);
      continue;
    }
    const chapter = workspace.chapterByKey.get(section.chapterKey);
    const chapterTitle = chapter?.title.toLowerCase() ?? "";
    const chapterPath = chapter?.path.toLowerCase() ?? "";
    if (
      section.ref.toLowerCase().includes(normalized) ||
      chapterTitle.includes(normalized) ||
      chapterPath.includes(normalized)
    ) {
      tier2.push(section);
      continue;
    }
    if (section.body.toLowerCase().includes(normalized)) {
      tier3.push(section);
    }
  }

  return [...tier0, ...tier1, ...tier2, ...tier3].slice(0, limit);
}
