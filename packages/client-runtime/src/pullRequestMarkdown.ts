import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import type { Definition, PhrasingContent, Root, RootContent } from "mdast";
import { toMarkdown } from "mdast-util-to-markdown";
import type { DefaultTreeAdapterMap } from "parse5";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { GITHUB_EMOJI_ALIASES } from "./githubEmojiAliases.ts";
import {
  markdownHtmlParserAtom,
  parseMarkdownHtmlRanges,
  type MarkdownHtmlParser,
} from "./markdownHtml.ts";
import { sourceControlClients } from "./sourceControlClients.ts";

/** `id` is positional on purpose: the same attachment can be embedded twice in one body. */
export type PullRequestBodySegment =
  | {
      readonly id: string;
      readonly kind: "markdown";
      readonly text: string;
      /**
       * `sourceOffset + i` is where `text[i]` sits in the body, so an edit can be written back.
       * Holds past the body's reference definitions, which `text` may lead with.
       */
      readonly sourceOffset: number;
    }
  | {
      readonly id: string;
      readonly kind: "attachment";
      readonly url: string;
      readonly media: "video" | "image" | "unknown";
      readonly label?: string;
    }
  | {
      readonly id: string;
      readonly kind: "table";
      readonly rows: ReadonlyArray<ReadonlyArray<PullRequestBodyTableCell>>;
    };

type PullRequestBodyTableCell = {
  readonly header: boolean;
  readonly segments: ReadonlyArray<PullRequestBodySegment>;
};

export type PullRequestAttachment = Omit<
  Extract<PullRequestBodySegment, { kind: "attachment" }>,
  "id"
>;
type MediaSegment =
  | PullRequestAttachment
  | Omit<Extract<PullRequestBodySegment, { kind: "table" }>, "id">;
type SourceRange = { start: number; end: number };
type MediaRange = SourceRange & { segment: MediaSegment };
type HtmlElement = DefaultTreeAdapterMap["element"];

type SplitOptions = {
  readonly parse?: ((body: string) => Root) | undefined;
  readonly findDefinitions?: ((body: string) => ReadonlyArray<string>) | undefined;
  readonly readHtmlParser?: (() => MarkdownHtmlParser | undefined) | undefined;
};

const markdownParser = unified().use(remarkParse).use(remarkGfm).freeze();
const IMAGE_EXTENSION_PATTERN = /\.(?:png|jpe?g|gif|webp|avif|heic|heif|svg)$/iu;
const VIDEO_EXTENSION_PATTERN = /\.(?:mp4|webm|mov|m4v|ogv)$/iu;
const OWNING_ELEMENTS = new Set(["a", "code", "pre", "table", "template", "textarea", "video"]);

export function mayContainPullRequestHtmlMedia(body: string): boolean {
  return /<(?:video|table)(?=[\t\r\n />])/iu.test(body);
}

function webUrl(url: string): URL | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed : null;
  } catch {
    return null;
  }
}

function pullRequestLinkAttachment(url: string, label: string): PullRequestAttachment | null {
  const path = webUrl(url)?.pathname;
  if (path === undefined) return null;
  const media = VIDEO_EXTENSION_PATTERN.test(path)
    ? "video"
    : IMAGE_EXTENSION_PATTERN.test(path)
      ? "image"
      : sourceControlClients.mediaUrl(url)?.kind;
  return media === undefined
    ? null
    : { kind: "attachment", url, media, ...(label ? { label } : {}) };
}

function linkLabel(node: PhrasingContent): string {
  if ("children" in node) return node.children.map(linkLabel).join("");
  if ("alt" in node) return node.alt ?? "";
  return "value" in node && node.type !== "html" ? node.value : "";
}

function referenceDefinitions(tree: Root) {
  const definitions = new Map<string, Definition>();
  function visit(node: Root | Root["children"][number]) {
    if (node.type === "definition" && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node);
    }
    if ("children" in node) node.children.forEach(visit);
  }
  visit(tree);
  return definitions;
}

export function makePullRequestMediaKindAtom(
  fetchMedia: (
    url: string,
    options: { headers: Record<string, string>; signal: AbortSignal },
  ) => Promise<Pick<Response, "ok" | "headers" | "body">>,
) {
  return Atom.family((url: string | null) =>
    Atom.make(
      Effect.promise(async (signal) => {
        if (url === null) return null;
        try {
          const response = await fetchMedia(url, { headers: { Range: "bytes=0-0" }, signal });
          void response.body?.cancel().catch(() => undefined);
          if (!response.ok) return null;
          const type = response.headers.get("content-type")?.trim().toLowerCase();
          if (type?.startsWith("image/")) return "image" as const;
          if (type?.startsWith("video/")) return "video" as const;
          return null;
        } catch {
          return null;
        }
      }),
    ),
  );
}

function standalonePullRequestMediaRange(source: string, start: number, end: number) {
  while (source[start - 1] === " " || source[start - 1] === "\t") start -= 1;
  while (source[end] === " " || source[end] === "\t") end += 1;
  const before = source[start - 1];
  const after = source[end];
  return (before === undefined ||
    before === "\r" ||
    before === "\n" ||
    (start === 1 && before === "\uFEFF")) &&
    (after === undefined || after === "\r" || after === "\n")
    ? { start, end }
    : null;
}

export function standalonePullRequestLink(
  source: string,
  start: number,
  end: number,
  url: string,
  label: string,
) {
  let range = standalonePullRequestMediaRange(source, start, end);
  if (range === null && /^https?:\/\//iu.test(source.slice(start, start + 8))) {
    // GFM can trim punctuation from the end of an otherwise standalone bare URL.
    const suffix = /^[^\s<>`]+/u.exec(source.slice(end))?.[0];
    if (!suffix) return null;
    end += suffix.length;
    range = standalonePullRequestMediaRange(source, start, end);
    url = source.slice(start, end);
  }
  const segment = range && pullRequestLinkAttachment(url, label);
  return range && segment ? { ...range, linkEnd: end, segment } : null;
}

/** Media URLs alone on their lines of raw HTML text, where no Markdown link node marks them. */
export function standalonePullRequestTextMedia(source: string, start: number, end: number) {
  return [...source.slice(start, end).matchAll(/https?:\/\/[^\s<>"']+/giu)].flatMap((match) => {
    const from = start + match.index;
    const media = standalonePullRequestLink(source, from, from + match[0].length, match[0], "");
    return media === null ? [] : [media];
  });
}

function videoAttachment(
  video: HtmlElement,
  { defaultTreeAdapter }: MarkdownHtmlParser,
): PullRequestAttachment | null {
  const src = (element: HtmlElement) => element.attrs.find((attr) => attr.name === "src")?.value;
  const url =
    src(video) ||
    video.childNodes
      .filter(defaultTreeAdapter.isElementNode)
      .filter((element) => element.tagName === "source")
      .map(src)
      .find(Boolean);
  return url && webUrl(url) !== null ? { kind: "attachment", url, media: "video" } : null;
}

function tableRows(
  source: string,
  table: HtmlElement,
  baseOffset: number,
  parser: MarkdownHtmlParser,
  cellDefinitions: (content: string) => string | null,
) {
  const location = table.sourceCodeLocation;
  if (!location?.startTag || !location.endTag) return null;

  const { defaultTreeAdapter } = parser;
  const rows: PullRequestBodyTableCell[][] = [];
  let cursor = location.startTag.endOffset;
  // The HTML parser can move stray text out of a table. Check the source gaps before lifting it.
  function consume(start: number, end: number) {
    if (start < cursor || source.slice(cursor, start).trim()) return false;
    cursor = end;
    return true;
  }

  function readChildren(parent: HtmlElement, row?: PullRequestBodyTableCell[]): boolean {
    for (const child of parent.childNodes) {
      const position = child.sourceCodeLocation;
      if (defaultTreeAdapter.isTextNode(child)) continue;
      if (defaultTreeAdapter.isCommentNode(child)) {
        if (!position || !consume(position.startOffset, position.endOffset)) return false;
        continue;
      }
      if (!defaultTreeAdapter.isElementNode(child)) return false;
      if (child.tagName === "tbody" && !position && parent.tagName === "table") {
        if (!readChildren(child)) return false;
        continue;
      }
      const start = child.sourceCodeLocation?.startTag;
      const end = child.sourceCodeLocation?.endTag;
      if (!start || !end || !consume(start.startOffset, start.endOffset)) return false;

      if (row && (child.tagName === "td" || child.tagName === "th")) {
        if (child.attrs.some((attr) => attr.name === "rowspan" || attr.name === "colspan"))
          return false;
        const content = source.slice(start.endOffset, end.startOffset);
        // Cell indentation is HTML whitespace but can introduce a Markdown code block.
        if (/^(?: {4}| {0,3}\t)[^\r\n]*\S/mu.test(content)) return false;
        // Appending the definitions lets Remark recognize references without shifting the cell.
        const suffix = cellDefinitions(content);
        if (suffix === null) return false;
        row.push({
          header: child.tagName === "th",
          segments: splitBodyAt(
            content,
            baseOffset + start.endOffset,
            false,
            () => parser,
            markdownParser.parse(content + suffix),
          ),
        });
        cursor = end.startOffset;
      } else if (!row && child.tagName === "tr") {
        const cells: PullRequestBodyTableCell[] = [];
        if (!readChildren(child, cells)) return false;
        if (cells.length > 0) rows.push(cells);
      } else if (
        parent.tagName === "table" &&
        ["thead", "tbody", "tfoot"].includes(child.tagName)
      ) {
        if (!readChildren(child)) return false;
      } else {
        return false;
      }
      if (!consume(end.startOffset, end.endOffset)) return false;
    }
    return true;
  }

  if (!readChildren(table) || !consume(location.endTag.startOffset, location.endTag.endOffset))
    return null;
  return rows.some((row) =>
    row.some((cell) => cell.segments.some((segment) => segment.kind === "attachment")),
  )
    ? rows
    : null;
}

function mayEncloseMarkdown(html: string) {
  if (html.startsWith("<!--")) {
    const close = html.indexOf("-->", 4);
    return close < 0 || html.slice(close + 3).trim() !== "";
  }
  return !(
    /^<(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)(?=[\t\r\n />])/iu.test(
      html,
    ) && html.indexOf("<", 1) === -1
  );
}

function videoOpeningLine(source: string, start: number, end: number) {
  let opener: number | undefined;
  for (const match of source.slice(start, end).matchAll(/^[ \t]*<video(?=[\t\r\n >])/gimu)) {
    opener = start + match.index + match[0].indexOf("<");
  }
  return opener;
}

function mediaRanges(
  source: string,
  tree: Root,
  definitions: ReadonlyMap<string, Definition>,
  baseOffset: number,
  allowTables: boolean,
  readHtmlParser: SplitOptions["readHtmlParser"],
) {
  const htmlRanges: SourceRange[] = [];
  const linkRanges: MediaRange[] = [];
  const visitBlocks = (nodes: ReadonlyArray<RootContent>, topLevel: boolean) => {
    for (const node of nodes) {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) continue;
      if (node.type === "html" && topLevel) htmlRanges.push({ start, end });
      // A media line inside a list item or quote stands alone just as it would at the top level.
      if (node.type === "list" || node.type === "listItem" || node.type === "blockquote") {
        visitBlocks(node.children, false);
        continue;
      }
      if (node.type !== "paragraph") continue;
      let opaqueThrough = start;
      for (const child of node.children) {
        const start = child.position?.start.offset;
        const end = child.position?.end.offset;
        if (start === undefined || end === undefined) continue;
        if (child.type === "html") {
          let htmlStart = start;
          // An unquoted HTML attribute can contain "=" even when CommonMark rejects the opener.
          if (/^<\/video[\t >]/iu.test(child.value)) {
            const opener = videoOpeningLine(source, opaqueThrough, start);
            opaqueThrough = end;
            if (
              opener !== undefined &&
              standalonePullRequestMediaRange(source, opener, end) !== null
            ) {
              let first = htmlRanges.length;
              while (first > 0 && htmlRanges[first - 1]!.start >= opener) first -= 1;
              // A matching line inside another raw HTML node is that node's content.
              if (first === 0 || htmlRanges[first - 1]!.end <= opener) {
                htmlStart = opener;
                htmlRanges.length = first;
              }
            }
          }
          htmlRanges.push({ start: htmlStart, end });
        } else if (child.type !== "text" && child.type !== "link") {
          opaqueThrough = end;
        }
        if (child.type !== "link" && child.type !== "linkReference") continue;
        const url = child.type === "link" ? child.url : definitions.get(child.identifier)?.url;
        if (url === undefined) continue;
        const label = source[start] === "[" ? linkLabel(child).trim() : "";
        const attachment = standalonePullRequestLink(source, start, end, url, label);
        if (attachment !== null) linkRanges.push(attachment);
      }
    }
  };
  visitBlocks(tree.children, true);
  if (
    htmlRanges.length === 0 ||
    (linkRanges.length === 0 &&
      !mayContainPullRequestHtmlMedia(source) &&
      !htmlRanges.some(({ start, end }) => /https?:\/\//iu.test(source.slice(start, end))))
  )
    return linkRanges;
  const firstContainer = htmlRanges.find(({ start, end }) =>
    mayEncloseMarkdown(source.slice(start, end)),
  );
  if (!firstContainer) return linkRanges;
  const parser = readHtmlParser?.();
  if (parser === undefined) return linkRanges.filter(({ end }) => end <= firstContainer.start);
  const { defaultTreeAdapter } = parser;

  const ranges: MediaRange[] = [];
  let definitionSource: string | undefined;
  let addedDefinitionChars = 0;
  function cellDefinitions(content: string) {
    if (!definitions.size || !content.includes("[")) return "";
    definitionSource ??= "\n\n" + toMarkdown({ type: "root", children: [...definitions.values()] });
    addedDefinitionChars += definitionSource.length;
    return addedDefinitionChars > DEFINITIONS_MAX_ADDED_LENGTH ? null : definitionSource;
  }
  // Media inside these is part of them; a wrapper such as <div> or <details> is searched instead.
  const owned: SourceRange[] = [];
  const visit = (nodes: ReturnType<typeof parseMarkdownHtmlRanges>) => {
    for (const node of nodes) {
      const location = node.sourceCodeLocation;
      if (!location) continue;
      const { startOffset: start, endOffset: end } = location;
      if (defaultTreeAdapter.isTextNode(node)) {
        for (const media of standalonePullRequestTextMedia(source, start, end)) {
          if (!linkRanges.some((link) => link.start < media.end && link.end > media.start)) {
            ranges.push(media);
          }
        }
        continue;
      }
      if (!defaultTreeAdapter.isElementNode(node)) {
        owned.push({ start, end });
        continue;
      }
      const media = node.tagName === "video" || (node.tagName === "table" && allowTables);
      const range =
        media && node.sourceCodeLocation?.endTag
          ? standalonePullRequestMediaRange(source, start, end)
          : null;
      if (range !== null && node.tagName === "video") {
        const segment = videoAttachment(node, parser);
        if (segment !== null) ranges.push({ ...range, segment });
      } else if (range !== null) {
        const rows = tableRows(source, node, baseOffset, parser, cellDefinitions);
        if (rows !== null) ranges.push({ ...range, segment: { kind: "table", rows } });
      }
      if (OWNING_ELEMENTS.has(node.tagName)) owned.push({ start, end });
      else visit(node.childNodes);
    }
  };
  visit(parseMarkdownHtmlRanges(source, htmlRanges, parser));
  const links = linkRanges.filter(
    (link) => !owned.some(({ start, end }) => link.start < end && link.end > start),
  );
  return ranges.concat(links).sort((a, b) => a.start - b.start);
}

function markdownRun(body: string, start: number, end: number, baseOffset: number, index: number) {
  const run = body.slice(start, end);
  const contentStart = run.match(/^(?:\r\n?|\n)+/u)?.[0].length ?? 0;
  const text = run.slice(contentStart).trimEnd();
  if (!text.trim()) return null;
  return {
    id: `markdown:${index}`,
    kind: "markdown" as const,
    text,
    sourceOffset: baseOffset + start + contentStart,
  };
}

function splitBodyAt(
  body: string,
  baseOffset: number,
  allowTables: boolean,
  readHtmlParser: SplitOptions["readHtmlParser"],
  tree = markdownParser.parse(body),
  definitions = referenceDefinitions(tree),
): ReadonlyArray<PullRequestBodySegment> {
  const bom = body.startsWith("\uFEFF") ? 1 : 0;
  const ranges = mediaRanges(
    body.slice(bom),
    tree,
    definitions,
    baseOffset + bom,
    allowTables,
    readHtmlParser,
  );
  const segments: PullRequestBodySegment[] = [];
  let cursor = 0;
  for (const { start, end, segment } of ranges) {
    if (end + bom > body.length) break;
    const markdown = markdownRun(body, cursor, start + bom, baseOffset, segments.length);
    if (markdown !== null) segments.push(markdown);
    segments.push({ ...segment, id: `${segment.kind}:${segments.length}` });
    cursor = end + bom;
  }
  const markdown = markdownRun(body, cursor, body.length, baseOffset, segments.length);
  if (markdown !== null) segments.push(markdown);
  return segments;
}

/**
 * Each markdown segment renders as its own document, so it leads with the body's definitions.
 * Leading, they win over a later redefinition in the segment, as the first one does in the body.
 */
function withDefinitions(
  segment: PullRequestBodySegment,
  definitions: string,
): PullRequestBodySegment {
  if (segment.kind === "attachment") return segment;
  if (segment.kind === "table") {
    return {
      ...segment,
      rows: segment.rows.map((cells) =>
        cells.map((cell) => ({
          ...cell,
          segments: cell.segments.map((inner) => withDefinitions(inner, definitions)),
        })),
      ),
    };
  }
  if (!segment.text.includes("[")) return segment;
  const bomLength = segment.sourceOffset === 0 && segment.text.startsWith("\uFEFF") ? 1 : 0;
  return {
    ...segment,
    text: definitions + segment.text.slice(bomLength),
    sourceOffset: segment.sourceOffset + bomLength - definitions.length,
  };
}

/** How much text the body's definitions may add across all the segments that lead with them. */
const DEFINITIONS_MAX_ADDED_LENGTH = 256 * 1024;

function segmentsWithReferences(segments: ReadonlyArray<PullRequestBodySegment>): number {
  let count = 0;
  for (const segment of segments) {
    if (segment.kind === "markdown") count += segment.text.includes("[") ? 1 : 0;
    else if (segment.kind === "table") {
      for (const cells of segment.rows)
        for (const cell of cells) count += segmentsWithReferences(cell.segments);
    }
  }
  return count;
}

export function splitPullRequestBody(
  body: string,
  { findDefinitions, parse, readHtmlParser }: SplitOptions = {},
): ReadonlyArray<PullRequestBodySegment> {
  // Plain prose cannot contain an embed, a URL scheme, an entity, or a GFM www autolink.
  if (!/[:<&]|www\./iu.test(body)) {
    const markdown = markdownRun(body, 0, body.length, 0, 0);
    return markdown === null ? [] : [markdown];
  }
  const tree = parse?.(body) ?? markdownParser.parse(body);
  const definitions = referenceDefinitions(tree);
  const segments = splitBodyAt(body, 0, true, readHtmlParser, tree, definitions);
  const whole = segments.length === 1 && segments[0]!.kind === "markdown";
  if (whole || !body.includes("]:")) return segments;
  const leading = findDefinitions
    ? findDefinitions(body).join("\n")
    : toMarkdown({ type: "root", children: [...definitions.values()] }).trimEnd();
  if (!leading) return segments;
  const prefix = `${leading}\n\n`;
  if (prefix.length * segmentsWithReferences(segments) > DEFINITIONS_MAX_ADDED_LENGTH) {
    const markdown = markdownRun(body, 0, body.length, 0, 0);
    return markdown === null ? [] : [markdown];
  }
  return segments.map((segment) => withDefinitions(segment, prefix));
}

const emptyPullRequestBody = Atom.make<ReadonlyArray<PullRequestBodySegment>>([]);

export function pullRequestBodySegmentsAtom(
  body: string | null,
  { parse, findDefinitions }: Pick<SplitOptions, "parse" | "findDefinitions"> = {},
) {
  if (body === null) return emptyPullRequestBody;
  const tree = Atom.make(() => parse?.(body) ?? markdownParser.parse(body));
  return Atom.make((get) => {
    return splitPullRequestBody(body, {
      findDefinitions,
      parse: () => get(tree),
      readHtmlParser: () => get(markdownHtmlParserAtom(true)) ?? undefined,
    });
  });
}

let githubEmojiByAlias: ReadonlyMap<string, string> | undefined;
const githubEmojiAlias = /:([a-z\d_+-]+)(?=:)/gu;

/** GitHub's `:alias:` emoji in `text`; a colon closes one alias only, so `:tada:tada:` has one. */
export function githubEmojiAliases(
  text: string,
): ReadonlyArray<{ readonly index: number; readonly text: string; readonly emoji: string }> {
  githubEmojiByAlias ??= new Map(
    GITHUB_EMOJI_ALIASES.trim()
      .split("\n")
      .map((line) => {
        const space = line.indexOf(" ");
        return [line.slice(0, space), line.slice(space + 1)] as const;
      }),
  );
  const found: { index: number; text: string; emoji: string }[] = [];
  let end = 0;
  for (const match of text.matchAll(githubEmojiAlias)) {
    const emoji = githubEmojiByAlias.get(match[1]!);
    if (emoji === undefined || match.index < end) continue;
    end = match.index + match[0].length + 1;
    found.push({ index: match.index, text: `${match[0]}:`, emoji });
  }
  return found;
}

export function expandGithubEmojiAliases(text: string): string {
  let expanded = "";
  let start = 0;
  for (const alias of githubEmojiAliases(text)) {
    expanded += text.slice(start, alias.index) + alias.emoji;
    start = alias.index + alias.text.length;
  }
  return start === 0 ? text : expanded + text.slice(start);
}
