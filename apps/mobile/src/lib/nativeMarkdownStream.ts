import { markdownWithWholeDisplayMath } from "@t3tools/shared/markdownDisplayMath";
import { extractMarkdownLinkHrefs } from "@t3tools/shared/markdownLinks";
import { mayShareUnfinishedHtmlTag } from "@t3tools/shared/markdownNativeAutolinks";
import { createMarkdownBlockFold } from "@t3tools/shared/markdownStreamBlocks";
import {
  type FileLinkChecks,
  fileLinkChecks,
  markdownForNativeParsing,
  markdownForNativeRendering,
  markdownHasHtml,
  markdownWithFileEmbeds,
  markdownWithInlineFileLinks,
  markdownWithTableBreaks,
  markdownWithTextDirection,
} from "./markdownDocument";

export interface NativeMarkdownOptions {
  readonly fileLink: RegExp | undefined;
  readonly math: boolean;
  readonly fileEmbedLabel?: ((href: string, standalone: boolean) => string | null) | undefined;
}

export interface NativeMarkdown {
  readonly markdown: string;
  readonly fileHrefs: ReadonlySet<string>;
  readonly inlineFileHrefs: ReadonlySet<string>;
  readonly linkedHrefs: ReadonlySet<string>;
  /** The inline code URLs that no link shares, which native draws as written. */
  readonly inlineCodeHrefs: ReadonlySet<string>;
}

const NO_FILE_HREFS: ReadonlySet<string> = new Set();

/** Native variants are keyed by URL, so a link to the same file gives a code span its pill. */
function asWritten({
  inlineFileHrefs,
  linkedHrefs,
}: Pick<NativeMarkdown, "inlineFileHrefs" | "linkedHrefs">): ReadonlySet<string> {
  return linkedHrefs.size === 0
    ? inlineFileHrefs
    : new Set([...inlineFileHrefs].filter((url) => !linkedHrefs.has(url)));
}

/**
 * The Markdown the native renderer draws, from one pass over all of `markdown`. A block of a
 * longer document passes that document's file link checks.
 */
export function wholeNativeMarkdown(
  source: string,
  { fileLink, math, fileEmbedLabel }: NativeMarkdownOptions,
  documentChecks?: FileLinkChecks,
): NativeMarkdown {
  const markdown = math ? markdownWithWholeDisplayMath(source, true) : source;
  const links = {
    inlineFileHrefs: new Set<string>(),
    // An image shows itself, not a link variant, so it leaves a code span as written.
    linkedHrefs: new Set(
      fileLink && markdown.includes("](")
        ? extractMarkdownLinkHrefs(markdown, { images: false })
        : [],
    ),
  };
  if (!fileLink || !fileEmbedLabel) {
    const rendered = markdownForNativeRendering(markdown, fileLink, documentChecks, links);
    return {
      markdown: markdownWithTextDirection(rendered, math),
      fileHrefs: NO_FILE_HREFS,
      ...links,
      inlineCodeHrefs: asWritten(links),
    };
  }
  const content = markdownWithInlineFileLinks(
    markdownForNativeParsing(markdown),
    fileLink,
    documentChecks,
    links,
  );
  const files = markdownWithFileEmbeds(content, fileEmbedLabel);
  return {
    markdown: markdownWithTextDirection(markdownWithTableBreaks(files.markdown), math),
    fileHrefs: files.fileHrefs,
    ...links,
    inlineCodeHrefs: asWritten(links),
  };
}

function joined(parts: ReadonlyArray<NativeMarkdown>): NativeMarkdown {
  const combine = (key: "fileHrefs" | "inlineFileHrefs" | "linkedHrefs") => {
    const linked = parts.filter((part) => part[key].size > 0);
    return linked.length > 1
      ? new Set(linked.flatMap((part) => [...part[key]]))
      : (linked[0]?.[key] ?? NO_FILE_HREFS);
  };
  // A link in a later block gives an earlier block's code span its pill.
  const links = {
    inlineFileHrefs: combine("inlineFileHrefs"),
    linkedHrefs: combine("linkedHrefs"),
  };
  return {
    markdown: parts.map((part) => part.markdown).join(""),
    fileHrefs: combine("fileHrefs"),
    ...links,
    inlineCodeHrefs: asWritten(links),
  };
}

const checksKey = (checks: FileLinkChecks) => (checks.inlineCode ? 1 : 0) + (checks.prose ? 2 : 0);

/** One result for each set of checks asked for; the document's only change with its file paths. */
function byChecks(prepare: (documentChecks: FileLinkChecks) => NativeMarkdown) {
  const prepared: Array<NativeMarkdown | undefined> = [];
  return (documentChecks: FileLinkChecks) =>
    (prepared[checksKey(documentChecks)] ??= prepare(documentChecks));
}

function streamedNativeMarkdown(options: NativeMarkdownOptions) {
  const { fileLink } = options;
  if (!fileLink) return (markdown: string) => wholeNativeMarkdown(markdown, options);
  const checksOf = (source: string) => fileLinkChecks(markdownForNativeParsing(source), fileLink);
  const fold = createMarkdownBlockFold(
    // Raw HTML can turn into Markdown that reaches other blocks, like a `<p>` before a definition.
    (source) => {
      if (markdownHasHtml(source)) return null;
      const checks = checksOf(source);
      const prepared = byChecks((documentChecks) =>
        wholeNativeMarkdown(source, options, documentChecks),
      );
      return {
        source,
        checks,
        // The document's checks only matter to a block where they find what its own did not.
        prepared: (document: FileLinkChecks) =>
          prepared({
            inlineCode: document.inlineCode && !checks.inlineCode,
            prose: document.prose && !checks.prose,
          }),
      };
    },
    (blocks) => {
      // A block that ends inside an HTML tag, which a later block's URL may be an attribute of.
      let opensTag = false;
      for (const { source } of blocks) {
        if (opensTag && mayShareUnfinishedHtmlTag.later(source)) return null;
        opensTag ||= mayShareUnfinishedHtmlTag.earlier(source);
      }
      return {
        opensTag,
        checks: {
          inlineCode: blocks.some((block) => block.checks.inlineCode),
          prose: blocks.some((block) => block.checks.prose),
        },
        prepared: byChecks((documentChecks) =>
          joined(blocks.map((block) => block.prepared(documentChecks))),
        ),
      };
    },
  );
  return (markdown: string): NativeMarkdown => {
    const blocks = fold(markdown);
    if (
      blocks === null ||
      (blocks.finished.opensTag && mayShareUnfinishedHtmlTag.later(blocks.tail)) ||
      markdownHasHtml(blocks.tail)
    ) {
      return wholeNativeMarkdown(markdown, options);
    }
    const { finished, tail } = blocks;
    const found = finished.checks.inlineCode && finished.checks.prose;
    const tailChecks = found ? finished.checks : checksOf(tail);
    const documentChecks = {
      inlineCode: finished.checks.inlineCode || tailChecks.inlineCode,
      prose: finished.checks.prose || tailChecks.prose,
    };
    return joined([
      finished.prepared(documentChecks),
      wholeNativeMarkdown(tail, options, documentChecks),
    ]);
  };
}

// Threads open side by side each have their own embed labels.
const MAX_OPTION_SETS = 8;
const preparers: Array<{
  readonly options: NativeMarkdownOptions;
  readonly prepare: (markdown: string) => NativeMarkdown;
}> = [];

/**
 * `wholeNativeMarkdown`, with the blocks a reply has finished prepared once: while it streams,
 * each update prepares only the block still being written.
 */
export function nativeMarkdown(markdown: string, options: NativeMarkdownOptions): NativeMarkdown {
  let preparer = preparers.find(
    (known) =>
      known.options.fileLink === options.fileLink &&
      known.options.math === options.math &&
      known.options.fileEmbedLabel === options.fileEmbedLabel,
  );
  if (preparer === undefined) {
    if (preparers.length >= MAX_OPTION_SETS) preparers.shift();
    preparer = { options, prepare: streamedNativeMarkdown(options) };
    preparers.push(preparer);
  }
  return preparer.prepare(markdown);
}
