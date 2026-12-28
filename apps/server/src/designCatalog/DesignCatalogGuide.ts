import { blobUrl, rawUrl } from "./DesignCatalogUrls.ts";
import { DESIGN_CATALOG_REPOSITORY } from "./DesignCatalogTypes.ts";

export interface GuideSection {
  readonly name: string;
  readonly body: string;
}

export interface ParsedGuide {
  readonly title: string;
  readonly intro: string;
  readonly sections: ReadonlyArray<GuideSection>;
}

const ENTITIES: ReadonlyArray<readonly [string, string]> = [
  ["&#x27;", "'"],
  ["&#39;", "'"],
  ["&quot;", '"'],
  ["&lt;", "<"],
  ["&gt;", ">"],
  ["&amp;", "&"],
];

const decodeEntities = (value: string) =>
  ENTITIES.reduce((text, [from, to]) => text.replaceAll(from, to), value);

/**
 * A guide's relative links point inside the repository. They become absolute and pinned to
 * `revision`: pages open on GitHub, files open as raw bytes.
 */
function absoluteLinks(markdown: string, revision: string, guidePath: string): string {
  const base = new URL(rawUrl(revision, guidePath));
  const prefix = `/${DESIGN_CATALOG_REPOSITORY}/${revision}/`;
  return markdown.replace(/\]\(([^)\s]+)\)/g, (match, target: string) => {
    if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(target)) return match;
    let resolved: URL;
    try {
      resolved = new URL(target, base);
    } catch {
      return match;
    }
    if (!resolved.pathname.startsWith(prefix)) return match;
    const path = decodeURIComponent(resolved.pathname.slice(prefix.length));
    const absolute = path.endsWith(".md") ? blobUrl(revision, path) : rawUrl(revision, path);
    return `](${absolute}${resolved.hash})`;
  });
}

/** Drops what an agent cannot use: the nav line, image thumbnails and the image-only section. */
function stripChrome(markdown: string): string {
  return markdown
    .split("\n")
    .filter((line) => !line.startsWith("[Open UI]") && !/^\s*\[?<img\b/.test(line))
    .map((line) => line.replace(/<img\b[^>]*>/g, "").replace(/\[\s*\]\([^)]*\)/g, ""))
    .join("\n");
}

export function parseGuide(markdown: string, revision: string, guidePath: string): ParsedGuide {
  const cleaned = decodeEntities(absoluteLinks(stripChrome(markdown), revision, guidePath));
  const sections: Array<{ name: string; lines: Array<string> }> = [];
  const intro: Array<string> = [];
  let title = "";
  for (const line of cleaned.split("\n")) {
    if (line.startsWith("## ")) {
      sections.push({ name: line.slice(3).trim(), lines: [] });
    } else if (title === "" && line.startsWith("# ")) {
      title = line.slice(2).trim();
    } else {
      (sections.at(-1)?.lines ?? intro).push(line);
    }
  }
  const tidy = (lines: ReadonlyArray<string>) =>
    lines
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  return {
    title,
    intro: tidy(intro),
    sections: sections
      .map((section) => ({ name: section.name, body: tidy(section.lines) }))
      .filter((section) => section.body !== "" && section.name !== "Image references"),
  };
}

const DEFAULT_SECTIONS: ReadonlySet<string> = new Set([
  "behavior",
  "interaction anatomy",
  "implementation checks",
  "interaction vocabulary",
  "input and response",
  "patterns to study",
]);

export const DEFAULT_GUIDE_CHARS = 5_000;
export const FULL_GUIDE_CHARS = 12_000;

export interface RenderedGuide {
  readonly text: string;
  readonly truncated: boolean;
}

/**
 * The guide as compact markdown. By default only the sections that decide an implementation;
 * `full` adds the measurements table and every other section. Output is cut on a line.
 */
export function renderGuide(guide: ParsedGuide, full: boolean): RenderedGuide {
  const limit = full ? FULL_GUIDE_CHARS : DEFAULT_GUIDE_CHARS;
  const kept = guide.sections.filter(
    (section) => full || DEFAULT_SECTIONS.has(section.name.toLowerCase()),
  );
  const blocks = [
    guide.title === "" ? "" : `# ${guide.title}`,
    guide.intro,
    ...kept.map((section) => `## ${section.name}\n${section.body}`),
  ].filter((block) => block !== "");
  const joined = blocks.join("\n\n");
  if (joined.length <= limit) return { text: joined, truncated: false };
  const cut = joined.slice(0, limit);
  const lastLine = cut.lastIndexOf("\n");
  return { text: `${cut.slice(0, lastLine > 0 ? lastLine : limit)}\n…`, truncated: true };
}

const sectionBody = (guide: ParsedGuide, name: string) =>
  guide.sections.find((section) => section.name.toLowerCase() === name)?.body;

const clip = (value: string, limit: number) =>
  value.length <= limit ? value : `${value.slice(0, limit - 1).trimEnd()}…`;

/** The few lines that say what the interaction does and what to verify, for a ranked list. */
export function excerptGuide(guide: ParsedGuide): {
  behavior?: string;
  checks: ReadonlyArray<string>;
} {
  const behavior = sectionBody(guide, "behavior");
  const checks = (sectionBody(guide, "implementation checks") ?? "")
    .split("\n")
    .filter((line) => line.startsWith("- "))
    .slice(0, 2)
    .map((line) => clip(line.slice(2), 220));
  return { ...(behavior === undefined ? {} : { behavior: clip(behavior, 480) }), checks };
}
