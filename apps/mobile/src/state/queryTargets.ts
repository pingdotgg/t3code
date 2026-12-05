export function normalizeComposerPathSearchQuery(query: string | null): string | null {
  return query?.trim() ?? null;
}
