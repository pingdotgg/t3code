import { buildFileLinkParentSuffixByPath, fileLinkLabel } from "@t3tools/shared/fileLinks";
import {
  extractInlineCodeSpans,
  extractMarkdownLinkHrefs,
  INLINE_CODE_FILE_LINK_REGEX,
  isInlineCodeFileLink,
  parseMarkdownFileLink,
  resolveMarkdownFileLink,
  safeDecodeURIComponent,
} from "@t3tools/shared/markdownLinks";
import { markdownWithProseFileLinks } from "@t3tools/shared/markdownProseFileLinks";
import { createMarkdownBlockFold } from "@t3tools/shared/markdownStreamBlocks";
import { isWindowsDrivePath } from "@t3tools/shared/path";

const NO_LABELS: ReadonlyMap<string, string> = new Map();
const NO_SUFFIXES: ReadonlyMap<string, string> = new Map();

/** The URL's file name, at most cut short, so two links to one name always compare equal. */
function roughFileName(url: string): string {
  const name = /([^\\/]*)[\\/]*$/.exec(url)![1]!;
  return safeDecodeURIComponent(name)
    .replace(/[:#?].*$/, "")
    .normalize("NFC");
}

/**
 * Labels with a folder for the links in one message whose file shares its name with another.
 * Every other link keeps its plain `fileLinkLabel` and is not in the map.
 */
export function sameNameFileLinkLabels(
  urls: Iterable<string>,
  options: {
    /** Relative links resolve against it, so `src/a.ts` and its absolute path are one file. */
    readonly cwd: string | null | undefined;
    /** `false` when the host keeps `C:\x` as text, which then takes no part in naming. */
    readonly windowsDrivePaths: boolean | undefined;
  },
): ReadonlyMap<string, string> {
  // Resolving a link costs far more than comparing names, and few messages repeat one.
  const urlsByName = new Map<string, Set<string>>();
  for (const url of urls) {
    const name = roughFileName(url);
    const group = urlsByName.get(name);
    if (group) group.add(url);
    else urlsByName.set(name, new Set([url]));
  }
  const candidates = [...urlsByName.values()].flatMap((group) =>
    group.size > 1 ? [...group] : [],
  );
  if (candidates.length === 0) return NO_LABELS;
  const files = new Map<string, NonNullable<ReturnType<typeof parseMarkdownFileLink>>>();
  for (const url of candidates) {
    const file =
      resolveMarkdownFileLink(url, options.cwd ?? undefined)?.position ??
      parseMarkdownFileLink(url);
    if (!file || (options.windowsDrivePaths === false && isWindowsDrivePath(file.path))) continue;
    files.set(url, file);
  }
  const suffixes = buildFileLinkParentSuffixByPath(Array.from(files.values(), (file) => file.path));
  if (suffixes.size === 0) return NO_LABELS;
  const labels = new Map<string, string>();
  for (const [url, file] of files) {
    const label = fileLinkLabel(file, suffixes);
    if (label !== fileLinkLabel(file, NO_SUFFIXES)) labels.set(url, label);
  }
  return labels;
}

/** Destinations and inline code spans the native renderers link, as they will see their URLs. */
export function markdownLinkTargets(markdown: string) {
  // Bare file paths in prose become links, so their destinations are found the way they are made.
  const linked = markdownWithProseFileLinks(markdown);
  return {
    hrefs: linked.includes("](") ? extractMarkdownLinkHrefs(linked) : [],
    codeSpans: markdown.includes("`")
      ? extractInlineCodeSpans(markdown).filter((span) =>
          isInlineCodeFileLink(span, INLINE_CODE_FILE_LINK_REGEX),
        )
      : [],
  };
}

const linkTargetUrls = (markdown: string) => {
  const { hrefs, codeSpans } = markdownLinkTargets(markdown);
  return [...hrefs, ...codeSpans];
};

const foldLinkUrls = createMarkdownBlockFold(linkTargetUrls, (blocks) => new Set(blocks.flat()));

/** The link URLs of a whole message, for a client that draws it in pieces. */
export function markdownLinkTargetUrls(markdown: string): ReadonlySet<string> {
  const blocks = foldLinkUrls(markdown);
  return new Set([...(blocks?.finished ?? []), ...linkTargetUrls(blocks?.tail ?? markdown)]);
}
