import { trimAsciiWhitespace } from "@t3tools/contracts/baseSchemas";

// Prefer a literal filename only if it resolves to a chapter in the reading order.
export function resolveEpubLocation(
  base: string,
  href: string,
  current: number | undefined,
  chapterIndex: ReadonlyMap<string, number>,
  lookup: (path: string) => string | null,
) {
  const [path, fragment] = href.trim().split(/#(.*)/s);
  const samePage = !path || path.startsWith("?");
  const rawPath = href.split("#", 1)[0]!;
  const chapter = (candidate: string) => {
    const target = lookup(candidate);
    return target ? chapterIndex.get(target) : undefined;
  };
  const literal = trimAsciiWhitespace(rawPath);
  const trimmed = rawPath.trim();
  const index = samePage
    ? (current ?? chapterIndex.get(base))
    : (chapter(literal) ?? (literal !== trimmed ? chapter(trimmed) : undefined));
  if (index === undefined) return;
  let anchor = fragment;
  if (anchor) {
    try {
      anchor = decodeURIComponent(anchor);
    } catch {
      // Some books use unescaped percent signs in IDs.
    }
  }
  return { index, ...(anchor ? { anchor } : {}) };
}
