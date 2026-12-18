import {
  changeRequestRepositoryUrl,
  referenceAutolinkerForRepository,
} from "@t3tools/client-runtime/pull-request-references";
import type { IssueDetail } from "@t3tools/contracts";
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
import { scriptNumber } from "@t3tools/shared/markdownClipboard";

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
  let tableStarts: number[] | undefined;
  const probeLabel = [labels[0]!];
  const lineIsMarkdown = new Map<number, boolean>();
  // A cell's text is raw HTML until a blank line ends the table's HTML block, even across lifted
  // media, so a citation where the segment starts, read from the table's start, tells which.
  const readAsMarkdown = (cell: BodySegment) => {
    if (cell.kind !== "markdown" || !cell.text.includes("[^")) return true;
    const start = cell.sourceOffset + leading;
    const lineStart = Math.max(
      body.lastIndexOf("\n", start - 1),
      body.lastIndexOf("\r", start - 1),
    );
    const cached = lineIsMarkdown.get(lineStart);
    if (cached !== undefined) return cached;
    tableStarts ??= [...body.matchAll(/<table\b/giu)].map((match) => match.index);
    const table = body.slice(
      tableStarts.findLast((at) => at < start),
      start,
    );
    const count = (text: string) => markdownFootnoteCitations(text, probeLabel).length;
    const isMarkdown = count(`${table}[^${labels[0]}]`) > count(table);
    lineIsMarkdown.set(lineStart, isMarkdown);
    return isMarkdown;
  };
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
export function repositoryMarkdownExtensions(
  provider: string | null,
  repositoryUrl: string | null,
): MarkdownExtensions {
  if (provider === null || repositoryUrl === null) return NO_EXTENSIONS;
  const key = `${provider}\u0000${repositoryUrl}`;
  let extensions = markdownExtensions.get(key);
  if (extensions === undefined) {
    extensions = {
      changeRequest: {
        provider,
        repositoryUrl,
        autolinks: referenceAutolinkerForRepository(provider, repositoryUrl),
      },
      githubEmoji: provider === "github",
    };
    markdownExtensions.set(key, extensions);
  }
  return extensions;
}

/**
 * One extension object per repository, so every comment of a change request shares one markdown
 * renderer and its parse cache instead of parsing again on each render.
 */
export function pullRequestMarkdownExtensions(
  changeRequest: { readonly provider: string; readonly url: string } | null,
): MarkdownExtensions {
  if (changeRequest === null) return NO_EXTENSIONS;
  return repositoryMarkdownExtensions(
    changeRequest.provider,
    changeRequestRepositoryUrl(changeRequest),
  );
}

const issueExtensions = new Map<string, MarkdownExtensions>();

/**
 * Issue bodies only take their repository's media context, so root-relative uploads resolve on
 * the host; references and line breaks keep the plain issue rendering.
 */
export function issueMarkdownContext(detail: Pick<IssueDetail, "tracker" | "scope" | "url">) {
  const repositoryUrl = changeRequestRepositoryUrl(
    { provider: detail.tracker, url: detail.url },
    detail.scope,
  );
  if (repositoryUrl === null) return { extensions: NO_EXTENSIONS, repository: null };
  const key = `${detail.tracker}\u0000${repositoryUrl}`;
  let extensions = issueExtensions.get(key);
  if (extensions === undefined) {
    extensions = { changeRequest: { provider: detail.tracker, repositoryUrl, autolinks: null } };
    issueExtensions.set(key, extensions);
  }
  return { extensions, repository: detail.scope };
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
  // Like copied text: 10<sup>6</sup> is not 106, and a linked footnote inside stays as it is.
  if (node.type === "element" && node.children.every((child) => child.type === "text")) {
    const scripted = scriptNumber(node.tagName, text);
    if (scripted !== null) return scripted;
  }
  return node.type === "element" && PREVIEW_BLOCK_TAGS.has(node.tagName) ? ` ${text} ` : text;
}

export function pullRequestCommentPreview(body: string, provider: string): string {
  const options = provider === "github" ? GITHUB_PREVIEW_MARKDOWN : PREVIEW_MARKDOWN;
  return commentPreviewText(wordsHast(body, options)).replace(/\s+/gu, " ").trim();
}
