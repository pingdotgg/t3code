import { changeRequestReferenceAutolinker } from "@t3tools/client-runtime/pull-request-references";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  chatMarkdownImageSource,
  type ChatMarkdownImageProperties,
} from "@t3tools/shared/markdownHast";
import type { Nodes } from "hast";

import {
  splitPullRequestBody as splitBody,
  type PullRequestBodySegment as BodySegment,
} from "@t3tools/client-runtime/pull-request-markdown";
import {
  markdownFootnoteCitations,
  markdownFootnoteLabels,
  markdownReferenceDefinitions,
  wordsHast,
  type MarkdownExtensions,
} from "~/markdown/wordsHast";

type FootnoteMode = NonNullable<MarkdownExtensions["footnotes"]>;

/** `footnotes` is how a markdown segment renders the body's footnotes. */
export type PullRequestBodySegment = BodySegment & { readonly footnotes?: FootnoteMode };

/** How much text the footnote stubs and seeds may add across all segments. */
const FOOTNOTE_PREFIX_MAX_ADDED_LENGTH = 256 * 1024;

/**
 * Lifted media renders each markdown segment as its own document. A segment that cites footnotes
 * leads with one-line stubs and the citations before it, so numbers and ids match the whole body,
 * and one trailing segment renders the body's notes.
 */
export function splitPullRequestBody(body: string): ReadonlyArray<PullRequestBodySegment> {
  const segments = splitBody(body, markdownReferenceDefinitions);
  if (segments.length < 2 || !body.includes("[^")) return segments;
  const labels = markdownFootnoteLabels(body);
  if (labels.length === 0) return segments;
  const stubs = labels.map((label) => `[^${label}]: .`).join("\n");
  const definitions = markdownReferenceDefinitions(body);
  const leading = definitions.length > 0 ? definitions.join("\n").length + 2 : 0;
  // GitHub reads a cell's text as Markdown only after a blank line; before one it is raw HTML.
  const readAsMarkdown = (cell: BodySegment) =>
    cell.kind !== "markdown" ||
    /\n[ \t]*\r?\n[ \t]*$/u.test(body.slice(0, cell.sourceOffset + leading));
  const inReadingOrder = (segment: BodySegment): ReadonlyArray<BodySegment> =>
    segment.kind === "table"
      ? segment.rows
          .flat()
          .flatMap((cell) => cell.segments.filter(readAsMarkdown).flatMap(inReadingOrder))
      : [segment];
  const cited: string[] = [];
  const withStubs = new Map<BodySegment, PullRequestBodySegment>();
  let added = 0;
  for (const segment of segments.flatMap(inReadingOrder)) {
    const bomLength =
      segment.kind === "markdown" && segment.sourceOffset === 0 && segment.text.startsWith("\uFEFF")
        ? 1
        : 0;
    const citations =
      segment.kind === "markdown"
        ? markdownFootnoteCitations(segment.text.slice(bomLength), labels)
        : [];
    if (segment.kind !== "markdown" || citations.length === 0) {
      continue;
    }
    // The comment closes the last stub, so a segment opening with indented code stays code.
    const seed = cited.map((label) => `[^${label}]`).join(" ") || "<!-- -->";
    const prefix = `${stubs}\n\n${seed}\n\n`;
    // Seeds grow with segments times citations; past the budget the body renders as one document.
    added += prefix.length;
    if (added > FOOTNOTE_PREFIX_MAX_ADDED_LENGTH) {
      const text = body.replace(/^(?:\r|\n)+/u, "");
      return [
        {
          id: "markdown:0",
          kind: "markdown",
          text: text.trimEnd(),
          sourceOffset: body.length - text.length,
        },
      ];
    }
    const footnotes = cited.length > 0 ? "omit-seeded" : "omit";
    cited.push(...citations);
    withStubs.set(segment, {
      ...segment,
      text: prefix + segment.text.slice(bomLength),
      sourceOffset: segment.sourceOffset + bomLength - prefix.length,
      footnotes,
    });
  }
  if (cited.length === 0) return segments;
  const stubbed = (segment: BodySegment): PullRequestBodySegment =>
    segment.kind === "table"
      ? {
          ...segment,
          rows: segment.rows.map((cells) =>
            cells.map((cell) => ({ ...cell, segments: cell.segments.map(stubbed) })),
          ),
        }
      : (withStubs.get(segment) ?? segment);
  return [
    ...segments.map(stubbed),
    { id: "footnotes", kind: "markdown", text: body, sourceOffset: 0, footnotes: "only" },
  ];
}

const NO_EXTENSIONS: MarkdownExtensions = {};
const footnoteExtensions = new WeakMap<MarkdownExtensions, Map<FootnoteMode, MarkdownExtensions>>();

/** Kept per extension object, so a segment keeps sharing its renderer's parse cache. */
export function pullRequestFootnoteExtensions(
  extensions: MarkdownExtensions | undefined,
  footnotes: FootnoteMode,
): MarkdownExtensions {
  const base = extensions ?? NO_EXTENSIONS;
  let byMode = footnoteExtensions.get(base);
  if (byMode === undefined) footnoteExtensions.set(base, (byMode = new Map()));
  let withMode = byMode.get(footnotes);
  if (withMode === undefined) byMode.set(footnotes, (withMode = { ...base, footnotes }));
  return withMode;
}
const markdownExtensions = new Map<string, MarkdownExtensions>();

/**
 * One extension object per repository, so every comment of a pull request shares one markdown
 * renderer and its parse cache instead of parsing again on each render.
 */
export function pullRequestMarkdownExtensions(
  changeRequest: { readonly provider: string; readonly url: string } | null,
): MarkdownExtensions {
  if (changeRequest === null) return NO_EXTENSIONS;
  const repositoryUrl = sourceControlClients.parseChangeRequestUrl(changeRequest.url)?.link
    .repositoryUrl;
  if (repositoryUrl === undefined) return NO_EXTENSIONS;
  const key = `${changeRequest.provider}\u0000${repositoryUrl}`;
  let extensions = markdownExtensions.get(key);
  if (extensions === undefined) {
    extensions = {
      changeRequest: {
        repositoryUrl,
        autolinks: changeRequestReferenceAutolinker(changeRequest),
      },
      githubEmoji: changeRequest.provider === "github",
    };
    markdownExtensions.set(key, extensions);
  }
  return extensions;
}

const PREVIEW_MARKDOWN = {
  math: false,
  breaks: false,
  escapeHtml: false,
  insights: false,
  extensions: NO_EXTENSIONS,
};
const GITHUB_PREVIEW_MARKDOWN = {
  ...PREVIEW_MARKDOWN,
  extensions: { githubEmoji: true },
};

/** Tags whose text a one-line preview keeps apart from its neighbours. */
export const PREVIEW_BLOCK_TAGS = new Set([
  "blockquote",
  "br",
  "dd",
  "details",
  "div",
  "dl",
  "dt",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "li",
  "ol",
  "p",
  "pre",
  "summary",
  "table",
  "td",
  "th",
  "tr",
  "ul",
]);

function commentPreviewText(node: Nodes): string {
  if (node.type === "text") return node.value;
  if (node.type === "element" && node.tagName === "img") {
    // An inline image separates the words around it.
    return typeof node.properties.alt === "string" ? ` ${node.properties.alt} ` : " ";
  }
  if (!("children" in node)) return "";
  // Footnote markers and the footnote list are not part of the comment's prose.
  if (
    node.type === "element" &&
    (node.properties.dataFootnotes !== undefined || node.properties.dataFootnoteRef !== undefined)
  )
    return "";
  const text = node.children.map(commentPreviewText).join("");
  return node.type === "element" && PREVIEW_BLOCK_TAGS.has(node.tagName) ? ` ${text} ` : text;
}

export function pullRequestCommentPreview(body: string, provider: string): string {
  const options = provider === "github" ? GITHUB_PREVIEW_MARKDOWN : PREVIEW_MARKDOWN;
  return commentPreviewText(wordsHast(body, options)).replace(/\s+/gu, " ").trim();
}

/** Every image source in the markdown, with each theme variant. */
function markdownImageSources(markdown: string): Array<string> {
  const sources: Array<string> = [];
  const visit = (node: Nodes) => {
    if (node.type === "element" && node.tagName === "img") {
      const properties = node.properties as ChatMarkdownImageProperties;
      const fallback = chatMarkdownImageSource(properties);
      if (fallback) sources.push(fallback.classifiedSrc);
      for (const [theme, variant] of [
        ["dark", properties.dataDarkSrc],
        ["light", properties.dataLightSrc],
      ] as const) {
        if (typeof variant !== "string") continue;
        const source = chatMarkdownImageSource(properties, theme);
        if (source) sources.push(source.classifiedSrc);
      }
    }
    if ("children" in node) node.children.forEach(visit);
  };
  visit(wordsHast(markdown, PREVIEW_MARKDOWN));
  return sources;
}

// Markdown shows an image only from `![` or a raw `<img>` (or `<image>`, which HTML reads as one),
// so text without either skips the parse, which costs a whole chat markdown pass.
const MAY_HOLD_IMAGE = /!\[|<im/iu;

export function pullRequestAttachments(body: string) {
  const attachments: Array<{ url: string; media: "image" | "video"; caption: string }> = [];
  const seen = new Set<string>();
  const add = (url: string, media: "image" | "video", caption: string) => {
    if (seen.has(url) || !/^https?:\/\//iu.test(url)) return;
    seen.add(url);
    attachments.push({
      url,
      media,
      caption: caption || `${media === "image" ? "Image" : "Video"} ${attachments.length + 1}`,
    });
  };
  const collect = (segments: ReturnType<typeof splitPullRequestBody>) => {
    for (const segment of segments) {
      if (segment.kind === "attachment") {
        if (segment.media !== "unknown") add(segment.url, segment.media, "");
      } else if (segment.kind === "table") {
        for (const cell of segment.rows.flat()) collect(cell.segments);
      } else if (MAY_HOLD_IMAGE.test(segment.text)) {
        for (const url of markdownImageSources(segment.text)) add(url, "image", "");
      }
    }
  };
  collect(splitPullRequestBody(body));
  return attachments;
}
