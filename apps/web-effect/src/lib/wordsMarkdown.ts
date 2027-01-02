import { markdownWithWholeDisplayMath, mayContainMath } from "@t3tools/shared/markdownDisplayMath";
import { splitMarkdownBlocks } from "@t3tools/shared/markdownStreamBlocks";
import { blankCodexQuestionFences } from "@t3tools/shared/codexQuestionBlocks";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import {
  changeRequestReferenceAutolinker,
  resolveChangeRequestMediaUrl,
} from "@t3tools/client-runtime/pull-request-references";
import {
  sourceControlClients,
  type ReferenceAutolink,
  type SourceControlIcon,
} from "@t3tools/client-runtime/source-control-clients";
import { faviconUrlForOrigin } from "@t3tools/shared/favicon";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { mediaKindFromPath } from "@t3tools/shared/mediaPreview";
import {
  chatMarkdownClipboardPayload,
  serializeCodeBlockToMarkdown,
  serializeTableElementForChat,
  serializeTableElementToCsv,
  serializeTableElementToHtml,
  serializeTableElementToMarkdown,
  setBareLinkMeasure,
} from "@t3tools/shared/markdownClipboard";
import { scriptNumber } from "@t3tools/shared/scriptNumber";
import type { DiffsHighlighter, SupportedLanguages } from "@pierre/diffs";
import {
  init as initWords,
  renderToHtml as wordsRenderToHtml,
  type RenderOptions,
} from "@pierre/words/core";
import DOMPurify from "dompurify";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";
import { EnvironmentThreads } from "@t3tools/client-runtime/state/threads";
import { deriveThreadCheckpointSummaries } from "@t3tools/client-runtime/state/thread-checkpoints";
import { resolveFindMath, tagFindMath } from "./markdown/findMath.ts";
import { resolveOpenInDiff } from "./markdown/openInDiff.ts";
import { mSource, msg } from "gt-i18n";
import {
  Check,
  Code,
  Copy,
  createElement,
  Globe,
  MessagesSquare,
  Play,
  Workflow,
  WrapText,
  type IconNode,
} from "lucide";
import type { M } from "gt-i18n";

import { type AssetResource } from "@t3tools/contracts/assets";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { FileManagerRevealKind, isLocalEditorFileUrl } from "@t3tools/contracts/editor";
import { PullRequestContextMetadata } from "@t3tools/contracts/composerContext";
import { OrchestrationV2MessageMediaSizes } from "@t3tools/contracts/orchestrationV2";
import { parseAssistantCitationHref } from "@t3tools/shared/assistantCitations";
import {
  absoluteFilePathMatches,
  INLINE_CODE_POSITION_PATTERN,
  literalFileLinkLabel,
  parseMarkdownFileLink,
} from "@t3tools/shared/markdownLinks";
import { isWindowsDrivePath } from "@t3tools/shared/path";
import {
  extractFenceTitle,
  fenceOpeningLine,
  restoreFenceMetaWindowsPaths,
} from "@t3tools/shared/markdownFenceTitle";
import { parseUrl } from "@t3tools/shared/url";
import {
  bareThreadLinkMatches,
  bareThreadLinkUnderscores,
  parseThreadLinkHref,
  THREAD_LINK_PROTOCOL,
  type ThreadLink,
} from "@t3tools/shared/threadLinks";
import { parseWorkflowRunHref } from "@t3tools/shared/workflowRunLinks";
import { textDirection } from "@t3tools/shared/textDirection";
import { applyTextDirection } from "./markdown/textDirection.ts";

import { LINK_HERE } from "../model.ts";
import { I18n } from "../i18n/I18n.ts";
import { WorkspaceRevision } from "./WorkspaceRevision.ts";
import { DEFAULT_LOCALE, messagesFor } from "../i18n/messages.ts";
import { DesktopCopyFile } from "./desktop.ts";
import {
  CopyFile,
  CopyFileOutcome,
  copyFileOutcomeToast,
  copyFileStartedToast,
} from "./copyFile.ts";
import { mayOpenInPanel } from "../components/panel/openChangeRequest.ts";
import * as ThreadApi from "../services/ThreadApi.ts";
import { Menu } from "../ui/index.ts";
import * as Toast from "../ui/Toast.ts";
import { fileTypeIconStyle } from "../ui/fileTypeIcon.ts";
import {
  fileChipCopyText,
  fileChipElement,
  fileChipGesture,
  fileChipLabels,
  opensInFilesTab,
  fileChipTarget,
  FileChipTarget,
  findFileChips,
  isFileChipMenuAction,
  type FileChip,
  type FileChipGesture,
  type HostPaths,
} from "./markdown/fileLinks.ts";
import { collectFindRuns } from "./findRuns.ts";
import { drawAlerts } from "./markdown/alerts.ts";
import { preserveBareAnchorPlaceholders } from "./markdown/bareAnchors.ts";
import { drawMath } from "./markdown/math.ts";
import { assignHeadingIds, listenForFragmentLinks } from "./markdown/fragments.ts";
import {
  escapedAlertProbeSource,
  insightSource,
  markBlockquoteAlerts,
  rawBreakProbeSource,
  mathSourceOffsets,
  speechSourceOffsets,
  utf16Offsets,
} from "./markdown/wordsSource.ts";
import { replaceWithCitationCard } from "./markdown/citations.ts";
import {
  ArtifactTemplate,
  artifactTemplateBlockText,
  artifactTemplateOf,
  CODEX_DIRECTIVE_CANDIDATE,
  CODEX_DIRECTIVES,
  codexDirectivesHtml,
  drawArtifactTemplates,
} from "./markdown/codexDirectives.ts";
import { groupChipPunctuation } from "./markdown/chipPunctuation.ts";
import {
  breakSoftLines,
  drawContextChips,
  MarkdownContextChip,
  markThreadChip,
} from "./markdown/contextChips.ts";
import { LinkUrlTooltip } from "./markdown/linkUrlTooltip.ts";
import { LazyPullRequestLinkCard } from "../components/pullRequest/lazyPullRequestLinkCard.ts";
import { LazyIssueLinkCard } from "../components/issue/lazyIssueLinkCard.ts";
import { mayBeIssueLink } from "../components/issue/issueLinkShape.ts";
import { LazyThreadChipCard } from "../components/thread/lazyThreadChipCard.ts";
import {
  MarkdownHostPaths,
  MarkdownServerOrigin,
  threadLinkOrigins,
} from "./markdown/serverOrigin.ts";
import {
  drawMentionChips,
  MarkdownMentionCatalog,
  MarkdownMentions,
  type MarkdownModelMention,
  mentionsInMarkdown,
  modelMentionsAsSlugs,
} from "./markdown/mentions.ts";
import {
  fileMenuItems,
  withOpenDiff,
  withoutTrailingSeparator,
  type FileMenuContext,
} from "./markdown/fileMenu.ts";
import {
  appliedSyntaxThemeName,
  resolveSyntaxThemeName,
  themeSyntaxChanges,
} from "./syntaxTheme.ts";
import {
  applyImages,
  audioPath,
  audioSourceRequest,
  fileLinkImages,
  type HostImage,
  imageGallery,
  MintedMedia,
  prepareImages,
  videoRetryRequest,
  type ImageRequest,
} from "./markdown/images.ts";
import { ImageLightbox, LightboxGallery, ShowLightbox } from "../ui/ImageLightbox.ts";

/** A gallery image's host file, which its media actions mint afresh. */
const HostImageSchema = Schema.Struct({ path: Schema.String, hostOnly: Schema.Boolean });
import "./chatMarkdown.css";
import {
  nativeFileDragSupported,
  watchFileDragRelease,
} from "../components/desktop/drag/nativeFileDrag.ts";
import { loopbackWebPort, OpenLoopbackLink, unreachableLoopbackMessage } from "./loopbackLinks.ts";
import { writeClipboardText } from "./clipboardText.ts";
import { cancelDetachedImages } from "./cancelDetachedImages.ts";
import {
  mayHaveIndentedListItem,
  recoverIndentedListItems,
  type RenderPositioned,
} from "./markdown/listIndentation.ts";

export * from "./markdown/fileLinks.ts";

const decoder = new TextDecoder();
// The binary module, fetched and compiled off the main thread, instead of the package's base64
// `words.wasm.mjs`, which is a third larger and is parsed and decoded as script before it
// compiles. A thread's first paint needs it, so the module waits for it.
const wordsModule: WebAssembly.Module | null = await fetch(
  new URL("../../node_modules/@pierre/words/dist/words.wasm", import.meta.url),
)
  .then((response) => response.arrayBuffer())
  .then((bytes) => WebAssembly.compile(bytes))
  .catch(() => null);
let wordsInitialized = false;

const HIGHLIGHT_THEMES = {
  dark: "pierre-dark",
  light: "pierre-light",
} as const;

const highlightedHtmlCache = new Map<string, string>();
const MAX_HIGHLIGHT_CACHE = 600;

function ensureWordsInitialized(): boolean {
  if (wordsInitialized) return true;
  if (!wordsModule) return false;
  try {
    initWords(wordsModule);
    wordsInitialized = true;
    return true;
  } catch {
    return false;
  }
}

type WordsOptions = RenderOptions & { readonly frontmatter?: false };

/**
 * Words' HTML for `markdown`, with the wide-indented list items apps/web's wordsHast reads as
 * Markdown again instead of code. An underscore in a bare thread link is escaped, as apps/web's
 * wordsHast, so it never opens emphasis; positions still point into `text`.
 */
function wordsHtml(text: string, options: WordsOptions): string {
  const escapes = bareThreadLinkUnderscores(text);
  if (escapes === undefined) return positionedWordsHtml(text, options);
  const escaped = text.replaceAll("_", (character, offset: number) =>
    escapes.has(offset) ? "\\_" : character,
  );
  const html = positionedWordsHtml(escaped, options);
  if (!html.includes("data-sourcepos")) return html;
  // Each escape is one byte Words reads that `text` lacks: the UTF-8 offset of its backslash.
  const inserted: Array<number> = [];
  let bytes = 0;
  for (let index = 0; index < text.length; index++) {
    if (escapes.has(index)) inserted.push(bytes + inserted.length);
    const code = text.codePointAt(index) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (code >= 0x10000) index++;
  }
  const original = (byte: number) => {
    let before = 0;
    while (before < inserted.length && (inserted[before] ?? Infinity) < byte) before++;
    return byte - before;
  };
  return html.replace(
    / data-sourcepos="(\d+)-(\d+)"/g,
    (_, start: string, end: string) =>
      ` data-sourcepos="${original(Number(start))}-${original(Number(end))}"`,
  );
}

function positionedWordsHtml(text: string, options: WordsOptions): string {
  // At the same offsets, so positions still point into `text`.
  const markdown = options.texDelimiters ? markdownWithWholeDisplayMath(text, false) : text;
  const html = decoder.decode(wordsRenderToHtml(markdown, options));
  if (!mayHaveIndentedListItem(html)) return html;
  const render: RenderPositioned = (source, indent, recover) => {
    const positioned = decoder.decode(
      wordsRenderToHtml(source, {
        ...options,
        sourcePositions: true,
        ...(options.leadingWhitespace === true ? { leadingWhitespace: { indent } } : {}),
      }),
    );
    return recover ? recoverIndentedListItems(positioned, source, render) : positioned;
  };
  if (options.sourcePositions === true) return recoverIndentedListItems(html, markdown, render);
  // Recovery finds items by their positions, which the caller did not ask for.
  const positioned = decoder.decode(
    wordsRenderToHtml(markdown, { ...options, sourcePositions: true }),
  );
  return recoverIndentedListItems(positioned, markdown, render).replace(
    / data-sourcepos="\d+-\d+"/g,
    "",
  );
}

const SVG_POSITION = /<svg [^>]*?data-sourcepos="(\d+)-(\d+)"/g;
// Raw HTML can hide a formula in an open quote or comment, or write its own `<svg>`.
const RAW_HTML = /<[a-z/!?]/i;
// `literalFileLinks` turns formulas in a file link's label back into text.
const DOLLAR_LINK = /<a [^>]*?href="[^"]*(?:\$|%24)/;

/** apps/web's markdownMathRanges: the formulas Words reads in `text`, as source offsets. */
export function markdownMathRanges(text: string): Array<{ start: number; end: number }> {
  // Most drafts hold none of these, and one scan settles that.
  if (!/[$\\`~]/.test(text)) return [];
  // Words also reads a `$` formula across a line that ends in a backslash.
  if (!mayContainMath(text) && !(text.includes("$") && /\\[\r\n]/.test(text))) return [];
  if (!ensureWordsInitialized()) return [];
  try {
    const html = wordsHtml(text, { math: true, texDelimiters: true, sourcePositions: true });
    if (!html.includes("<svg")) return [];
    const offsetOf = utf16Offsets(text);
    // The composer asks on every key press, and most of the HTML is glyph paths.
    if (!RAW_HTML.test(text) && !DOLLAR_LINK.test(html)) {
      return Array.from(html.matchAll(SVG_POSITION), (match) => ({
        start: offsetOf(Number(match[1])),
        end: offsetOf(Number(match[2])),
      }));
    }
    return wordsMathRanges(literalFileLinks(html, text, offsetOf), offsetOf);
  } catch {
    return [];
  }
}

/** apps/web wordsHast's markdownMathRanges over Words' HTML: its formulas, as source offsets. */
function wordsMathRanges(
  html: string,
  offsetOf: (byte: number) => number,
): Array<{ start: number; end: number }> {
  const template = document.createElement("template");
  template.innerHTML = html;
  const ranges: Array<{ start: number; end: number }> = [];
  for (const element of template.content.querySelectorAll("svg[data-sourcepos]")) {
    const [start, end] = (element.getAttribute("data-sourcepos") ?? "")
      .split("-")
      .map((byte) => offsetOf(Number(byte)));
    if (start === undefined || end === undefined) continue;
    if (!element.parentElement?.closest("svg")) ranges.push({ start, end });
  }
  return ranges;
}

/**
 * apps/web wordsHast's file-link pass: a link whose label names its `$` file shows that label as
 * written, not the math Words read inside it.
 */
function literalFileLinks(html: string, markdown: string, offsetOf: (byte: number) => number) {
  const template = document.createElement("template");
  template.innerHTML = html;
  let changed = false;
  for (const anchor of template.content.querySelectorAll("a[href]")) {
    const href = anchor.getAttribute("href") ?? "";
    const children = [...anchor.childNodes].map((node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        return { type: "text" as const, value: node.textContent ?? "" };
      }
      const [start, end] = ((node as Element).getAttribute?.("data-sourcepos") ?? "")
        .split("-")
        .map((byte) => offsetOf(Number(byte)));
      return {
        type: "element" as const,
        tagName: node.nodeName.toLowerCase(),
        properties: {},
        children: [],
        ...(start === undefined || end === undefined || Number.isNaN(start) || Number.isNaN(end)
          ? {}
          : {
              position: {
                start: { line: 0, column: 0, offset: start },
                end: { line: 0, column: 0, offset: end },
              },
            }),
      };
    });
    const label = literalFileLinkLabel(markdown, href, children);
    if (label === null) continue;
    anchor.textContent = label;
    changed = true;
  }
  return changed ? template.innerHTML : html;
}

/**
 * Where `markdown`'s HTML comments are, as Words reads them: a `<!--` in code or a code span opens
 * none. Empty until Words is ready.
 */
export function markdownHtmlComments(markdown: string): Array<{ start: number; end: number }> {
  const openers = [...markdown.matchAll(/<!--(?!-?>)/g)].map((match) => match.index);
  if (openers.length === 0 || !ensureWordsInitialized()) return [];
  // A mark after each opener keeps a comment a comment; Words writes only real ones unescaped.
  let marked = "";
  let from = 0;
  for (const [index, at] of openers.entries()) {
    marked += `${markdown.slice(from, at + 4)}\uE000${index}\uE001`;
    from = at + 4;
  }
  const html = decoder.decode(
    wordsRenderToHtml(marked + markdown.slice(from), { windowsPaths: true }),
  );
  return [...html.matchAll(/<!--\uE000(\d+)\uE001/g)].flatMap((match) => {
    const start = openers[Number(match[1])];
    if (start === undefined) return [];
    const close = markdown.indexOf("-->", start + 4);
    return [{ start, end: close < 0 ? markdown.length : close + 3 }];
  });
}

// Copy and paste ask Words where a bare URL ends: a trailing "?" stays outside, but "?q" joins it.
setBareLinkMeasure((text) => {
  if (!ensureWordsInitialized()) return undefined;
  let html: string;
  try {
    html = decoder.decode(
      wordsRenderToHtml(text, {
        sourcePositions: true,
        windowsPaths: true,
        autolinkBoundaries: true,
        cjk: true,
      }),
    );
  } catch {
    return undefined;
  }
  const template = document.createElement("template");
  template.innerHTML = html;
  const link = template.content.firstElementChild?.firstChild;
  if (!(link instanceof HTMLAnchorElement)) return undefined;
  const end = link.getAttribute("data-sourcepos")?.split("-")[1];
  return end === undefined ? undefined : utf16Offsets(text)(Number(end));
});

const speechMathCache = new Map<string, ReadonlyArray<{ start: number; end: number }>>();

/**
 * Marks each rendered formula with its markdown range, which read aloud tints while it says the
 * formula, as apps/web's wordsHast `data-math-start`. Words' formulas are the only SVGs it draws.
 */
function tagSpeechMath(node: HTMLElement, markdown: string, offset = 0) {
  if (!/[$\\]|(?:`{3,}|~{3,})[ \t]*math\b/.test(markdown)) return;
  const formulas = [...node.querySelectorAll<SVGElement>("svg")].filter(
    (svg) => !svg.parentElement?.closest("svg"),
  );
  if (formulas.length === 0) return;
  let ranges = speechMathCache.get(markdown);
  if (ranges === undefined) {
    ranges = markdownMathRanges(markdown);
    if (speechMathCache.size >= MAX_RENDERED_CACHE) {
      const oldest = speechMathCache.keys().next().value;
      if (oldest !== undefined) speechMathCache.delete(oldest);
    }
    speechMathCache.set(markdown, ranges);
  }
  if (ranges.length !== formulas.length) return;
  formulas.forEach((svg, index) => {
    const range = ranges[index];
    if (range === undefined) return;
    svg.dataset.speechMathStart = String(offset + range.start);
    svg.dataset.speechMathEnd = String(offset + range.end);
  });
}

// A virtualized row remounts as it scrolls back in; its markdown is parsed and sanitized once.
const renderedHtmlCache = new Map<string, string>();
const MAX_RENDERED_CACHE = 600;

/**
 * `sourcePositions` adds Words' `data-sourcepos`, which editable task lists read. `userMessage`
 * renders as apps/web's sent messages: raw HTML, math and a single `~` stay text and the
 * spaces typed at a line's start are kept. `insights` opens `★ Insight ───` blocks, as apps/web's
 * assistant messages do. `preview` renders as apps/web's thought previews.
 */
export function renderWordsHtml(
  markdown: string,
  sourcePositions = false,
  userMessage = false,
  math: MathSyntax = true,
  insights = false,
  preview: boolean | "text" = false,
  /** apps/web's inert Markdown: raw HTML dropped, as a preview's. */
  inert = false,
): string {
  const key = `${sourcePositions ? "\u0000" : ""}${userMessage ? "\u0001" : ""}${math === "dollar" ? "\u0006" : math ? "" : "\u0002"}${insights ? "\u0003" : ""}${preview === "text" ? "\u0005" : preview ? "\u0004" : ""}${inert ? "\u0007" : ""}${markdown}`;
  const cached = renderedHtmlCache.get(key);
  if (cached !== undefined) {
    renderedHtmlCache.delete(key);
    renderedHtmlCache.set(key, cached);
    return cached;
  }
  const html = renderUncachedWordsHtml(
    markdown,
    sourcePositions,
    userMessage,
    math,
    insights,
    preview,
    inert,
  );
  if (renderedHtmlCache.size >= MAX_RENDERED_CACHE) {
    const oldest = renderedHtmlCache.keys().next().value;
    if (oldest !== undefined) renderedHtmlCache.delete(oldest);
  }
  renderedHtmlCache.set(key, html);
  return html;
}

/**
 * Which math a reply reads: `"dollar"` only `$`, for a change request's body, whose forge reads
 * `\(…\)` and `\[…\]` as escaped brackets.
 */
type MathSyntax = boolean | "dollar";

/**
 * Words' options for `renderWordsHtml`, as apps/web wordsHast's: a sent message keeps its math as
 * typed, and `\(…\)` and `\[…\]` read as math wherever `$` does.
 */
export function wordsRenderOptions(
  sourcePositions: boolean,
  userMessage: boolean,
  math: MathSyntax = true,
) {
  const mathEnabled = math !== false && !userMessage;
  return {
    math: mathEnabled,
    texDelimiters: mathEnabled && math !== "dollar",
    autolinkBoundaries: true,
    // CommonMark's flanking rules leave `**文本。**后续` unclosed; this lets CJK emphasis close.
    cjk: true,
    windowsPaths: true,
    codeMeta: true,
    directives: CODEX_DIRECTIVES,
    ...(sourcePositions ? { sourcePositions: true } : {}),
    ...(userMessage ? { escapeHtml: true, singleTilde: false, leadingWhitespace: true } : {}),
  };
}

/** Words' HTML for Markdown with math off, which the server's thread search reads it as. */
const mathOffHtml = (math: MathSyntax) => (markdown: string) =>
  wordsHtml(markdown, {
    ...wordsRenderOptions(false, false, math),
    math: false,
    texDelimiters: false,
  });

const RAW_HEADING = /<h[12][\s/>]/i;

/**
 * apps/web wordsHast's `hasRawHeading`: raw HTML writes an `<h1>` or `<h2>`, which Words' HTML
 * can't tell from a Markdown one, so soft breaks leave every heading's lines as written.
 */
export function hasRawHeading(markdown: string): boolean {
  if (!RAW_HEADING.test(markdown) || !ensureWordsInitialized()) return false;
  const options = wordsRenderOptions(false, false);
  const headings = (html: string) => html.match(/<h[12][\s>]/g)?.join() ?? "";
  return (
    headings(decoder.decode(wordsRenderToHtml(markdown, options))) !==
    headings(decoder.decode(wordsRenderToHtml(markdown, { ...options, escapeHtml: true })))
  );
}

const escapedMarkdownHtml = (markdown: string) =>
  `<p>${markdown
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\n", "<br>")}</p>`;

function renderUncachedWordsHtml(
  markdown: string,
  sourcePositions: boolean,
  userMessage: boolean,
  math: MathSyntax,
  insights: boolean,
  preview: boolean | "text",
  inert: boolean,
): string {
  const html = unsanitizedWordsHtml(
    markdown,
    sourcePositions,
    userMessage,
    math,
    insights,
    preview,
    inert,
  );
  return html === null ? escapedMarkdownHtml(markdown) : sanitizeWordsHtml(html);
}

const ANCHOR_OPEN = /<a(\s[^>]*)?>/g;
const LINKING_HREF = /\shref="[^"]/;

/**
 * apps/web ChatMarkdown's link with no address: an empty one, or one the sanitizer dropped, reads
 * as text. Sanitized HTML never nests links, so the next `</a>` closes each.
 */
function inertLinksAsText(html: string): string {
  if (!html.includes("<a")) return html;
  let out = "";
  let from = 0;
  for (const match of html.matchAll(ANCHOR_OPEN)) {
    const attrs = match[1] ?? "";
    if (match.index < from || LINKING_HREF.test(attrs)) continue;
    const close = html.indexOf("</a>", match.index);
    if (close < 0) break;
    out +=
      html.slice(from, match.index) +
      `<span${attrs.replace(/\shref=""/, "")}>` +
      html.slice(match.index + match[0].length, close) +
      "</span>";
    from = close + "</a>".length;
  }
  return out + html.slice(from);
}

const sanitizeWordsHtml = (html: string) =>
  inertLinksAsText(DOMPurify.sanitize(html, sanitizeOptions));

/**
 * A whole Markdown file's HTML, not yet sanitized: `sanitizeMarkdownFileHtml` makes each piece cut
 * from it safe to draw. Its source offsets are offsets into `markdown`.
 */
export function markdownFileHtml(markdown: string): string {
  return (
    unsanitizedWordsHtml(markdown, false, false, true, false, false) ??
    escapedMarkdownHtml(markdown)
  );
}

/**
 * A piece of `markdownFileHtml`, safe to draw. apps/web's file preview keeps a link with no
 * address as a link; only its chat reads one as text.
 */
export const sanitizeMarkdownFileHtml = (html: string): string =>
  DOMPurify.sanitize(html, sanitizeOptions);

/** Words' HTML before sanitizing, or null when Words can't render it. */
function unsanitizedWordsHtml(
  markdown: string,
  sourcePositions: boolean,
  userMessage: boolean,
  math: MathSyntax,
  insights: boolean,
  preview: boolean | "text",
  inert = false,
): string | null {
  if (!ensureWordsInitialized()) return null;
  try {
    const openInsights = insights && !userMessage && markdown.includes("★ Insight");
    const directives = CODEX_DIRECTIVE_CANDIDATE.test(markdown);
    // Replies always carry positions, which read aloud matches its highlight to.
    const options = {
      ...wordsRenderOptions(sourcePositions || !userMessage || directives, userMessage, math),
      // apps/web's thought preview: `\(…\)` math too, and raw HTML dropped. Already-flattened
      // text passes "text", so a `<Button>` from its code spans shows as its source.
      ...(preview
        ? {
            texDelimiters: true,
            cjk: true,
            ...(preview === "text" ? { escapeHtml: true } : { skipHtml: true }),
          }
        : inert
          ? { skipHtml: true }
          : {}),
    };
    const render = (source: string) => wordsHtml(source, options);
    // An agent's reply: a Codex question block that ends it renders without its `:::` lines.
    const source = insights && !userMessage ? blankCodexQuestionFences(markdown) : markdown;
    const insight = openInsights ? insightSource(source, render) : null;
    const probeSource = preview || userMessage ? null : rawBreakProbeSource(source);
    const probe =
      probeSource === null
        ? null
        : openInsights
          ? (insightSource(probeSource, render)?.html ?? render(probeSource))
          : render(probeSource);
    const escapeProbe = () => {
      const respelled = escapedAlertProbeSource(source);
      return openInsights
        ? (insightSource(respelled, render)?.html ?? render(respelled))
        : render(respelled);
    };
    let rawHtml = markBlockquoteAlerts(
      insight?.html ?? render(source),
      insight?.marker ?? null,
      probe,
      escapeProbe,
    );
    const offsetOf = insight?.toOriginal ?? utf16Offsets(source);
    if (options.math && markdown.includes("$")) {
      rawHtml = literalFileLinks(rawHtml, markdown, offsetOf);
    }
    if (directives) rawHtml = codexDirectivesHtml(rawHtml, markdown, offsetOf);
    if (!userMessage) {
      const renderEscaped = (text: string) => wordsHtml(text, { ...options, escapeHtml: true });
      const generated = /data-sourcepos/i.test(markdown)
        ? openInsights
          ? (insightSource(source, renderEscaped)?.html ?? renderEscaped(source))
          : renderEscaped(source)
        : null;
      rawHtml = mathSourceOffsets(
        speechSourceOffsets(rawHtml, offsetOf, generated),
        offsetOf,
        sourcePositions,
      );
    } else if (directives) {
      rawHtml = mathSourceOffsets(rawHtml, offsetOf, sourcePositions);
    }
    rawHtml = restoreIpv6Hosts(fileLinksPastSanitizer(rawHtml));
    return userMessage ? rawHtml : preserveBareAnchorPlaceholders(rawHtml);
  } catch {
    return null;
  }
}

// DOMPurify's own list plus `file:`, a file link drawn as a chip, `t3-thread:`, the links agents
// write to other threads, `t3-citation:`, a quoted response, and `t3-context:`, a sent message's
// context chip, and `attachment:`, a picture saved in a notebook cell.
const ALLOWED_URI =
  /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|matrix|file|t3-thread|t3-citation|t3-context|attachment):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i;
const sanitizeOptions = {
  USE_PROFILES: { html: true, svg: true, svgFilters: true },
  ADD_ATTR: ["target", "rel", "class"],
  ALLOWED_URI_REGEXP: ALLOWED_URI,
};
const ANCHOR_HREF = /(<a\s[^>]*?href=")([^"]*)"/gi;

/** apps/web's normalizeLocalFileHref: the sanitizer reads `README.md:3` as a URL scheme and drops it. */
function fileLinksPastSanitizer(html: string): string {
  if (!html.includes("<a")) return html;
  return html.replace(ANCHOR_HREF, (whole, open: string, href: string) =>
    /^[^/:]+:\d/.test(href) && !ALLOWED_URI.test(href) && parseMarkdownFileLink(href)
      ? `${open}./${href}"`
      : whole,
  );
}

const ESCAPED_IPV6_HOST = /^(https?:\/\/)%5B([\da-f:.]+)%5D(?=(?::\d+)?(?:[/?#]|$))/i;

/** apps/web's restoreIpv6Host: Words escapes an IPv6 host's brackets; restore only those. */
function restoreIpv6Hosts(html: string): string {
  if (!html.includes("%5B")) return html;
  return html.replace(ANCHOR_HREF, (whole, open: string, href: string) => {
    const restored = href.replace(ESCAPED_IPV6_HOST, "$1[$2]");
    return restored !== href && parseUrl(restored) ? `${open}${restored}"` : whole;
  });
}

// Elements whose children run together; every other element is separated by a space.
const INLINE_PARENTS = new Set([
  "P",
  "LI",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "TD",
  "TH",
  "EM",
  "STRONG",
  "DEL",
  "A",
  "CODE",
  "SPAN",
  "SUP",
  "SUB",
  // Inline raw HTML the chat keeps.
  "B",
  "I",
  "S",
  "STRIKE",
  "INS",
  "KBD",
  "Q",
  "SAMP",
  "TT",
  "VAR",
  // Raw HTML blocks that hold one run of text, like a paragraph.
  "SUMMARY",
  "DT",
  "DD",
  // Inline raw HTML the chat unwraps to its text.
  "U",
  "MARK",
  "SMALL",
  "BIG",
  "ABBR",
  "CITE",
  "DFN",
  "FONT",
  "TIME",
]);

// Blocks stay apart even inside an element whose inline children run together, like paragraphs in a dd.
const BLOCK_CHILDREN = new Set([
  "P",
  "DIV",
  "PRE",
  "BLOCKQUOTE",
  "UL",
  "OL",
  "DL",
  "TABLE",
  "DETAILS",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
]);

// apps/web's parseChatThreadLinkHref: a thread route on this page's origin, the configured
// hosted app, or the message's own server is a thread link too.
const parseChatThreadLinkHref = (href: string, serverOrigin?: string | undefined) =>
  parseThreadLinkHref(href, threadLinkOrigins(serverOrigin));

function isInlineImage(node: Node): boolean {
  if (!(node instanceof Element)) return false;
  if (node.tagName === "IMG") return true;
  if (node.tagName !== "A") return false;
  const children = [...node.childNodes].filter(
    (child) => !(child instanceof Text) || child.data.trim() !== "",
  );
  const child = children[0];
  return children.length === 1 && child instanceof Element && child.tagName === "IMG";
}

// Labels of neighbouring badge images get a space; an empty image neither adds nor breaks one.
function inlineChildrenText(children: ReadonlyArray<Node>): string {
  let text = "";
  let afterLabeledImage = false;
  for (const child of children) {
    const value = renderedText(child);
    if (child instanceof Element && BLOCK_CHILDREN.has(child.tagName)) {
      text += ` ${value} `;
      afterLabeledImage = false;
      continue;
    }
    const image = isInlineImage(child);
    if (image && value === "") continue;
    text += image && afterLabeledImage ? ` ${value}` : value;
    afterLabeledImage = image;
  }
  return text;
}

function renderedText(node: Node): string {
  if (node instanceof Text) return node.data;
  if (!(node instanceof Element)) {
    return node instanceof DocumentFragment ? [...node.childNodes].map(renderedText).join(" ") : "";
  }
  if (node.tagName === "BR") return " ";
  if (node.tagName === "IMG") return node.getAttribute("alt") ?? "";
  // A task list's checkbox reads as copied text does.
  if (node instanceof HTMLInputElement && node.type === "checkbox") {
    return node.hasAttribute("checked") ? "[x]" : "[ ]";
  }
  // Footnote markers and the footnote list are not part of the message's prose.
  if (node.hasAttribute("data-footnotes") || node.hasAttribute("data-footnote-ref")) return "";
  if (node instanceof HTMLElement && node.hasAttribute("data-codex-artifact-template")) {
    return artifactTemplateBlockText(node, mSource);
  }
  const text = INLINE_PARENTS.has(node.tagName)
    ? inlineChildrenText([...node.childNodes])
    : [...node.childNodes].map(renderedText).join(" ");
  // Like copied text: 10<sup>6</sup> is not 106.
  if ([...node.childNodes].every((child) => child instanceof Text)) {
    const scripted = scriptNumber(node.tagName, text);
    if (scripted !== null) return scripted;
  }
  // A thread autolink's only text is its URL.
  return node.tagName === "A" && parseChatThreadLinkHref(text) !== null ? "a thread" : text;
}

/**
 * The text find reads from a piece of a Markdown file once drawn, from its sanitized `html`,
 * outside the DOM. Blocks are joined by "\0", not whitespace, so query spaces never match across
 * blocks. File chips and formulas are included, each formula as its `source` reads; other labels
 * drawing adds are missing, and a mounted piece's own count wins.
 */
export function markdownFindText(
  html: string,
  source: string,
  cwd: string | undefined,
  windowsDrivePaths?: boolean,
): string {
  if (typeof document === "undefined") return html;
  const root = document.createElement("div");
  root.innerHTML = html;
  drawMath(root);
  tagFindMath(root, source, { breaks: false, render: mathOffHtml(true) });
  resolveFindMath(root);
  fileLinkImages(root, cwd);
  // As the preview draws it: a prose path is a chip where the host can open it.
  autolink(root, absoluteFilePathLinks(windowsDrivePaths));
  fileChips(
    root,
    cwd,
    "inert",
    mSource,
    windowsDrivePaths === undefined ? {} : { windowsDrivePaths },
  );
  return collectFindRuns(root, true, true)
    .map((run) => run.text)
    .join("\0");
}

/**
 * apps/web markdownPlainText: Markdown as one line of the text it renders, without markup, link
 * targets or rendered math. `userMessage` reads it as a sent message does, a single `~` as text.
 * With `models`, a model the message draws as a chip reads as its slug.
 */
export function markdownPlainText(
  markdown: string,
  userMessage: boolean,
  models?: { readonly known: ReadonlyArray<MarkdownModelMention>; readonly cut: boolean },
): string {
  if (typeof document === "undefined") return markdown.replace(/\s+/g, " ").trim();
  const template = document.createElement("template");
  template.innerHTML = renderWordsHtml(markdown, false, userMessage, false);
  if (models !== undefined) modelMentionsAsSlugs(template.content, models.known, models.cut);
  return renderedText(template.content).replace(/\s+/g, " ").trim();
}

// Pierre loads with the first code block, so a thread paints without it.
const sharedHighlighter = (lang: string) =>
  Effect.tryPromise({
    try: () =>
      import("@pierre/diffs").then((diffs) =>
        diffs
          .getSharedHighlighter({
            themes: [HIGHLIGHT_THEMES.dark, HIGHLIGHT_THEMES.light],
            langs: [lang as SupportedLanguages],
            preferredHighlighter: "highlights",
          })
          .then((highlighter) => ({ diffs, highlighter })),
      ),
    catch: (error) => String(error),
  }).pipe(Effect.map(({ diffs, highlighter }) => ({ diffs, highlighter, lang })));

type LoadedHighlighter = {
  readonly diffs: typeof import("@pierre/diffs");
  readonly highlighter: DiffsHighlighter;
  readonly lang: string;
};

// Languages whose highlighter has loaded, so a redraw highlights in the same task, as apps/web's
// code blocks do once `use()` has the highlighter. Otherwise a theme switch would paint the new
// colours around code that is still plain for a frame.
const loadedHighlighters = new Map<string, LoadedHighlighter>();

function getPierreHighlighter(language: string): Effect.Effect<
  {
    readonly diffs: typeof import("@pierre/diffs");
    readonly highlighter: DiffsHighlighter;
    readonly lang: string;
  },
  string
> {
  // Shiki doesn't bundle a gitignore grammar; ini is a close match. The label keeps the fence's.
  return sharedHighlighter(language === "gitignore" ? "ini" : language).pipe(
    Effect.catch(() =>
      language === "text" ? Effect.fail("text highlighter unavailable") : sharedHighlighter("text"),
    ),
    Effect.tap((loaded) => Effect.sync(() => loadedHighlighters.set(language, loaded))),
  );
}

function sanitizeHighlightedHtml(shikiHtml: string): string {
  return DOMPurify.sanitize(shikiHtml, {
    USE_PROFILES: { html: true },
    ADD_ATTR: ["style", "class", "tabindex"],
  });
}

/** A code block's text; raw HTML code breaks its lines with `<br>`. */
function codeText(codeEl: Element): string {
  if (codeEl.querySelector("br") === null) return codeEl.textContent ?? "";
  const copy = codeEl.cloneNode(true) as Element;
  for (const br of copy.querySelectorAll("br")) br.replaceWith("\n");
  return copy.textContent ?? "";
}

/** Highlights `pre` now when its colours are cached or its language's highlighter has loaded. */
function highlightCodeElementNow(
  pre: HTMLPreElement,
  codeEl: Element,
  theme: "dark" | "light",
  frame: Omit<CodeFrameInput, "lang" | "code">,
): boolean {
  const code = codeText(codeEl);
  if (code.length === 0) return true;
  const lang = extractCodeLanguage(codeEl);
  const wantedTheme = appliedSyntaxThemeName(theme) ?? HIGHLIGHT_THEMES[theme];
  const cached = highlightedHtmlCache.get(`${wantedTheme}:${lang}:${code}`);
  if (cached !== undefined) {
    applyHighlightedHtml(pre, cached, { ...frame, lang, code });
    return true;
  }
  const loaded = loadedHighlighters.get(lang);
  if (loaded === undefined) return false;
  const themeName = resolveSyntaxThemeName(loaded.diffs, theme, HIGHLIGHT_THEMES[theme]);
  let html: string;
  try {
    html = sanitizeHighlightedHtml(
      loaded.highlighter.codeToHtml(code, { lang: loaded.lang, theme: themeName }),
    );
  } catch {
    return false;
  }
  if (highlightedHtmlCache.size >= MAX_HIGHLIGHT_CACHE) {
    const oldest = highlightedHtmlCache.keys().next().value;
    if (oldest !== undefined) highlightedHtmlCache.delete(oldest);
  }
  highlightedHtmlCache.set(`${themeName}:${lang}:${code}`, html);
  applyHighlightedHtml(pre, html, { ...frame, lang, code });
  return true;
}

function extractCodeLanguage(codeEl: Element): string {
  for (const cls of codeEl.classList) {
    if (cls.startsWith("language-")) {
      const lang = cls.slice("language-".length).trim().toLowerCase();
      if (lang.length > 0) return lang;
    }
  }
  return "text";
}

type RunCommand = ((command: string) => void) | null;

function highlightCodeElement(
  pre: HTMLPreElement,
  codeEl: Element,
  theme: "dark" | "light",
  isStale: () => boolean,
  resolve: M,
  onRun: RunCommand,
): Effect.Effect<void> {
  const code = codeText(codeEl);
  if (code.length === 0) return Effect.void;
  const lang = extractCodeLanguage(codeEl);
  const wantedTheme = appliedSyntaxThemeName(theme) ?? HIGHLIGHT_THEMES[theme];
  const cached = highlightedHtmlCache.get(`${wantedTheme}:${lang}:${code}`);
  const frame = { lang, code, resolve, onRun, isStale };
  if (cached !== undefined) {
    return Effect.sync(() => {
      if (isStale()) return;
      applyHighlightedHtml(pre, cached, frame);
    });
  }

  return getPierreHighlighter(lang).pipe(
    Effect.map(({ diffs, highlighter, lang: resolvedLang }) => {
      const themeName = resolveSyntaxThemeName(diffs, theme, HIGHLIGHT_THEMES[theme]);
      const html = sanitizeHighlightedHtml(
        highlighter.codeToHtml(code, { lang: resolvedLang, theme: themeName }),
      );
      // Until the syntax palette loads, the base palette's HTML is cached under its own name.
      return { html, cacheKey: `${themeName}:${lang}:${code}` };
    }),
    Effect.tap(({ html, cacheKey }) =>
      Effect.sync(() => {
        if (highlightedHtmlCache.size >= MAX_HIGHLIGHT_CACHE) {
          const oldest = highlightedHtmlCache.keys().next().value;
          if (oldest !== undefined) highlightedHtmlCache.delete(oldest);
        }
        highlightedHtmlCache.set(cacheKey, html);
        if (isStale()) return;
        applyHighlightedHtml(pre, html, frame);
      }),
    ),
    Effect.asVoid,
    Effect.ignore,
  );
}

interface CodeFrameInput {
  readonly lang: string;
  /** The fence's text as written, which copy and run use. */
  readonly code: string;
  readonly resolve: M;
  readonly onRun: RunCommand;
  /** The markdown was drawn again since: a pending diagram stays undrawn. */
  readonly isStale: () => boolean;
}

/**
 * apps/web extractPreCodeMeta: Words decodes `\\.` in a fence's info, so each block's `data-meta`
 * takes back the Windows paths its opening line wrote.
 */
function restoreFenceMeta(root: ParentNode, markdown: string) {
  for (const code of root.querySelectorAll<HTMLElement>(
    "pre[data-speech-start] > code[data-meta]",
  )) {
    const meta = code.getAttribute("data-meta") ?? "";
    const start = Number(code.parentElement?.getAttribute("data-speech-start"));
    code.setAttribute(
      "data-meta",
      restoreFenceMetaWindowsPaths(meta, fenceOpeningLine(markdown, start)),
    );
  }
}

function applyHighlightedHtml(
  pre: HTMLPreElement,
  sanitizedHtml: string,
  frame: CodeFrameInput,
): void {
  const template = document.createElement("template");
  template.innerHTML = sanitizedHtml;
  const highlightedPre = template.content.querySelector("pre");
  if (!highlightedPre) return;
  highlightedPre.classList.add("t3-highlights-pre");
  const title = extractFenceTitle(pre.querySelector("code")?.getAttribute("data-meta"));
  pre.replaceWith(codeBlockFrame(highlightedPre, frame, title));
}

const SHELL_LANGUAGE = /^(?:sh|bash|zsh|fish|shell|powershell|pwsh)$/;

/** apps/web MarkdownCodeBlock's `canRun`: a closed shell fence the terminal receives as shown. */
export function runnableShellCommand(lang: string, code: string): string | null {
  const command = code.trim();
  return SHELL_LANGUAGE.test(lang) &&
    code.endsWith("\n") &&
    command.length > 0 &&
    !command.endsWith("\\") &&
    // Control and invisible format characters (bidi overrides, zero-width) can make the
    // rendered command differ from what the terminal would receive.
    !/[\p{Cc}\p{Cf}]/u.test(code.slice(0, -1))
    ? command
    : null;
}

function iconSvg(node: IconNode): SVGElement {
  const svg = createElement(node, { width: 12, height: 12, "aria-hidden": "true" });
  return svg;
}

function iconButton(label: string, node: IconNode): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "t3-chat-codeblock-button";
  button.setAttribute("aria-label", label);
  button.title = label;
  button.append(iconSvg(node));
  return button;
}

// apps/web pierre-icons syntheticFileNameForLanguageId: a file name whose icon is the language's.
const LANGUAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  bash: "sh",
  csharp: "cs",
  elixir: "ex",
  haskell: "hs",
  javascript: "js",
  kotlin: "kt",
  markdown: "md",
  plaintext: "txt",
  powershell: "ps1",
  python: "py",
  ruby: "rb",
  rust: "rs",
  shell: "sh",
  shellscript: "sh",
  typescript: "ts",
  yaml: "yml",
};
let genericIconStyle: string | null | undefined;

/** The language's Pierre icon, or null where Pierre only has the generic file icon. */
export function languageIconStyle(lang: string): string | null {
  const name = lang === "dockerfile" ? "Dockerfile" : `file.${LANGUAGE_EXTENSIONS[lang] ?? lang}`;
  const style = fileTypeIconStyle(name);
  if (genericIconStyle === undefined) {
    genericIconStyle = fileTypeIconStyle("file.t3-no-such-language");
  }
  return style === genericIconStyle ? null : style;
}

/** apps/web MarkdownCodeBlockFrame: a language header with icon actions above the code. */
function codeBlockFrame(
  highlightedPre: HTMLPreElement,
  input: CodeFrameInput,
  title: string | null = null,
): HTMLDivElement {
  const { lang, resolve } = input;
  const frame = document.createElement("div");
  frame.className = "t3-chat-codeblock";
  frame.dir = "ltr";
  frame.dataset.language = lang;
  frame.dataset.wrap = "true";

  const header = document.createElement("div");
  header.className = "t3-chat-codeblock-header t3-chat-codeblock-header-sticky select-none";
  header.setAttribute("data-thread-find-ignore", "");
  const language = document.createElement("span");
  language.className = "t3-chat-codeblock-language";
  const iconStyle = languageIconStyle(lang);
  if (title !== null) {
    const icon = document.createElement("span");
    icon.className = "inline-block shrink-0";
    icon.setAttribute("aria-hidden", "true");
    icon.setAttribute(
      "style",
      fileTypeIconStyle(title.replace(INLINE_CODE_POSITION_PATTERN, "")) ??
        fileTypeIconStyle("file.t3-no-such-language") ??
        "",
    );
    const titleName = document.createElement("span");
    titleName.className = "truncate";
    titleName.dir = "ltr";
    titleName.textContent = title;
    language.append(icon, titleName);
  } else if (iconStyle === null) {
    const languageName = document.createElement("span");
    languageName.className = "truncate";
    languageName.textContent = lang;
    language.append(languageName);
  } else {
    const icon = document.createElement("span");
    icon.className = "inline-block shrink-0";
    icon.setAttribute("style", iconStyle);
    language.setAttribute("aria-label", resolve(msg`Language: ${{ language: lang }}`));
    language.title = lang;
    language.append(icon);
  }

  const toolbar = document.createElement("div");
  toolbar.className = "t3-chat-codeblock-toolbar";
  toolbar.setAttribute("role", "toolbar");
  toolbar.setAttribute("aria-label", resolve(msg("Code block actions")));

  const wrapLabel = (wrapped: boolean) =>
    wrapped ? resolve(msg("Disable line wrap")) : resolve(msg("Wrap lines"));
  const wrapButton = iconButton(wrapLabel(true), WrapText);
  wrapButton.setAttribute("aria-pressed", "true");
  wrapButton.addEventListener("click", () => {
    const wrapped = frame.dataset.wrap !== "true";
    frame.dataset.wrap = wrapped ? "true" : "false";
    wrapButton.setAttribute("aria-pressed", wrapped ? "true" : "false");
    wrapButton.setAttribute("aria-label", wrapLabel(wrapped));
    wrapButton.title = wrapLabel(wrapped);
  });

  const rawCode = highlightedPre.querySelector("code")?.textContent ?? "";
  const copyLabel = resolve(msg("Copy code"));
  const copyButton = iconButton(copyLabel, Copy);
  copyButton.addEventListener("click", () => {
    if (typeof navigator === "undefined" || !navigator.clipboard) return;
    void navigator.clipboard.writeText(rawCode.endsWith("\n") ? rawCode.slice(0, -1) : rawCode);
    const copied = resolve(msg("Copied"));
    copyButton.setAttribute("aria-label", copied);
    copyButton.title = copied;
    copyButton.replaceChildren(iconSvg(Check));
    window.setTimeout(() => {
      copyButton.setAttribute("aria-label", copyLabel);
      copyButton.title = copyLabel;
      copyButton.replaceChildren(iconSvg(Copy));
    }, 1200);
  });

  toolbar.append(wrapButton);
  const command = input.onRun === null ? null : runnableShellCommand(lang, input.code);
  if (command !== null && input.onRun !== null) {
    const run = input.onRun;
    const runButton = iconButton(resolve(msg("Run in terminal")), Play);
    runButton.addEventListener("click", () => run(command));
    toolbar.append(runButton);
  }
  toolbar.append(copyButton);
  header.append(language, toolbar);
  frame.append(header, highlightedPre);
  if (lang === "mermaid" && input.code.trim().length > 0) {
    mermaidView(frame, toolbar, wrapButton, highlightedPre, input);
  }
  return frame;
}

// The markdown redraws on each streamed token; a diagram waits for the text to settle.
const MERMAID_SETTLE_MS = 250;

/**
 * apps/web MarkdownMermaidCodeBlock: a mermaid fence shows its diagram, with a Show code /
 * Show diagram toggle. Pele loads on its own chunk only when a diagram first draws, and a
 * diagram that cannot load or draw falls back to the code with the reason above it.
 */
function mermaidView(
  frame: HTMLDivElement,
  toolbar: HTMLDivElement,
  wrapButton: HTMLButtonElement,
  pre: HTMLPreElement,
  input: CodeFrameInput,
) {
  const { resolve } = input;
  const diagram = document.createElement("div");
  diagram.className = "t3-chat-mermaid flex w-full justify-center overflow-x-auto p-3";
  diagram.dataset.markdownMermaid = "";
  diagram.dataset.markdownCopy = serializeCodeBlockToMarkdown(input.code, "mermaid");
  diagram.setAttribute("role", "img");
  diagram.setAttribute("aria-label", resolve(msg("Mermaid diagram")));
  const error = document.createElement("p");
  error.className = "m-0 px-3 pt-2 text-xs text-destructive";
  error.hidden = true;
  const toggle = iconButton("", Code);
  toolbar.prepend(toggle);
  frame.insertBefore(error, pre);
  frame.append(diagram);

  let showCode = false;
  let state: "idle" | "loading" | "drawn" = "idle";
  const apply = () => {
    // The source stays readable until the diagram has drawn, as apps/web's Suspense fallback.
    pre.hidden = !showCode && state === "drawn";
    diagram.hidden = showCode;
    wrapButton.hidden = !showCode;
    const label = showCode ? resolve(msg("Show diagram")) : resolve(msg("Show code"));
    toggle.setAttribute("aria-label", label);
    toggle.title = label;
    toggle.replaceChildren(iconSvg(showCode ? Workflow : Code));
  };
  const fail = (message: string) => {
    state = "idle";
    showCode = true;
    error.textContent = resolve(msg`Unable to render diagram: ${{ message }}`);
    error.hidden = false;
    apply();
  };
  const draw = () => {
    if (state !== "idle") return;
    state = "loading";
    window.setTimeout(() => {
      if (input.isStale() || !frame.isConnected) {
        state = "idle";
        return;
      }
      import("./markdown/mermaid.ts")
        .then(({ mountMermaid }) => mountMermaid(diagram, input.code.trim()))
        .then(
          (result) => {
            if (result._tag === "Drawn") {
              state = "drawn";
              error.hidden = true;
              apply();
            } else if (result._tag === "Unloaded") {
              fail(resolve(msg("The diagram renderer failed to load.")));
            } else {
              fail(result.message ?? resolve(msg("The diagram could not be rendered.")));
            }
          },
          () => fail(resolve(msg("The diagram renderer failed to load."))),
        );
    }, MERMAID_SETTLE_MS);
  };
  toggle.addEventListener("click", () => {
    showCode = !showCode;
    apply();
    if (!showCode) draw();
  });
  apply();
  draw();
}

export const TableCopy = Schema.Struct({
  /** The copy button's id, which the format menu anchors to. */
  anchorId: Schema.String,
  markdown: Schema.String,
  csv: Schema.String,
  html: Schema.String,
  /** apps/web "Copy for chat apps": aligned plain text, with a table for rich targets. */
  chatText: Schema.String,
  chatHtml: Schema.String,
});
export type TableCopy = typeof TableCopy.Type;

let tableButtonCount = 0;

/**
 * apps/web MarkdownTable: the table in a container with a copy button under it. The button asks
 * the host for the Markdown/CSV/HTML menu; without a host it copies the Markdown.
 */
export function tableFrame(
  table: HTMLTableElement,
  resolve: M,
  onCopy: ((copy: TableCopy) => void) | null,
): HTMLDivElement {
  const frame = document.createElement("div");
  frame.className = "t3-chat-table";
  table.replaceWith(frame);
  const scroller = document.createElement("div");
  scroller.className = "t3-chat-table-scroll";
  scroller.append(table);
  const footer = document.createElement("div");
  footer.className = "t3-chat-table-footer";
  footer.setAttribute("data-thread-find-ignore", "");
  const button = iconButton(resolve(msg("Copy table")), Copy);
  tableButtonCount += 1;
  button.id = `t3-chat-table-copy-${tableButtonCount}`;
  button.setAttribute("data-table-copy", "");
  button.setAttribute("aria-haspopup", onCopy === null ? "false" : "menu");
  button.addEventListener("click", () => {
    const markdown = serializeTableElementToMarkdown(table);
    if (onCopy !== null) {
      const chat = serializeTableElementForChat(table);
      onCopy({
        anchorId: button.id,
        markdown,
        csv: serializeTableElementToCsv(table),
        html: serializeTableElementToHtml(table),
        chatText: chat.text,
        chatHtml: chat.html,
      });
      return;
    }
    if (typeof navigator === "undefined" || !navigator.clipboard) return;
    void navigator.clipboard.writeText(markdown);
    showTableCopied(button, resolve, true);
    window.setTimeout(() => showTableCopied(button, resolve, false), 1200);
  });
  footer.append(button);
  frame.append(scroller, footer);
  return frame;
}

function showTableCopied(button: Element, resolve: M, copied: boolean) {
  const label = copied ? resolve(msg("Copied")) : resolve(msg("Copy table"));
  if (button.getAttribute("aria-label") === label) return;
  button.setAttribute("aria-label", label);
  button.setAttribute("title", label);
  button.replaceChildren(iconSvg(copied ? Check : Copy));
}

// apps/web MarkdownExternalLink: inline-level, so triple-click selection runs through the chip.
const SVG_NS = "http://www.w3.org/2000/svg";
let gradientCount = 0;

function sourceControlSvg(icon: SourceControlIcon): SVGSVGElement {
  // Gradient ids are document-wide, and one page can show the same mark many times.
  gradientCount += 1;
  const prefix = `t3-md-mark-${gradientCount}`;
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", icon.viewBox);
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "t3-chat-link-favicon");
  if (icon.gradients && icon.gradients.length > 0) {
    const defs = document.createElementNS(SVG_NS, "defs");
    for (const gradient of icon.gradients) {
      const element = document.createElementNS(SVG_NS, "linearGradient");
      element.id = `${prefix}-${gradient.id}`;
      for (const key of ["x1", "y1", "x2", "y2"] as const) {
        element.setAttribute(key, String(gradient[key]));
      }
      if (gradient.transform) element.setAttribute("gradientTransform", gradient.transform);
      element.setAttribute("gradientUnits", "userSpaceOnUse");
      for (const stop of gradient.stops) {
        const node = document.createElementNS(SVG_NS, "stop");
        node.setAttribute("offset", String(stop.offset));
        node.setAttribute("stop-color", stop.color);
        if (stop.opacity !== undefined) node.setAttribute("stop-opacity", String(stop.opacity));
        element.append(node);
      }
      defs.append(element);
    }
    svg.append(defs);
  }
  for (const path of icon.paths) {
    const node = document.createElementNS(SVG_NS, "path");
    node.setAttribute("d", path.d);
    node.setAttribute(
      "fill",
      path.fill === undefined
        ? "none"
        : typeof path.fill === "string"
          ? path.fill
          : `url(#${prefix}-${path.fill.gradient})`,
    );
    if (path.fillRule) node.setAttribute("fill-rule", path.fillRule);
    if (path.fillOpacity !== undefined) node.setAttribute("fill-opacity", String(path.fillOpacity));
    if (path.stroke) node.setAttribute("stroke", path.stroke);
    if (path.strokeWidth !== undefined) {
      node.setAttribute("stroke-width", String(path.strokeWidth));
    }
    svg.append(node);
  }
  return svg;
}

const failedFaviconHosts = new Set<string>();

function globeIcon(): SVGElement {
  const svg = createElement(Globe, { "aria-hidden": "true" });
  svg.setAttribute("class", "t3-chat-link-favicon");
  return svg;
}

/** apps/web MarkdownLinkFavicon: the host's mark, its favicon, or a globe. */
function linkFavicon(host: string): HTMLSpanElement {
  const span = document.createElement("span");
  span.className = "t3-chat-link-icon";
  span.setAttribute("aria-hidden", "true");
  const definition = sourceControlClients.findByPublicDomain(host);
  if (definition !== undefined && definition.icon !== null) {
    span.append(sourceControlSvg(definition.icon));
    return span;
  }
  const faviconUrl =
    definition === undefined && !failedFaviconHosts.has(host)
      ? faviconUrlForOrigin(`https://${host}`)
      : null;
  if (faviconUrl === null) {
    span.append(globeIcon());
    return span;
  }
  const img = document.createElement("img");
  img.src = faviconUrl;
  img.alt = "";
  img.loading = "lazy";
  img.draggable = false;
  img.className = "t3-chat-link-favicon t3-chat-link-favicon-image";
  img.addEventListener("error", () => {
    failedFaviconHosts.add(host);
    img.replaceWith(globeIcon());
  });
  span.append(img);
  return span;
}

function externalLinkHost(href: string): string | null {
  try {
    const url = new URL(href.startsWith("//") ? `https:${href}` : href);
    return url.protocol === "http:" || url.protocol === "https:" ? url.hostname || null : null;
  } catch {
    return null;
  }
}

/** apps/web MarkdownExternalLinkContent: the favicon rides on the label's first characters. */
function decorateExternalLink(anchor: HTMLAnchorElement, host: string) {
  const onlyText = [...anchor.childNodes].every((child) => child.nodeType === Node.TEXT_NODE);
  const lead = document.createElement("span");
  lead.className = "t3-chat-link-lead";
  lead.append(linkFavicon(host));
  if (!onlyText) {
    lead.classList.add("t3-chat-link-lead-wrap");
    const first = anchor.firstChild;
    if (first !== null) lead.append(first);
    anchor.prepend(lead);
    return;
  }
  const text = anchor.textContent ?? "";
  const protocol = /^https?:\/\//i.exec(text)?.[0];
  const leading = protocol ? protocol.length : (Array.from(text.slice(0, 2))[0]?.length ?? 0);
  lead.append(text.slice(0, leading));
  const rest = [...text.slice(leading).matchAll(/\s+|\S+/g)].map(({ 0: word }) => {
    // Keep short labels such as PR numbers intact in narrow table columns.
    if (word.length <= 16) return document.createTextNode(word);
    const span = document.createElement("span");
    span.className = "t3-chat-link-break";
    span.textContent = word;
    return span;
  });
  anchor.replaceChildren(lead, ...rest);
}

type TextLink = Pick<ReferenceAutolink, "index" | "text" | "label" | "url"> & {
  readonly kind?: ReferenceAutolink["kind"];
};

/** apps/web wordsHast's linkText: a bare `t3-thread://` link in prose links to its thread. */
const bareThreadLinks = (text: string): ReadonlyArray<TextLink> =>
  text.includes(`${THREAD_LINK_PROTOCOL}://`)
    ? Array.from(bareThreadLinkMatches(text), (match) => ({
        index: match.index,
        text: match[0],
        label: match[0],
        url: match[0],
      }))
    : [];

/**
 * apps/web's remarkLinkAbsoluteFilePaths: a bare absolute file path or `file:///` URL in prose links to itself; a
 * drive path (`C:\x`) as a Markdown link to it does, unless the host can't open drive paths.
 */
const absoluteFilePathLinks =
  (windowsDrivePaths: boolean | undefined) =>
  (text: string): ReadonlyArray<TextLink> =>
    absoluteFilePathMatches(text, windowsDrivePaths).map(({ index, path, href }) => ({
      index,
      text: path,
      label: path,
      url: isWindowsDrivePath(path) ? `file:///${href.replaceAll("\\", "/")}` : href,
    }));

function autolink(node: HTMLElement, find: (text: string) => ReadonlyArray<TextLink>) {
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT, {
    acceptNode: (text) =>
      text.parentElement?.closest("a, code, pre, svg")
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT,
  });
  const texts: Array<Text> = [];
  for (let next = walker.nextNode(); next !== null; next = walker.nextNode()) {
    texts.push(next as Text);
  }
  for (const text of texts) {
    const value = text.data;
    const found = find(value);
    if (found.length === 0) continue;
    const parts: Array<Node> = [];
    let start = 0;
    for (const reference of found) {
      if (start < reference.index) {
        parts.push(document.createTextNode(value.slice(start, reference.index)));
      }
      const anchor = document.createElement("a");
      anchor.href = reference.url;
      anchor.textContent = reference.label;
      if (reference.kind !== undefined) anchor.dataset.pullRequestAutolink = reference.kind;
      parts.push(anchor);
      start = reference.index + reference.text.length;
    }
    if (start < value.length) parts.push(document.createTextNode(value.slice(start)));
    text.replaceWith(...parts);
  }
}

/**
 * A thread link's place in the app. Links go through the linked-thread route with the message's
 * environment as `here`, which App resolves: a thread this client reaches opens directly, one
 * only the message's environment links to is read through it, as apps/web's MarkdownThreadLink.
 */
function threadLinkPath(link: ThreadLink): string {
  return `/linked/${LINK_HERE}/${encodeURIComponent(link.environmentId ?? LINK_HERE)}/${encodeURIComponent(link.threadId)}`;
}

const ChangeRequest = Schema.NullOr(Schema.Struct({ provider: Schema.String, url: Schema.String }));

/** Environment id to its saved label, so a link to another machine's thread can name it. */
const EnvironmentLabels = Schema.Record(Schema.String, Schema.String);
const AttachedImages = Schema.Record(Schema.String, Schema.String);

const MarkdownArgs = {
  markdown: Schema.String,
  theme: Schema.Literals(["dark", "light"]),
  /** The view's `h.reads.i18n.locale`; code block buttons render English without it. */
  locale: Schema.optional(Schema.String),
  /** A pull request or issue body's change request: its host's `#12` and SHA references link. */
  changeRequest: Schema.optional(ChangeRequest),
  /** An issue's page: root-relative media resolve on its host, with no other forge formatting. */
  mediaPage: Schema.optional(ChangeRequest),
  /** The thread's checkout: workspace-relative file paths resolve against it. */
  cwd: Schema.optional(Schema.String),
  /** A Markdown file's folder: its relative links and images resolve from it instead of `cwd`. */
  baseDir: Schema.optional(Schema.String),
  environmentLabels: Schema.optional(EnvironmentLabels),
  /** The message's server: a thread link on its origin is a thread link. */
  serverOrigin: Schema.optional(Schema.String),
  /** False where the message's host cannot open Windows drive paths: they stay code. */
  windowsDrivePaths: Schema.optional(Schema.Boolean),
  /** The host's home folder, which `~/` links name. */
  homeDirectory: Schema.optional(Schema.String),
  /** Sizes the server read for the message's local images: their frames take them at once. */
  mediaSizes: Schema.optional(OrchestrationV2MessageMediaSizes),
  /** Pictures saved with the Markdown, by name, which `attachment:name` images show. */
  attachedImages: Schema.optional(AttachedImages),
  /** A sent message: see `renderWordsHtml`, and soft line breaks break. */
  userMessage: Schema.optional(Schema.Boolean),
  /** apps/web's `lineBreaks`: single newlines break, as a sent message's do. */
  lineBreaks: Schema.optional(Schema.Boolean),
  /** How the message's `t3-context:` links draw. */
  contextChips: Schema.optional(Schema.Array(MarkdownContextChip)),
  /** An assistant message: `★ Insight ───` blocks draw as insight callouts, as apps/web's. */
  insights: Schema.optional(Schema.Boolean),
  /** The models and skills its mentions name, which draw as chips. */
  mentions: Schema.optional(MarkdownMentions),
  /**
   * A piece of a Markdown file, sanitized `markdownFileHtml`: drawn in place of `markdown`, which
   * is the whole file its source offsets point into.
   */
  html: Schema.optional(Schema.String),
  /** A reply still streaming: its finished blocks stay drawn, as apps/web's ChatMarkdown keeps them. */
  streaming: Schema.optional(Schema.Boolean),
  /**
   * apps/web's inert Markdown, for saved documents: no raw HTML, links as their text, and images
   * other than `attachment:` ones as their alt text, so it loads no URL and acts on no link.
   */
  inert: Schema.optional(Schema.Boolean),
};

interface MarkdownInput {
  readonly markdown: string;
  readonly theme: "dark" | "light";
  readonly locale?: string | undefined;
  readonly changeRequest?: { readonly provider: string; readonly url: string } | null | undefined;
  readonly mediaPage?: { readonly provider: string; readonly url: string } | null | undefined;
  readonly cwd?: string | undefined;
  readonly baseDir?: string | undefined;
  readonly environmentLabels?: Readonly<Record<string, string>> | undefined;
  readonly serverOrigin?: string | undefined;
  readonly windowsDrivePaths?: boolean | undefined;
  readonly homeDirectory?: string | undefined;
  readonly mediaSizes?: OrchestrationV2MessageMediaSizes | undefined;
  readonly attachedImages?: Readonly<Record<string, string>> | undefined;
  /** apps/web's onTaskListChange: task checkboxes stay enabled and report their marker. */
  readonly editableTasks?: boolean | undefined;
  readonly userMessage?: boolean | undefined;
  readonly lineBreaks?: boolean | undefined;
  readonly contextChips?: ReadonlyArray<MarkdownContextChip> | undefined;
  readonly insights?: boolean | undefined;
  readonly mentions?: MarkdownMentions | undefined;
  readonly html?: string | undefined;
  readonly streaming?: boolean | undefined;
  readonly inert?: boolean | undefined;
}

function openThreadLink(event: Event, threadPath: string) {
  if (
    !(event instanceof MouseEvent) ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.button !== 0
  ) {
    return;
  }
  event.preventDefault();
  window.history.pushState(null, "", threadPath);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

/**
 * apps/web MarkdownThreadLink's copy for a thread on another machine: "Thread on {label}" when the
 * link has no text of its own, and "Read the thread on {label}" as its tooltip.
 */
function decorateThreadLink(
  anchor: HTMLAnchorElement,
  link: ThreadLink,
  href: string,
  resolve: M,
  labels: Readonly<Record<string, string>> | undefined,
  serverOrigin: string | undefined,
) {
  const machine = link.environmentId === null ? undefined : labels?.[link.environmentId];
  const written = (anchor.textContent ?? "").trim();
  // An autolink's text is its own URL, which is no label.
  const ownText =
    written.length > 0 &&
    written !== href &&
    parseChatThreadLinkHref(written, serverOrigin) === null;
  const title = ownText
    ? written
    : machine !== undefined
      ? resolve(msg`Thread on ${{ label: machine }}`)
      : resolve(msg("Thread"));
  anchor.classList.add("t3-chat-thread-link");
  anchor.setAttribute("aria-label", resolve(msg`Thread, ${{ title }}`));
  if (machine !== undefined) {
    anchor.title = resolve(msg`Read the thread on ${{ label: machine }}`);
  } else {
    markThreadChip(anchor, { environmentId: link.environmentId ?? "", threadId: link.threadId });
  }
  const icon = createElement(MessagesSquare, {
    width: "1em",
    height: "1em",
    "aria-hidden": "true",
  });
  icon.setAttribute("class", "t3-chat-file-link-icon");
  const label = document.createElement("span");
  label.append(...(ownText ? anchor.childNodes : [title]));
  const dir = textDirection(title);
  if (dir !== undefined) label.dir = dir;
  anchor.replaceChildren(icon, label);
}

// Each link whose drawing reads the server's origin, as written, so a late origin redraws only it.
const writtenLinks = new WeakMap<HTMLAnchorElement, HTMLAnchorElement>();

function decorateLinks(node: HTMLElement, input: MarkdownInput, resolve: M) {
  for (const anchor of node.querySelectorAll<HTMLAnchorElement>("a[href]")) {
    if (anchor.dataset.fileChip !== undefined) continue;
    decorateLink(anchor, input, resolve);
  }
}

const threadLinkKey = (href: string, serverOrigin: string | undefined) => {
  const link = parseChatThreadLinkHref(href, serverOrigin);
  return link === null ? null : threadLinkPath(link);
};

/**
 * The server's origin alone changed: the links it reads differently draw again from their written
 * form, and the rest of the message, its text and any selection in it, stays as drawn.
 */
function redrawOriginLinks(node: HTMLElement, from: MarkdownInput, to: MarkdownInput) {
  const resolve = messagesFor(to.locale);
  for (const anchor of node.querySelectorAll<HTMLAnchorElement>("a[href]")) {
    const written = writtenLinks.get(anchor);
    if (written === undefined) continue;
    const href = written.getAttribute("href") ?? "";
    const text = (written.textContent ?? "").trim();
    if (
      threadLinkKey(href, from.serverOrigin) === threadLinkKey(href, to.serverOrigin) &&
      threadLinkKey(text, from.serverOrigin) === threadLinkKey(text, to.serverOrigin)
    ) {
      continue;
    }
    const fresh = written.cloneNode(true) as HTMLAnchorElement;
    anchor.replaceWith(fresh);
    decorateLink(fresh, to, resolve);
  }
  const blocks = drawnBlocks.get(node);
  if (blocks !== undefined) drawnBlocks.set(node, { ...blocks, input: to });
}

/** `next` is what `drawn` drew but for the server's origin, whose links are redrawn in place. */
function redrawnForOrigin(node: HTMLElement, drawn: MarkdownInput, next: MarkdownInput) {
  if (drawn.serverOrigin === next.serverOrigin) return false;
  if (!sameInput(drawn, { ...next, serverOrigin: drawn.serverOrigin })) return false;
  redrawOriginLinks(node, drawn, next);
  return true;
}

function decorateLink(anchor: HTMLAnchorElement, input: MarkdownInput, resolve: M) {
  const href = anchor.getAttribute("href") ?? "";
  const threadLink = parseChatThreadLinkHref(href, input.serverOrigin);
  const host = externalLinkHost(href);
  if (threadLink !== null || host !== null) {
    writtenLinks.set(anchor, anchor.cloneNode(true) as HTMLAnchorElement);
  }
  if (threadLink !== null) {
    const threadPath = threadLinkPath(threadLink);
    decorateThreadLink(
      anchor,
      threadLink,
      href,
      resolve,
      input.environmentLabels,
      input.serverOrigin,
    );
    anchor.setAttribute("href", threadPath);
    anchor.addEventListener("click", (event) => openThreadLink(event, threadPath));
    return;
  }
  // apps/web ChatMarkdown's workflow run Link: the run opens in the app, not a reloaded page.
  const workflowRun = parseWorkflowRunHref(href);
  if (workflowRun !== null) {
    const runPath = `/workflows?${new URLSearchParams({ env: workflowRun.environmentId, run: workflowRun.runId })}`;
    anchor.setAttribute("href", runPath);
    if ((anchor.textContent ?? "").length === 0)
      anchor.setAttribute("data-markdown-image-link", "");
    anchor.addEventListener("click", (event) => openThreadLink(event, runPath));
    return;
  }
  if (host === null) return;
  anchor.setAttribute("target", "_blank");
  anchor.setAttribute("rel", "noopener noreferrer");
  const autolinked = anchor.dataset.pullRequestAutolink;
  if (autolinked === "commit") anchor.classList.add("font-mono");
  if ((anchor.textContent ?? "").length === 0) {
    anchor.setAttribute("data-markdown-image-link", "");
    return;
  }
  if (autolinked === undefined) decorateExternalLink(anchor, host);
}

/** What a chip's click asks of its host; without a host chips stay inert, as before. */
type ChipMode = "link" | "menu" | "inert";

const chipTargets = new WeakMap<Element, FileChipTarget>();

/** File links and file-path code spans become file chips, as apps/web's ChatMarkdown draws them. */
/** A link to a local file or editor URL keeps only its text. */
function unwrapLocalFileLinks(node: HTMLElement) {
  for (const anchor of node.querySelectorAll<HTMLAnchorElement>("a[href]")) {
    const href = anchor.getAttribute("href") ?? "";
    if (parseMarkdownFileLink(href) !== null || isLocalEditorFileHref(href)) {
      anchor.replaceWith(...anchor.childNodes);
    }
  }
}

const isLocalEditorFileHref = (href: string) => {
  try {
    return isLocalEditorFileUrl(new URL(href));
  } catch {
    return false;
  }
};

function fileChips(
  node: HTMLElement,
  cwd: string | undefined,
  mode: ChipMode,
  resolve: M,
  host: HostPaths = {},
) {
  const found = findFileChips(node, cwd, host);
  if (found.length === 0) return;
  const labels = fileChipLabels(found.map(({ chip }) => chip));
  found.forEach(({ element, chip, copy, spoken }, index) => {
    // apps/web MarkdownFileLink: a link's own descriptive label is the link itself, not a chip.
    if (
      !spoken &&
      element instanceof HTMLAnchorElement &&
      element.dataset.fileImage === undefined
    ) {
      labelledFileLink(element, chip, copy, mode, cwd);
      return;
    }
    const chipElement = fileChipElement(chip, labels[index] ?? chip.filePath, copy, {
      interactive: mode === "link",
      resolve,
    });
    if (spoken) chipElement.dataset.spokenFile = "";
    if (mode === "inert") {
      const span = document.createElement("span");
      span.className = chipElement.className;
      span.dir = "ltr";
      span.title = chip.targetPath;
      span.dataset.markdownCopy = copy;
      if (spoken) span.dataset.spokenFile = "";
      span.append(...chipElement.childNodes);
      element.replaceWith(span);
      return;
    }
    chipTargets.set(chipElement, fileChipTarget(chip, chipElement.id, cwd));
    element.replaceWith(chipElement);
  });
}

let labelledFileLinks = 0;

function labelledFileLink(
  anchor: HTMLAnchorElement,
  chip: FileChip,
  copy: string,
  mode: ChipMode,
  cwd: string | undefined,
) {
  if (mode === "inert") {
    const span = document.createElement("span");
    span.dataset.markdownCopy = copy;
    span.append(...anchor.childNodes);
    anchor.replaceWith(span);
    return;
  }
  labelledFileLinks += 1;
  anchor.id = `t3-chat-file-label-${labelledFileLinks}`;
  anchor.href = chip.targetPath;
  anchor.title = chip.targetPath;
  // Draggable links stop Chromium's triple-click line selection unless text stays selectable.
  anchor.className = "select-text";
  anchor.dataset.markdownCopy = copy;
  anchor.dataset.fileChip = "";
  if (mode === "menu") anchor.setAttribute("aria-haspopup", "menu");
  chipTargets.set(anchor, fileChipTarget(chip, anchor.id, cwd));
}

/**
 * apps/web wordsHast's task lists: an item opening with a checkbox (tight items hold it in the
 * `<li>`, loose ones in its first `<p>`) drops its bullet for the checkbox, which stays read-only
 * unless `editable` names the source: then it records its `[ ]` marker's offset for a toggle.
 */
function taskLists(
  node: HTMLElement,
  editable: { markdown: string; resolve: M } | null,
): Array<{ readonly input: HTMLInputElement; readonly offset: number }> {
  const offsetOf = editable === null ? null : utf16Offsets(editable.markdown);
  const pending: Array<{ readonly input: HTMLInputElement; readonly offset: number }> = [];
  for (const input of node.querySelectorAll<HTMLInputElement>(
    "li > input, li > p:first-child > input",
  )) {
    if (input.type !== "checkbox" || input.previousSibling !== null) continue;
    const item =
      input.parentElement?.tagName === "P"
        ? input.parentElement.parentElement
        : input.parentElement;
    if (item === null || item.tagName !== "LI") continue;
    item.classList.add("task-list-item");
    item.parentElement?.classList.add("contains-task-list");
    const start = Number(item.getAttribute("data-sourcepos")?.split("-")[0]);
    input.disabled = true;
    if (editable !== null && offsetOf !== null && Number.isSafeInteger(start)) {
      pending.push({ input, offset: offsetOf(start) });
    }
  }
  return pending;
}

interface RenderHandlers {
  readonly onTableCopy: ((copy: TableCopy) => void) | null;
  readonly onRun: RunCommand;
  readonly chips: ChipMode;
  /** Host images load through asset URLs only with a resolver; otherwise they show as unavailable. */
  readonly images: Readonly<Record<string, MintedMedia>> | null;
  readonly onImages: ((requests: ReadonlyArray<ImageRequest>) => void) | null;
  /** The owner opens files: a host audio chip's name opens it in Files. */
  readonly openFiles: boolean;
  /** The owner takes an artifact template's prompt: its card offers "Use template". */
  readonly useTemplates: boolean;
}

/**
 * What a streamed reply drew, block by block, and the input it drew them for. A block whose
 * source still reads the same keeps its nodes, so a selection in it survives the next token.
 * Blocks are counted, not held: highlighting later swaps a code block's `pre` for its frame.
 */
interface DrawnBlocks {
  readonly input: MarkdownInput;
  readonly sources: ReadonlyArray<string>;
  readonly counts: ReadonlyArray<number>;
}

// Kept for the element's life, as apps/web keeps a streamed reply's blocks once it finishes.
const drawnBlocks = new WeakMap<HTMLElement, DrawnBlocks>();

/**
 * apps/web ChatMarkdown's streaming blocks: a streaming reply draws as `splitMarkdownBlocks`'
 * pieces, and only the ones that changed draw again. `reuse` false draws every block afresh.
 */
function drawMarkdown(
  node: HTMLElement,
  input: MarkdownInput,
  handlers: RenderHandlers,
  frame: CodeFrame,
  reuse: boolean,
): DrawResult {
  const previous = drawnBlocks.get(node);
  if (
    (input.streaming !== true && previous === undefined) ||
    input.editableTasks === true ||
    input.html !== undefined
  ) {
    drawnBlocks.delete(node);
    return drawSource(node, input.markdown, 0, input, handlers, frame);
  }
  const sources = splitMarkdownBlocks(input.markdown) ?? [input.markdown];
  const sameRest =
    reuse &&
    previous !== undefined &&
    sameInput(
      { ...previous.input, markdown: "" },
      {
        ...input,
        markdown: "",
      },
    );
  let kept = 0;
  if (sameRest) {
    while (kept < sources.length && previous.sources[kept] === sources[kept]) kept++;
  }
  const counts = sameRest ? previous.counts.slice(0, kept) : [];
  const keptNodes = counts.reduce((total, count) => total + count, 0);
  while (node.childNodes.length > keptNodes) node.lastChild?.remove();
  const result: DrawResult = { blocks: [], pendingTasks: [] };
  // A kept code block whose highlighter hadn't loaded waits on this draw's highlighting instead.
  for (const pre of node.querySelectorAll("pre")) {
    const code = pre.querySelector("code");
    if (code !== null && pre.closest(".t3-chat-codeblock") === null) {
      result.blocks.push({ pre, code });
    }
  }
  let offset = sources.slice(0, kept).reduce((length, source) => length + source.length, 0);
  for (const source of sources.slice(kept)) {
    const piece = node.ownerDocument.createElement("div");
    const drawn = drawSource(piece, source, offset, input, handlers, frame);
    result.blocks.push(...drawn.blocks);
    counts.push(piece.childNodes.length);
    node.append(...piece.childNodes);
    offset += source.length;
  }
  drawnBlocks.set(node, { input, sources, counts });
  return result;
}

/** Read-aloud's source offsets for a block drawn on its own, moved to where it sits in the message. */
export function shiftSpeechOffsets(root: ParentNode, offset: number) {
  for (const element of root.querySelectorAll<HTMLElement>("[data-speech-start]")) {
    element.dataset.speechStart = String(Number(element.dataset.speechStart) + offset);
    element.dataset.speechEnd = String(Number(element.dataset.speechEnd) + offset);
  }
}

interface DrawResult {
  readonly blocks: Array<{ readonly pre: HTMLPreElement; readonly code: Element }>;
  readonly pendingTasks: Array<{ readonly input: HTMLInputElement; readonly offset: number }>;
}

type CodeFrame = Omit<CodeFrameInput, "lang" | "code">;

/**
 * apps/web's wordsHast: in a change request or issue body, a root-relative link or image means
 * the forge (a GitLab upload is its project's), never a path on the machine rendering it.
 */
function resolvePageMedia(
  root: DocumentFragment,
  page: { readonly provider: string; readonly url: string } | null | undefined,
) {
  if (!page) return;
  for (const link of root.querySelectorAll<HTMLAnchorElement>("a[href]")) {
    link.setAttribute("href", resolveChangeRequestMediaUrl(link.getAttribute("href") ?? "", page));
  }
  for (const image of root.querySelectorAll<HTMLImageElement>("img[src]")) {
    image.setAttribute("src", resolveChangeRequestMediaUrl(image.getAttribute("src") ?? "", page));
  }
}

/** apps/web wordsHast's makeInert: what a saved document's Markdown may draw. */
function makeInert(root: DocumentFragment) {
  for (const link of root.querySelectorAll("a")) link.replaceWith(...link.childNodes);
  for (const image of root.querySelectorAll("img")) {
    if (image.getAttribute("src")?.startsWith("attachment:")) continue;
    image.replaceWith(image.getAttribute("alt") ?? "");
  }
  for (const code of root.querySelectorAll("code")) {
    if (code.parentElement?.tagName !== "PRE") code.replaceWith(code.textContent ?? "");
    else if ([...code.classList].some((name) => name.toLowerCase() === "language-mermaid"))
      code.className = "language-text";
  }
}

/** `markdown`, which starts `offset` into the message, drawn into `node` in place of its children. */
function drawSource(
  node: HTMLElement,
  markdown: string,
  offset: number,
  input: MarkdownInput,
  handlers: RenderHandlers,
  frame: CodeFrame,
): DrawResult {
  const resolve = frame.resolve;
  {
    // Parsed inert first, so a host path in an image never loads from the app's origin.
    const template = document.createElement("template");
    template.innerHTML =
      input.html ??
      renderWordsHtml(
        markdown,
        input.editableTasks === true,
        input.userMessage === true,
        input.changeRequest ? "dollar" : true,
        input.insights === true,
        false,
        input.inert === true,
      );
    restoreFenceMeta(template.content, markdown);
    if (input.inert === true) makeInert(template.content);
    if (offset > 0) shiftSpeechOffsets(template.content, offset);
    resolvePageMedia(template.content, input.changeRequest ?? input.mediaPage);
    drawMath(template.content);
    assignHeadingIds(template.content);
    applyTextDirection(template.content);
    drawAlerts(template.content, resolve);
    drawArtifactTemplates(template.content, resolve, handlers.useTemplates);
    // Ahead of images: a context reference written as an image is a chip, not a picture.
    if (input.userMessage === true || input.lineBreaks === true) {
      breakSoftLines(template.content, input.userMessage === true || !hasRawHeading(markdown));
    }
    drawContextChips(template.content, input.contextChips ?? []);
    drawMentionChips(template.content, input.mentions, {
      locale: input.locale ?? "",
      canOpen: handlers.openFiles,
    });
    prepareImages(
      template.content,
      input.baseDir ?? input.cwd,
      handlers.images !== null,
      resolve,
      input.locale ?? DEFAULT_LOCALE,
      handlers.openFiles,
      input.mediaSizes,
      input.attachedImages,
    );
    node.replaceChildren(template.content);
    // apps/web's sourceControlContent: an issue's or change request's paths are its author's,
    // not this machine's, so they stay as written.
    const forgeContent = Boolean(input.changeRequest ?? input.mediaPage);
    if (input.inert !== true) autolink(node, bareThreadLinks);
    if (!forgeContent && input.inert !== true) {
      autolink(node, absoluteFilePathLinks(input.windowsDrivePaths));
    }
    if (input.userMessage !== true) {
      // A file piece's formulas are a few of the whole file's, which read aloud never reaches.
      if (input.html === undefined) tagSpeechMath(node, markdown, offset);
      tagFindMath(node, markdown, {
        breaks: input.lineBreaks === true,
        render: mathOffHtml(input.changeRequest ? "dollar" : true),
      });
    }
    const find = changeRequestReferenceAutolinker(input.changeRequest);
    if (find !== null) autolink(node, find);
    groupChipPunctuation(node);
    // Ahead of file chips, which would read a citation's path as a file.
    for (const anchor of node.querySelectorAll<HTMLAnchorElement>("a[href^='t3-citation:']")) {
      const citation = parseAssistantCitationHref(anchor.getAttribute("href") ?? "");
      if (citation !== null) replaceWithCitationCard(anchor, citation, resolve);
    }
    if (forgeContent) unwrapLocalFileLinks(node);
    else
      fileChips(node, input.cwd, handlers.chips, resolve, {
        windowsDrivePaths: input.windowsDrivePaths,
        homeDirectory: input.homeDirectory,
        baseDir: input.baseDir,
      });
    decorateLinks(node, input, resolve);
    const pendingTasks = taskLists(
      node,
      input.editableTasks === true ? { markdown: input.markdown, resolve } : null,
    );
    for (const table of node.querySelectorAll("table")) {
      tableFrame(table, resolve, handlers.onTableCopy);
    }
    if (handlers.images !== null) {
      const pending = applyImages(node, handlers.images, resolve);
      if (pending.length > 0) handlers.onImages?.(pending);
    }
    const blocks: Array<{ readonly pre: HTMLPreElement; readonly code: Element }> = [];
    for (const pre of node.querySelectorAll("pre")) {
      const code = pre.querySelector("code");
      // In this same task when it can be, so the new markdown never paints unhighlighted.
      if (code && !highlightCodeElementNow(pre, code, input.theme, frame)) {
        blocks.push({ pre, code });
      }
    }
    return { blocks, pendingTasks };
  }
}

/**
 * Renders the markdown into `node` now, as it's called; the returned Effect highlights the code
 * blocks whose colours weren't cached. `reuse` false draws a streamed reply's blocks afresh.
 */
function renderMarkdown(
  node: HTMLElement,
  input: MarkdownInput,
  isStale: () => boolean,
  handlers: RenderHandlers,
  reuse = true,
): Effect.Effect<void> {
  const resolve = messagesFor(input.locale);
  const blocks = drawMarkdown(
    node,
    input,
    handlers,
    { resolve, onRun: handlers.onRun, isStale },
    reuse,
  );
  const enableTasks =
    blocks.pendingTasks.length === 0
      ? Effect.void
      : Effect.promise(() => import("@t3tools/shared/markdownTaskEdits")).pipe(
          Effect.tap(({ taskListMarkerOffset }) =>
            Effect.sync(() => {
              if (isStale()) return;
              for (const { input: checkbox, offset } of blocks.pendingTasks) {
                const marker = taskListMarkerOffset(input.markdown, offset);
                if (marker === null) continue;
                checkbox.disabled = false;
                checkbox.name = "markdown-task";
                checkbox.setAttribute("aria-label", resolve(msg("Toggle task")));
                checkbox.dataset.taskMarker = String(marker);
              }
            }),
          ),
          Effect.asVoid,
        );
  return enableTasks.pipe(
    Effect.andThen(
      Effect.forEach(
        blocks.blocks,
        ({ pre, code }) =>
          highlightCodeElement(pre, code, input.theme, isStale, resolve, handlers.onRun),
        { concurrency: "unbounded", discard: true },
      ),
    ),
  );
}

const sameLabels = (
  a: Readonly<Record<string, string>> | undefined,
  b: Readonly<Record<string, string>> | undefined,
) => {
  if (a === b) return true;
  const aKeys = Object.keys(a ?? {});
  return (
    aKeys.length === Object.keys(b ?? {}).length && aKeys.every((key) => a?.[key] === b?.[key])
  );
};

const sameInput = (a: MarkdownInput, b: MarkdownInput) =>
  a.markdown === b.markdown &&
  a.theme === b.theme &&
  a.locale === b.locale &&
  a.changeRequest?.provider === b.changeRequest?.provider &&
  a.changeRequest?.url === b.changeRequest?.url &&
  a.mediaPage?.provider === b.mediaPage?.provider &&
  a.mediaPage?.url === b.mediaPage?.url &&
  a.cwd === b.cwd &&
  a.baseDir === b.baseDir &&
  a.editableTasks === b.editableTasks &&
  sameLabels(a.environmentLabels, b.environmentLabels) &&
  a.serverOrigin === b.serverOrigin &&
  a.windowsDrivePaths === b.windowsDrivePaths &&
  a.homeDirectory === b.homeDirectory &&
  a.mediaSizes === b.mediaSizes &&
  a.attachedImages === b.attachedImages &&
  a.userMessage === b.userMessage &&
  a.lineBreaks === b.lineBreaks &&
  a.insights === b.insights &&
  a.inert === b.inert &&
  a.html === b.html &&
  sameChips(a.contextChips, b.contextChips) &&
  (a.mentions === b.mentions || JSON.stringify(a.mentions) === JSON.stringify(b.mentions));

const sameChips = (
  a: ReadonlyArray<MarkdownContextChip> | undefined,
  b: ReadonlyArray<MarkdownContextChip> | undefined,
) => a === b || JSON.stringify(a ?? []) === JSON.stringify(b ?? []);

const mentionCatalogFor = (
  catalog: MarkdownMentions | undefined,
  kinds: "models" | "none" | undefined,
): MarkdownMentions | undefined =>
  catalog === undefined || kinds === "none"
    ? undefined
    : kinds === "models"
      ? { models: catalog.models, skills: [] }
      : catalog;

/** `changes`, plus `null` when the syntax colors change under drawn code blocks. */
const withCodeRedraws = <A>(node: HTMLElement, changes: Stream.Stream<A>) =>
  Stream.merge(
    changes,
    themeSyntaxChanges.pipe(
      Stream.filter(() => "querySelector" in node && node.querySelector("pre") !== null),
      Stream.as(null),
    ),
  );

/** A press on a previewable image opens the message's gallery at it. */
function listenForImagePreview(
  node: HTMLElement,
  open: (gallery: ReturnType<typeof imageGallery>) => void,
) {
  const press = (event: Event) => {
    const target = event.target;
    if (!(target instanceof HTMLImageElement) || target.dataset.t3Image === undefined) return;
    if (event instanceof KeyboardEvent && event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    event.stopPropagation();
    open(imageGallery(node, target));
  };
  node.addEventListener("click", press);
  node.addEventListener("keydown", press);
}

/** Native word selection stops at spaces, dots and hyphens, so a double-click takes a whole snippet. */
function listenForInlineCodeSelect(node: HTMLElement) {
  node.addEventListener("dblclick", (event) => {
    const code = event.target instanceof Element ? event.target.closest("code") : null;
    if (code === null || code.closest("pre") !== null || !node.contains(code)) return;
    node.ownerDocument.getSelection()?.selectAllChildren(code);
  });
}

/** apps/web ChatMarkdown's copy: a selection copies as the Markdown it renders, beside its HTML. */
function listenForMarkdownCopy(node: HTMLElement) {
  node.addEventListener("copy", (event) => {
    // A popped-out chat's selection belongs to its own window's document.
    const selection = node.ownerDocument.getSelection();
    if (!selection || selection.isCollapsed || !event.clipboardData) return;
    const payload = chatMarkdownClipboardPayload(selection);
    if (!payload) return;
    event.preventDefault();
    event.clipboardData.setData("text/plain", payload.text);
    event.clipboardData.setData("text/html", payload.html);
  });
}

/**
 * Markdown drawn into its element. A table's copy button copies its Markdown; `ChatMarkdown`
 * offers apps/web's Markdown/CSV/HTML menu, file chip actions and host images instead.
 */
export const MountWordsMarkdown = Mount.make(
  "WordsMarkdown",
  { args: MarkdownArgs },
  (node: HTMLDivElement, initial, changes) => {
    let generation = 0;
    let drawn: MarkdownInput | null = null;
    // Draws into the node as it's called, and returns the code highlighting still to do.
    const draw = (input: MarkdownInput): (() => Effect.Effect<void>) => {
      if (typeof window === "undefined" || !("innerHTML" in node)) return () => Effect.void;
      drawn = input;
      const current = ++generation;
      const highlight = renderMarkdown(
        node,
        input,
        () => generation !== current || !node.isConnected,
        {
          onTableCopy: null,
          onRun: null,
          chips: "inert",
          images: null,
          onImages: null,
          openFiles: false,
          useTemplates: false,
        },
      );
      return () => highlight;
    };
    // Drawn as the mount starts, before the browser paints, so the raw text never shows.
    const highlighted = draw(initial);
    return Effect.gen(function* () {
      const lightbox = yield* ImageLightbox;
      const runFork = Effect.runForkWith(yield* Effect.context<never>());
      if (typeof window !== "undefined" && "addEventListener" in node) {
        listenForImagePreview(node, ({ items, index }) => runFork(lightbox.show({ items, index })));
        listenForMarkdownCopy(node);
        listenForInlineCodeSelect(node);
        listenForFragmentLinks(node);
      }
      yield* Effect.addFinalizer(() => Effect.sync(() => cancelDetachedImages(node)));
      yield* Effect.forkScoped(highlighted());
      return yield* Stream.runForEach(withCodeRedraws(node, changes), (next) => {
        // The stream starts with the args already drawn; a theme change (null) redraws them.
        const input = next ?? drawn;
        if (input === null || (next !== null && drawn !== null && sameInput(drawn, next))) {
          return Effect.void;
        }
        if (next !== null && drawn !== null && redrawnForOrigin(node, drawn, next)) {
          drawn = next;
          return Effect.void;
        }
        return draw(input)();
      }).pipe(Effect.as(Component.noop));
    });
  },
);

/**
 * `MountWordsMarkdown` in its own element, whose model mentions chip by the catalog above it, as
 * apps/web's PullRequestMarkdown with an `environmentId` draws them.
 */
export const WordsMarkdown = Html.component({
  name: "WordsMarkdown",
  props: Schema.Struct({
    markdown: Schema.String,
    theme: Schema.Literals(["dark", "light"]),
    className: Schema.String,
    changeRequest: Schema.optional(ChangeRequest),
    /** See `MarkdownArgs.mediaPage`. */
    mediaPage: Schema.optional(ChangeRequest),
    /** The element's `data-image-gallery`: its images open as one lightbox gallery. */
    gallery: Schema.optional(Schema.Boolean),
    /** Single newlines break: see `MarkdownArgs.lineBreaks`. */
    lineBreaks: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Null,
  message: Schema.Never,
  reads: {
    i18n: I18n,
    mentions: { provider: MarkdownMentionCatalog, optional: true },
    serverOrigin: { provider: MarkdownServerOrigin, optional: true },
    hostPaths: { provider: MarkdownHostPaths, optional: true },
  },
  restore: false,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const props = h.props;
    const mentions = mentionsInMarkdown(
      props.markdown,
      mentionCatalogFor(h.reads.mentions, "models"),
    );
    return h.div
      .class(props.className)
      .attr("data-image-gallery", props.gallery === true ? "" : undefined)
      .onMount(
        MountWordsMarkdown({
          markdown: props.markdown,
          theme: props.theme,
          locale: h.reads.i18n.locale,
          ...(props.changeRequest ? { changeRequest: props.changeRequest } : {}),
          ...(props.mediaPage ? { mediaPage: props.mediaPage } : {}),
          ...(props.lineBreaks === true ? { lineBreaks: true } : {}),
          ...(mentions ? { mentions } : {}),
          ...(h.reads.serverOrigin ? { serverOrigin: h.reads.serverOrigin } : {}),
          ...(h.reads.hostPaths?.windowsDrivePaths === false ? { windowsDrivePaths: false } : {}),
          ...(h.reads.hostPaths?.homeDirectory
            ? { homeDirectory: h.reads.hostPaths.homeDirectory }
            : {}),
        }),
      )
      .children(props.markdown);
  },
});

const ImageRequestSchema = Schema.Struct({ path: Schema.String, hostOnly: Schema.Boolean });
const ImageUrls = Schema.Record(Schema.String, MintedMedia);
const ChipGesture = Schema.Literals(["open", "open-in-editor", "menu"]);

type DrawEvent =
  | { readonly _tag: "table"; readonly copy: TableCopy }
  | {
      readonly _tag: "chip";
      readonly target: FileChipTarget;
      readonly gesture: FileChipGesture;
      readonly x: number;
      readonly y: number;
    }
  | { readonly _tag: "run"; readonly command: string }
  | { readonly _tag: "template"; readonly template: ArtifactTemplate }
  | { readonly _tag: "drag"; readonly path: string }
  | {
      readonly _tag: "images";
      readonly requests: ReadonlyArray<ImageRequest>;
      /** Minted before, asked again because the agent may have changed the workspace. */
      readonly remint?: boolean;
    }
  | { readonly _tag: "openFile"; readonly path: string }
  | {
      readonly _tag: "gallery";
      readonly gallery: LightboxGallery;
      readonly hosts: ReadonlyArray<HostImage | null>;
    }
  | { readonly _tag: "changeRequest"; readonly url: string }
  | { readonly _tag: "loopbackLink"; readonly url: string }
  | { readonly _tag: "task"; readonly markerOffset: number; readonly checked: boolean }
  | { readonly _tag: "context"; readonly contextId: string; readonly anchorId: string }
  | {
      readonly _tag: "linkHover";
      readonly url: string;
      readonly anchorId: string;
      readonly pullRequest: boolean;
      /** A `#123` reference autolink, which may borrow a project on its host. */
      readonly reference: boolean;
      /** Shaped like an issue link, whose card shows the issue (apps/web's IssueLinkPreview). */
      readonly issue: boolean;
      /** A pull request chip's context, whose details stand in when no preview shows. */
      readonly contextId: string | null;
      readonly thread: HoveredThread | null;
    }
  | { readonly _tag: "linkLeave" };

// apps/web's PullRequestLinkPreview trigger delays; other links show their URL as its shared
// tooltip does.
const LINK_CARD_OPEN_DELAY_MS = 350;
const LINK_TOOLTIP_OPEN_DELAY_MS = 600;
const LINK_CARD_CLOSE_DELAY = "120 millis";
let linkCardAnchorSeq = 0;

const HoveredThread = Schema.Struct({
  /** Empty for the message's own machine. */
  environmentId: Schema.String,
  threadId: Schema.String,
  title: Schema.String,
});
type HoveredThread = typeof HoveredThread.Type;

/** An external link, and whether its card shows a pull request; reference autolinks name it by `#123`. */
const externalLinkOf = (target: EventTarget | null) => {
  if (!(target instanceof Element)) return null;
  const threadChip = target.closest<HTMLElement>("[data-thread-chip]");
  if (threadChip !== null) {
    const label = threadChip.querySelector("[data-slot='context-chip-label'], span:last-child");
    return {
      link: threadChip,
      url: "",
      pullRequest: false,
      reference: false,
      issue: false,
      contextId: null,
      thread: {
        environmentId: threadChip.dataset.threadChipEnvironment ?? "",
        threadId: threadChip.dataset.threadChip ?? "",
        title: (label?.textContent ?? threadChip.textContent ?? "").trim(),
      },
    };
  }
  const chip = target.closest<HTMLElement>("[data-pull-request-chip]");
  if (chip !== null) {
    return {
      link: chip,
      url: "",
      pullRequest: true,
      reference: false,
      issue: false,
      contextId: chip.dataset.pullRequestChip ?? "",
      thread: null,
    };
  }
  const link = target.closest<HTMLAnchorElement>("a[target='_blank'][href]");
  if (link === null) return null;
  const reference = link.dataset.pullRequestAutolink === "reference";
  const url = reference
    ? sourceControlClients.changeRequestUrlFromReferenceAutolink(link.href)
    : link.href;
  return url !== null && sourceControlClients.parseChangeRequestUrl(url) !== null
    ? { link, url, pullRequest: true, reference, issue: false, contextId: null, thread: null }
    : {
        link,
        url: link.href,
        pullRequest: false,
        reference: false,
        issue: mayBeIssueLink(link.href),
        contextId: null,
        thread: null,
      };
};

/** `MountWordsMarkdown` that reports presses to `ChatMarkdown`, and shows which table copied. */
export const DrawChatMarkdown = Mount.makeStream(
  "DrawChatMarkdown",
  {
    args: {
      ...MarkdownArgs,
      copiedTable: Schema.NullOr(Schema.String),
      actions: Schema.Boolean,
      /** Null when nothing can mint asset URLs: host images show as unavailable. */
      images: Schema.NullOr(ImageUrls),
      editableTasks: Schema.Boolean,
      /** apps/web's workspace mutation id: a move mints the shown images again. */
      workspaceRevision: Schema.NullOr(Schema.String),
    },
  },
  (node: HTMLDivElement, initial, changes) => {
    let generation = 0;
    let drawn: MarkdownInput | null = null;
    let drawnActions: boolean | null = null;
    let drawnResolves = false;
    let actions = initial.actions;
    const requested = new Map<string, ImageRequest>();
    let mintedRevision = initial.workspaceRevision;
    // Events from the first draw wait for the stream, which starts after it.
    const early: Array<DrawEvent> = [];
    let send: ((event: DrawEvent) => void) | null = null;
    const offer = (event: DrawEvent) => {
      if (send === null) early.push(event);
      else send(event);
    };
    const onImages = (requests: ReadonlyArray<ImageRequest>) => {
      const fresh = requests.filter((request) => !requested.has(request.path));
      for (const request of fresh) requested.set(request.path, request);
      if (fresh.length > 0) offer({ _tag: "images", requests: fresh });
    };
    let latest = initial;
    // Draws into the node as it's called, and returns the rest: highlighting and copy state.
    const draw = (next: typeof initial | null): (() => Effect.Effect<void>) => {
      if (typeof window === "undefined") return () => Effect.void;
      const input = next ?? latest;
      latest = input;
      // apps/web's revisioned asset URLs; a video keeps its URL, so playback isn't cut off.
      if (input.workspaceRevision !== mintedRevision) {
        mintedRevision = input.workspaceRevision;
        const remint = [...requested.values()].filter(
          (request) => mediaKindFromPath(request.path) !== "video",
        );
        if (input.images !== null && remint.length > 0) {
          offer({ _tag: "images", requests: remint, remint: true });
        }
      }
      if (next === null) drawn = null;
      actions = input.actions;
      const resolve = messagesFor(input.locale);
      const showCopied = Effect.sync(() => {
        for (const button of node.querySelectorAll("[data-table-copy]")) {
          showTableCopied(button, resolve, button.id === input.copiedTable);
        }
        if (input.images !== null) onImages(applyImages(node, input.images, resolve));
      });
      if (
        drawn !== null &&
        drawnActions === input.actions &&
        drawnResolves === (input.images !== null) &&
        (sameInput(drawn, input) || redrawnForOrigin(node, drawn, input))
      ) {
        drawn = input;
        return () => showCopied;
      }
      drawn = input;
      drawnActions = input.actions;
      drawnResolves = input.images !== null;
      const current = ++generation;
      const highlight = renderMarkdown(
        node,
        input,
        () => generation !== current || !node.isConnected,
        {
          onTableCopy: (copy) => offer({ _tag: "table", copy }),
          onRun: input.actions ? (command) => offer({ _tag: "run", command }) : null,
          chips: input.actions ? "link" : "menu",
          images: input.images,
          onImages,
          openFiles: input.actions,
          useTemplates: input.actions,
        },
        // A theme change recolours every code block, finished ones too.
        next !== null,
      );
      return () => highlight.pipe(Effect.andThen(showCopied));
    };
    // Drawn as the mount starts, in the commit that inserts the row and before the browser paints,
    // so a row never shows its raw text at one height and then its markdown at another.
    const highlighted = draw(initial);
    return Stream.callback<DrawEvent>((queue) => {
      send = (event) => Queue.offerUnsafe(queue, event);
      for (const event of early.splice(0)) send(event);
      if (typeof window !== "undefined" && "addEventListener" in node) {
        listenForImagePreview(node, ({ items, index, hosts }) =>
          offer({ _tag: "gallery", gallery: { items, index }, hosts }),
        );
        listenForMarkdownCopy(node);
        listenForInlineCodeSelect(node);
        listenForFragmentLinks(node);
        // apps/web's onRetry re-signs a host video's URL; a web video's player just reloads it.
        node.addEventListener("requestedretry", (event) => {
          const request = videoRetryRequest(event.target);
          if (request !== null) offer({ _tag: "images", requests: [request] });
        });
        // apps/web InlineAudioPreview mints a host file's URL once its chip is in view.
        node.addEventListener("requestedaudiosource", (event) => {
          const request = audioSourceRequest(event.target);
          if (request !== null) onImages([request]);
        });
        node.addEventListener("requestedaudioopen", (event) => {
          const path = audioPath(event.target);
          if (path !== null) offer({ _tag: "openFile", path });
        });
        // apps/web SkillChipPopover's View instructions opens the skill's file beside the thread.
        node.addEventListener("requestedskillinstructions", (event) => {
          const path = event.target instanceof Element ? event.target.getAttribute("path") : null;
          if (path) offer({ _tag: "openFile", path });
        });
        // A keyboard-opened menu has no pointer, so it opens below the chip, as apps/web's.
        const pointOf = (event: MouseEvent) => {
          if (event.clientX !== 0 || event.clientY !== 0) {
            return { x: event.clientX, y: event.clientY };
          }
          const bounds =
            event.target instanceof Element
              ? event.target.closest("[data-file-chip]")?.getBoundingClientRect()
              : undefined;
          return { x: bounds?.left ?? 0, y: bounds?.bottom ?? 0 };
        };
        const chipFor = (event: Event) => {
          const element =
            event.target instanceof Element ? event.target.closest("[data-file-chip]") : null;
          return element === null ? undefined : chipTargets.get(element);
        };
        node.addEventListener("click", (event) => {
          const template = actions ? artifactTemplateOf(event.target) : null;
          if (template !== null) {
            offer({ _tag: "template", template });
            return;
          }
          // apps/web ChatMarkdown: a plain click on a pull request or issue link opens it beside
          // the thread; modified clicks keep the browser's meaning.
          const link =
            event.target instanceof Element
              ? event.target.closest<HTMLAnchorElement>("a[target='_blank'][href]")
              : null;
          // A localhost link names the environment's loopback, which may be another machine's.
          if (link !== null && event.button === 0 && loopbackWebPort(link.href) !== null) {
            event.preventDefault();
            event.stopPropagation();
            offer({ _tag: "loopbackLink", url: link.href });
            return;
          }
          if (
            link !== null &&
            actions &&
            event.button === 0 &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.shiftKey &&
            !event.altKey &&
            mayOpenInPanel(link.href)
          ) {
            event.preventDefault();
            event.stopPropagation();
            offer({ _tag: "changeRequest", url: link.href });
            return;
          }
          const context =
            event.target instanceof Element
              ? event.target.closest<HTMLElement>("[data-context-chip]")
              : null;
          if (context !== null) {
            event.preventDefault();
            event.stopPropagation();
            offer({
              _tag: "context",
              contextId: context.dataset.contextChip ?? "",
              anchorId: context.id,
            });
            return;
          }
          const target = chipFor(event);
          if (target === undefined) return;
          event.preventDefault();
          event.stopPropagation();
          offer({
            _tag: "chip",
            target,
            gesture: fileChipGesture(event, actions),
            ...pointOf(event),
          });
        });
        // apps/web's PullRequestLinkPreview: resting on a pull request link opens its card, and
        // on another link shows its URL.
        let hoveredLink: HTMLElement | null = null;
        let openTimer: ReturnType<typeof setTimeout> | undefined;
        const enterLink = (event: Event) => {
          const found = externalLinkOf(event.target);
          if (found === null || found.link === hoveredLink) return;
          if (hoveredLink !== null) offer({ _tag: "linkLeave" });
          hoveredLink = found.link;
          if (found.link.id === "") found.link.id = `t3-markdown-link-${++linkCardAnchorSeq}`;
          const anchorId = found.link.id;
          const { url, pullRequest, reference, issue, contextId, thread } = found;
          clearTimeout(openTimer);
          openTimer = setTimeout(
            () =>
              offer({
                _tag: "linkHover",
                url,
                anchorId,
                pullRequest,
                reference,
                issue,
                contextId,
                thread,
              }),
            pullRequest || issue ? LINK_CARD_OPEN_DELAY_MS : LINK_TOOLTIP_OPEN_DELAY_MS,
          );
        };
        const leaveLink = (event: Event) => {
          if (hoveredLink === null) return;
          const next = "relatedTarget" in event ? event.relatedTarget : null;
          if (next instanceof Node && hoveredLink.contains(next)) return;
          hoveredLink = null;
          clearTimeout(openTimer);
          offer({ _tag: "linkLeave" });
        };
        node.addEventListener("pointerover", enterLink);
        node.addEventListener("pointerout", leaveLink);
        node.addEventListener("focusin", enterLink);
        node.addEventListener("focusout", leaveLink);
        node.addEventListener("change", (event) => {
          const input = event.target;
          if (!(input instanceof HTMLInputElement) || input.dataset.taskMarker === undefined)
            return;
          const markerOffset = Number(input.dataset.taskMarker);
          if (!Number.isSafeInteger(markerOffset)) return;
          offer({ _tag: "task", markerOffset, checked: input.checked });
        });
        node.addEventListener("auxclick", (event) => {
          // Middle-clicking an <a> skips click and would open href as a broken app route.
          if (event.button === 1 && chipFor(event) !== undefined) event.preventDefault();
          const link =
            event.target instanceof Element
              ? event.target.closest<HTMLAnchorElement>("a[target='_blank'][href]")
              : null;
          if (link !== null && event.button === 1 && loopbackWebPort(link.href) !== null) {
            event.preventDefault();
            offer({ _tag: "loopbackLink", url: link.href });
          }
        });
        // Electron drags the file itself instead of the link, as apps/web's MarkdownFileLink.
        node.addEventListener("dragstart", (event) => {
          const target = chipFor(event);
          if (target === undefined || !actions || !nativeFileDragSupported) return;
          event.preventDefault();
          event.stopPropagation();
          watchFileDragRelease(node.ownerDocument.defaultView ?? window);
          offer({ _tag: "drag", path: target.targetPath });
        });
        node.addEventListener("contextmenu", (event) => {
          const target = chipFor(event);
          if (target === undefined) return;
          event.preventDefault();
          event.stopPropagation();
          offer({ _tag: "chip", target, gesture: "menu", ...pointOf(event) });
        });
      }
      return Effect.addFinalizer(() => Effect.sync(() => cancelDetachedImages(node))).pipe(
        Effect.andThen(highlighted()),
        Effect.forkScoped,
        Effect.andThen(
          Stream.runForEach(withCodeRedraws(node, changes), (next) => draw(next)()).pipe(
            Effect.forkScoped,
          ),
        ),
        Effect.asVoid,
      );
    });
  },
);

const TableFormat = Schema.Literals(["markdown", "csv", "html", "chat", "png"]);

/**
 * What `ChatMarkdown` leaves to its owner. `path` is the absolute path without its position, with
 * no trailing separator for a folder.
 */
export const ChatMarkdownEvents = UiSchema.TaggedEnum({
  /**
   * "Preview media" on a relative link, with `previewLookup`: the owner finds the file the link
   * names (as apps/web's resolveHostPath), then previews it.
   */
  RequestedPreviewMedia: {
    path: Schema.String,
    kind: Schema.Literals(["image", "video"]),
    lookupPath: Schema.String,
  },
  RequestedOpenFile: {
    path: Schema.String,
    line: Schema.NullOr(Schema.Number),
    column: Schema.NullOr(Schema.Number),
    isDirectory: Schema.Boolean,
    /** The link as written when relative: the owner may find the file it means elsewhere. */
    lookupPath: Schema.optional(Schema.String),
  },
  RequestedOpenInEditor: {
    path: Schema.String,
    line: Schema.NullOr(Schema.Number),
    column: Schema.NullOr(Schema.Number),
  },
  RequestedRevealFile: { path: Schema.String },
  RequestedRunInTerminal: { command: Schema.String },
  /** apps/web onUseArtifactTemplate: the template's prompt goes into the composer. */
  RequestedUseArtifactTemplate: { template: ArtifactTemplate },
  /** Desktop only: a file chip's drag, which the owner turns into a drag of the file. */
  RequestedFileDrag: { path: Schema.String },
  /** A plain click on a pull request or issue link, which the owner may open beside the thread. */
  RequestedOpenChangeRequest: { url: Schema.String },
  /** With `editableTasks`: a task checkbox toggled; `markerOffset` is its `[ ]` in the markdown. */
  /** An HTML or PDF file opened in the thread's integrated browser; only with `canOpenInBrowser`. */
  RequestedOpenInBrowser: { path: Schema.String },
  /** A file chip's file in the thread's Diff, in the turn that last changed it; only with `opensDiff`. */
  RequestedOpenInDiff: { path: Schema.String, scope: Schema.String },
  /** A pressable context chip; `anchorId` is its element's, for a popover over it. */
  PressedContextChip: { contextId: Schema.String, anchorId: Schema.String },
  ToggledTask: { markerOffset: Schema.Number, checked: Schema.Boolean },
});
export type ChatMarkdownEvents = typeof ChatMarkdownEvents.Type;

const DiffTarget = Schema.Struct({ path: Schema.String, scope: Schema.String });

export const ChatMarkdownMessage = UiSchema.TaggedEnum({
  ToggledTaskCheckbox: { markerOffset: Schema.Number, checked: Schema.Boolean },
  PressedTableCopy: { copy: TableCopy },
  ClosedTableMenu: {},
  PickedTableFormat: { format: TableFormat },
  CompletedCopyTable: { anchorId: Schema.String },
  ElapsedCopyFeedback: { anchorId: Schema.String },
  PressedFileChip: {
    target: FileChipTarget,
    gesture: ChipGesture,
    x: Schema.Number,
    y: Schema.Number,
  },
  ClosedFileMenu: {},
  /** A file chip's menu once the turn that changed its file, if any, is known. */
  ResolvedFileMenu: {
    target: FileChipTarget,
    diff: Schema.NullOr(DiffTarget),
  },
  PickedFileAction: { value: Schema.String },
  FailedDownloadFile: { message: Schema.String },
  SettledCopyFile: { outcome: CopyFileOutcome },
  PressedRunCommand: { command: Schema.String },
  PressedUseArtifactTemplate: { template: ArtifactTemplate },
  PressedChangeRequestLink: { url: Schema.String },
  PressedLoopbackLink: { url: Schema.String },
  FailedOpenLoopbackLink: { port: Schema.Number, detail: Schema.NullOr(Schema.String) },
  StartedFileChipDrag: { path: Schema.String },
  PressedOpenFile: { path: Schema.String },
  RequestedImages: {
    requests: Schema.Array(ImageRequestSchema),
    remint: Schema.optional(Schema.Boolean),
  },
  ResolvedImages: { images: ImageUrls },
  PressedImage: { gallery: LightboxGallery, hosts: Schema.Array(Schema.NullOr(HostImageSchema)) },
  PressedContextChip: { contextId: Schema.String, anchorId: Schema.String },
  HoveredLink: {
    url: Schema.String,
    anchorId: Schema.String,
    pullRequest: Schema.Boolean,
    reference: Schema.Boolean,
    issue: Schema.optional(Schema.Boolean),
    contextId: Schema.NullOr(Schema.String),
    thread: Schema.NullOr(HoveredThread),
  },
  LeftLink: {},
  EnteredLinkCard: {},
  LeftLinkCard: {},
  ElapsedLinkCardClose: {},
  ClosedLinkCard: {},
});

const WaitBeforeLinkCardClose = Command.make("t3/markdown/WaitBeforeLinkCardClose", {}, () =>
  Effect.sleep(LINK_CARD_CLOSE_DELAY).pipe(Effect.as(ChatMarkdownMessage.ElapsedLinkCardClose())),
);

const CopyTable = Command.make(
  "t3/markdown/CopyTable",
  { args: { anchorId: Schema.String, text: Schema.String, html: Schema.NullOr(Schema.String) } },
  ({ anchorId, text, html }) =>
    Effect.tryPromise({
      try: () =>
        html !== null && typeof ClipboardItem !== "undefined"
          ? navigator.clipboard.write([
              new ClipboardItem({
                "text/plain": new Blob([text], { type: "text/plain" }),
                // Rich targets (mail, docs, wikis, chat apps) paste a real table.
                "text/html": new Blob([html], { type: "text/html" }),
              }),
            ])
          : navigator.clipboard.writeText(text),
      catch: () => "clipboard unavailable",
    }).pipe(
      Effect.match({
        onSuccess: () => ChatMarkdownMessage.CompletedCopyTable({ anchorId }),
        onFailure: () => Component.noop,
      }),
    ),
);

/** apps/web MarkdownTable's "Copy as PNG": the drawn table, painted from its computed layout. */
const CopyTablePng = Command.make(
  "t3/markdown/CopyTablePng",
  { args: { anchorId: Schema.String } },
  ({ anchorId }) =>
    Effect.tryPromise({
      try: () => {
        // The table lives in the markdown mount's DOM, beside its copy button.
        const table = document
          .getElementById(anchorId)
          ?.closest(".t3-chat-table")
          ?.querySelector("table");
        if (table == null) return Promise.reject(new Error("The table left the page."));
        const image = import("./tablePng.ts").then((module) => module.renderTablePng(table));
        // The clipboard can refuse before it reads the image; its rejection then reports the copy.
        void image.catch(() => undefined);
        // Safari rejects a clipboard write that starts after an await, so hand it the promise.
        return navigator.clipboard.write([new ClipboardItem({ "image/png": image })]);
      },
      catch: () => "clipboard unavailable",
    }).pipe(
      Effect.match({
        onSuccess: () => ChatMarkdownMessage.CompletedCopyTable({ anchorId }),
        onFailure: () => Component.noop,
      }),
    ),
);

// Insecure origins (plain http over a LAN or tailnet) have no async clipboard for images.
const canCopyPng = () =>
  typeof ClipboardItem !== "undefined" && typeof navigator.clipboard?.write === "function";

const CopyPath = Command.make(
  "t3/markdown/CopyPath",
  { args: { text: Schema.String } },
  ({ text }) =>
    Effect.tryPromise({
      try: () => writeClipboardText(text),
      catch: () => "clipboard unavailable",
    }).pipe(Effect.ignore, Effect.as(Component.noop)),
);

const WaitBeforeCopyReset = Command.make(
  "t3/markdown/WaitBeforeCopyReset",
  { args: { anchorId: Schema.String } },
  ({ anchorId }) =>
    Effect.sleep("1200 millis").pipe(
      Effect.as(ChatMarkdownMessage.ElapsedCopyFeedback({ anchorId })),
    ),
);

const mediaFileResource = (threadId: ThreadId, path: string, hostOnly: boolean): AssetResource =>
  hostOnly
    ? { _tag: "media-file", threadId, path, hostOnly: true }
    : { _tag: "media-file", threadId, path };

const mediaFileUrl = (
  api: ThreadApi.ThreadApi["Service"],
  threadId: ThreadId,
  path: string,
  hostOnly: boolean,
) =>
  api.assetUrl(mediaFileResource(threadId, path, hostOnly)).pipe(
    Effect.map((url): string | null => url),
    Effect.orElseSucceed(() => null),
  );

/**
 * apps/web's "missing-file-access": the host refused the file because this connection's session
 * lacks the filesystem read scope (a guest or narrowed pairing link). Pairing again can fix it;
 * minting again can't. The refusal arrives as the mint error's cause.
 */
const refusedFileRead = (error: unknown, depth = 0): boolean => {
  if (typeof error !== "object" || error === null || depth > 4) return false;
  if ("_tag" in error && error._tag === "EnvironmentAuthorizationError") {
    return (
      ("requiredPermission" in error && error.requiredPermission === AuthFilesystemReadScope) ||
      ("requiredScope" in error && error.requiredScope === AuthFilesystemReadScope)
    );
  }
  return "cause" in error && refusedFileRead(error.cause, depth + 1);
};

const KEEP_URL_MIN_LIFE_MS = 5 * 60_000;

/**
 * apps/web keepUnchangedFile: a re-mint signs a new URL even for an unchanged file, and a new URL
 * reloads the image, so the shown one stays while the file revision matches and it has time left.
 */
const keepsShownUrl = (shown: MintedMedia, next: MintedMedia, now: number) =>
  shown.url !== null &&
  next.url !== null &&
  next.fileRevision !== undefined &&
  next.fileRevision === shown.fileRevision &&
  shown.expiresAt !== undefined &&
  shown.expiresAt - now > KEEP_URL_MIN_LIFE_MS;

/** apps/web ChatMarkdownAssetImage: each host image through a short-lived asset URL. */
export class ResolveMarkdownImages extends Command.Service<ResolveMarkdownImages>()(
  "t3/markdown/ResolveImages",
  {
    args: {
      threadId: ThreadId,
      requests: Schema.Array(ImageRequestSchema),
      /** On a re-mint, the media shown now: an unchanged file keeps its URL. */
      shown: Schema.optional(ImageUrls),
    },
    success: ChatMarkdownMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ threadId, requests, shown }) =>
        Effect.forEach(
          requests,
          ({ path, hostOnly }) =>
            api.mintedAsset(mediaFileResource(threadId, path, hostOnly)).pipe(
              Effect.match({
                onSuccess: ({ url, imageDimensions, fileRevision, expiresAt }): MintedMedia => ({
                  url,
                  ...(imageDimensions === undefined
                    ? {}
                    : { width: imageDimensions.width, height: imageDimensions.height }),
                  ...(fileRevision === undefined ? {} : { fileRevision }),
                  ...(expiresAt === undefined ? {} : { expiresAt }),
                }),
                onFailure: (error): MintedMedia =>
                  refusedFileRead(error)
                    ? { url: null, reason: "missing-file-access" }
                    : { url: null },
              }),
              Effect.flatMap((media) =>
                Effect.map(Clock.currentTimeMillis, (now) => {
                  const previous = shown?.[path];
                  return [
                    path,
                    previous !== undefined && keepsShownUrl(previous, media, now)
                      ? previous
                      : media,
                  ] as const;
                }),
              ),
            ),
          { concurrency: 4 },
        ).pipe(
          Effect.map((entries) =>
            ChatMarkdownMessage.ResolvedImages({ images: Object.fromEntries(entries) }),
          ),
        );
    }),
  );
}

/** A timeline's markdown (one that acts for its thread): its media offer Add to chat. */
const timelineAttachTo = (props: {
  readonly actions?: boolean | undefined;
  readonly threadId?: ThreadId | undefined;
}) => (props.actions === true && props.threadId !== undefined ? { attachTo: props.threadId } : {});

/** apps/web MarkdownFileLink's "Preview media": the file in the lightbox. */
export class PreviewMedia extends Command.Service<PreviewMedia>()("t3/markdown/PreviewMedia", {
  args: {
    threadId: ThreadId,
    path: Schema.String,
    kind: Schema.Literals(["image", "video"]),
    /** The lightbox's `attachTo`, for a timeline's markdown. */
    attachTo: Schema.optional(ThreadId),
    /** The thread's environment, which the lightbox's media actions mint the file from. */
    environmentId: Schema.optional(EnvironmentId),
  },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      const lightbox = yield* ImageLightbox;
      return ({ threadId, path, kind, attachTo, environmentId }) =>
        mediaFileUrl(api, threadId, path, false).pipe(
          Effect.flatMap((src) =>
            lightbox.show({
              items: [
                {
                  src,
                  name: path.split(/[\\/]/).at(-1) ?? path,
                  kind,
                  remote: false,
                  ...(environmentId === undefined
                    ? {}
                    : {
                        asset: {
                          environmentId,
                          resource: mediaFileResource(threadId, path, false),
                        },
                      }),
                },
              ],
              index: 0,
              ...(attachTo === undefined ? {} : { attachTo }),
            }),
          ),
          Effect.as(Component.noop),
        );
    }),
  );
}

/** apps/web useFileDownload: the file from the host, saved under its own name. */
/**
 * apps/web resolveOpenInDiff, read when a file chip's menu opens: the latest turn that changed the
 * file, from the thread's checkpoints. None where the thread's state isn't loaded.
 */
class ResolveOpenInDiff extends Command.Service<ResolveOpenInDiff>()(
  "t3/markdown/ResolveOpenInDiff",
  {
    args: {
      environmentId: EnvironmentId,
      threadId: ThreadId,
      linkPath: Schema.String,
      target: FileChipTarget,
    },
    success: ChatMarkdownMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const threads = yield* Effect.serviceOption(EnvironmentThreads.EnvironmentThreads);
      return ({ environmentId, threadId, linkPath, target }) => {
        const menu = (diff: { readonly path: string; readonly scope: string } | null) =>
          ChatMarkdownMessage.ResolvedFileMenu({ target, diff });
        return Option.match(threads, {
          onNone: () => Effect.succeed(menu(null)),
          onSome: (service) =>
            service.changes({ environmentId, threadId }).pipe(
              Stream.runHead,
              Effect.map((state) =>
                menu(
                  Option.match(
                    Option.flatMap(state, (current) => current.data),
                    {
                      onNone: () => null,
                      onSome: ({ checkpoints, checkpointScopes }) =>
                        resolveOpenInDiff(
                          deriveThreadCheckpointSummaries({
                            checkpoints,
                            checkpointScopes,
                            messages: [],
                          }),
                          linkPath,
                        ),
                    },
                  ),
                ),
              ),
            ),
        });
      };
    }),
  );
}

class DownloadFile extends Command.Service<DownloadFile>()("t3/markdown/DownloadFile", {
  args: { cwd: Schema.String, path: Schema.String },
  success: Schema.Union([ChatMarkdownMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ cwd, path }) =>
        api.assetUrl({ _tag: "draft-workspace-file", cwd, path, disposition: "attachment" }).pipe(
          Effect.match({
            onSuccess: (url) => {
              const anchor = document.createElement("a");
              anchor.href = url;
              anchor.download = path.split(/[\\/]/).at(-1) || path;
              anchor.click();
              return Component.noop;
            },
            onFailure: (error) =>
              ChatMarkdownMessage.FailedDownloadFile({
                message: ThreadApi.threadApiErrorText(error),
              }),
          }),
        );
    }),
  );
}

const openFileEvent = (target: FileChipTarget) =>
  ChatMarkdownEvents.RequestedOpenFile({
    path: withoutTrailingSeparator(target.path),
    line: target.line,
    column: target.column,
    isDirectory: target.isDirectory,
    ...(target.lookupPath === undefined || target.isDirectory
      ? {}
      : { lookupPath: target.lookupPath }),
  });

const openInEditorEvent = (target: FileChipTarget) =>
  ChatMarkdownEvents.RequestedOpenInEditor({
    path: withoutTrailingSeparator(target.path),
    line: target.line,
    column: target.column,
  });

const defaultRevealKind = (): FileManagerRevealKind => {
  const platform = typeof navigator === "undefined" ? "" : navigator.platform.toLowerCase();
  return platform.includes("mac") ? "finder" : platform.includes("win") ? "file-explorer" : "files";
};

const fileMenuContext = (
  props: {
    readonly actions?: boolean | undefined;
    readonly threadId?: ThreadId | undefined;
    readonly revealKind?: FileManagerRevealKind | undefined;
    readonly cwd?: string | undefined;
    readonly canOpenInBrowser?: boolean | undefined;
  },
  resolve: M,
  canCopyFiles: boolean,
): FileMenuContext => ({
  actions: props.actions === true,
  canPreview: props.threadId !== undefined,
  revealKind: props.revealKind ?? defaultRevealKind(),
  canOpenInBrowser: props.canOpenInBrowser === true,
  cwd: props.cwd,
  macHost: typeof navigator !== "undefined" && isMacPlatform(navigator.platform),
  canCopyFiles,
  resolve,
});

/**
 * apps/web ChatMarkdown's prose: markdown drawn into one element, whose tables' copy buttons
 * open the Markdown/CSV/HTML menu and whose file chips open apps/web's file menu. Opening files,
 * revealing them and running commands are `ChatMarkdownEvents` for the owner, shown only with
 * `actions`; copying paths and previewing media work everywhere.
 */
export const ChatMarkdown = Html.component({
  name: "ChatMarkdown",
  props: Schema.Struct({
    markdown: Schema.String,
    theme: Schema.Literals(["dark", "light"]),
    /** The element's classes; `t3-words-markdown t3-chat-markdown` and any extras. */
    className: Schema.String,
    /** Thread find searches this element's text. */
    findText: Schema.Boolean,
    changeRequest: Schema.optional(ChangeRequest),
    cwd: Schema.optional(Schema.String),
    /** A Markdown file's folder: its relative links and images resolve from it instead of `cwd`. */
    baseDir: Schema.optional(Schema.String),
    /** The owner handles `ChatMarkdownEvents`: chips open on click, shell blocks offer Run. */
    actions: Schema.optional(Schema.Boolean),
    /** The message's thread: host images and media previews load through its asset URLs. */
    threadId: Schema.optional(ThreadId),
    /** The thread's environment, which media actions mint its host files' URLs from afresh. */
    environmentId: Schema.optional(EnvironmentId),
    /** The host's file manager, which names the Reveal item; the browser's platform otherwise. */
    revealKind: Schema.optional(FileManagerRevealKind),
    environmentLabels: Schema.optional(EnvironmentLabels),
    /** apps/web's onTaskListChange: task checkboxes toggle as `ToggledTask` events. */
    editableTasks: Schema.optional(Schema.Boolean),
    /** The owner can show files in the thread's integrated browser, for `RequestedOpenInBrowser`. */
    canOpenInBrowser: Schema.optional(Schema.Boolean),
    /** The owner finds relative media links before previewing them, for `RequestedPreviewMedia`. */
    previewLookup: Schema.optional(Schema.Boolean),
    /** Sizes the server read for the message's local images. */
    mediaSizes: Schema.optional(OrchestrationV2MessageMediaSizes),
    /** Pictures saved with the Markdown, by name, which `attachment:name` images show. */
    attachedImages: Schema.optional(AttachedImages),
    /** The owner shows this thread's Diff beside it, from its folder (`cwd`), for `RequestedOpenInDiff`. */
    opensDiff: Schema.optional(Schema.Boolean),
    /** A sent message, which renders as apps/web's: see `MarkdownArgs.userMessage`. */
    userMessage: Schema.optional(Schema.Boolean),
    /** Single newlines break: see `MarkdownArgs.lineBreaks`. */
    lineBreaks: Schema.optional(Schema.Boolean),
    contextChips: Schema.optional(Schema.Array(MarkdownContextChip)),
    /** See `MarkdownArgs.insights`. */
    insights: Schema.optional(Schema.Boolean),
    /**
     * Which mentions of the catalog above draw as chips: apps/web's ChatMarkdown without `skills`
     * draws model mentions alone, and without a thread none.
     */
    mentionKinds: Schema.optional(Schema.Literals(["models", "none"])),
    /** A piece of a Markdown file: see `MarkdownArgs.html`. */
    html: Schema.optional(Schema.String),
    /** See `MarkdownArgs.streaming`. */
    streaming: Schema.optional(Schema.Boolean),
    /** See `MarkdownArgs.inert`. */
    inert: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Struct({
    menu: Schema.NullOr(TableCopy),
    copied: Schema.NullOr(Schema.String),
    fileMenu: Schema.NullOr(FileChipTarget),
    /** The open file menu's "Open diff" target. */
    fileMenuDiff: Schema.NullOr(DiffTarget),
    images: ImageUrls,
    /**
     * The link whose hover card or URL tooltip shows, and whether the pointer is on it or the card.
     * Only a pull request link (`pullRequest`) has a card.
     */
    linkCard: Schema.NullOr(
      Schema.Struct({
        url: Schema.String,
        anchorId: Schema.String,
        pullRequest: Schema.Boolean,
        /** A `#123` reference autolink, whose card may borrow a project on its host. */
        reference: Schema.optional(Schema.Boolean),
        /** An issue link, whose card shows the issue once a project can read it. */
        issue: Schema.optional(Schema.Boolean),
        /** A pull request chip's details, shown when its preview can't be. */
        details: Schema.NullOr(PullRequestContextMetadata),
        /** A thread chip or link, whose card shows its thread. */
        thread: Schema.optional(
          Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId, title: Schema.String }),
        ),
      }),
    ),
    overLink: Schema.Boolean,
    overLinkCard: Schema.Boolean,
  }),
  message: ChatMarkdownMessage,
  events: ChatMarkdownEvents,
  reads: {
    i18n: I18n,
    workspace: { provider: WorkspaceRevision, optional: true },
    mentions: { provider: MarkdownMentionCatalog, optional: true },
    serverOrigin: { provider: MarkdownServerOrigin, optional: true },
    hostPaths: { provider: MarkdownHostPaths, optional: true },
    canCopyFiles: DesktopCopyFile,
  },
})
  .make({
    init: () => ({
      menu: null,
      copied: null,
      fileMenu: null,
      fileMenuDiff: null,
      images: {},
      linkCard: null,
      overLink: false,
      overLinkCard: false,
    }),
    update: {
      HoveredLink: ($, { url, anchorId, pullRequest, reference, issue, contextId, thread }) => {
        if (thread !== null) {
          const environmentId =
            thread.environmentId === ""
              ? $.props.environmentId
              : EnvironmentId.make(thread.environmentId);
          if (environmentId === undefined || thread.threadId === "") return $;
          return $.evolve({
            linkCard: () => ({
              url: "",
              anchorId,
              pullRequest: false,
              details: null,
              thread: {
                environmentId,
                threadId: ThreadId.make(thread.threadId),
                title: thread.title,
              },
            }),
            overLink: () => true,
          });
        }
        const details =
          contextId === null
            ? null
            : ($.props.contextChips?.find((chip) => chip.contextId === contextId)?.pullRequest ??
              null);
        if (contextId !== null && details === null) return $;
        return $.evolve({
          // Without an environment no host can say what the pull request is: its URL shows.
          linkCard: () => ({
            url: details?.url ?? url,
            anchorId,
            pullRequest: details !== null || (pullRequest && $.props.environmentId !== undefined),
            reference,
            issue: issue === true && $.props.environmentId !== undefined,
            details,
          }),
          overLink: () => true,
        });
      },
      LeftLink: ($) => $.evolve({ overLink: () => false }).run(WaitBeforeLinkCardClose.make({})),
      EnteredLinkCard: ($) => $.evolve({ overLinkCard: () => true }),
      LeftLinkCard: ($) =>
        $.evolve({ overLinkCard: () => false }).run(WaitBeforeLinkCardClose.make({})),
      ElapsedLinkCardClose: ($) =>
        $.model.overLink || $.model.overLinkCard ? $ : $.evolve({ linkCard: () => null }),
      ClosedLinkCard: ($) =>
        $.evolve({ linkCard: () => null, overLink: () => false, overLinkCard: () => false }),
      ToggledTaskCheckbox: ($, task) =>
        $.props.editableTasks === true ? $.emit(ChatMarkdownEvents.ToggledTask(task)) : $,
      PressedTableCopy: ($, { copy }) => $.evolve({ menu: () => copy }),
      ClosedTableMenu: ($) => $.evolve({ menu: () => null }),
      PickedTableFormat: ($, { format }) => {
        const menu = $.model.menu;
        if (menu === null) return $;
        if (format === "png") {
          return $.evolve({ menu: () => null }).run(CopyTablePng.make({ anchorId: menu.anchorId }));
        }
        return $.evolve({ menu: () => null }).run(
          CopyTable.make({
            anchorId: menu.anchorId,
            text: format === "chat" ? menu.chatText : menu[format],
            html:
              format === "html"
                ? `<meta charset="utf-8">${menu.html}`
                : format === "chat"
                  ? menu.chatHtml
                  : null,
          }),
        );
      },
      CompletedCopyTable: ($, { anchorId }) =>
        $.evolve({ copied: () => anchorId }).run(WaitBeforeCopyReset.make({ anchorId })),
      ElapsedCopyFeedback: ($, { anchorId }) =>
        $.model.copied === anchorId ? $.evolve({ copied: () => null }) : $,
      PressedFileChip: ($, { target, gesture }) => {
        if (gesture === "menu" || $.props.actions !== true) {
          const { environmentId, threadId } = $.props;
          if (
            $.props.actions === true &&
            $.props.opensDiff === true &&
            environmentId !== undefined &&
            threadId !== undefined &&
            target.relativePath !== null
          ) {
            return $.run(
              ResolveOpenInDiff.make({
                environmentId,
                threadId,
                linkPath: target.relativePath,
                target,
              }),
            );
          }
          return $.evolve({ fileMenu: () => target, fileMenuDiff: () => null });
        }
        return $.emit(
          gesture === "open-in-editor" || !opensInFilesTab(target)
            ? openInEditorEvent(target)
            : openFileEvent(target),
        );
      },
      ResolvedFileMenu: ($, { target, diff }) =>
        $.evolve({ fileMenu: () => target, fileMenuDiff: () => diff }),
      ClosedFileMenu: ($) => $.evolve({ fileMenu: () => null, fileMenuDiff: () => null }),
      PickedFileAction: ($, { value }) => {
        const target = $.model.fileMenu;
        if (target === null) return $;
        const diff = $.model.fileMenuDiff;
        const closed = $.evolve({ fileMenu: () => null, fileMenuDiff: () => null });
        if (value === "open-in-diff") {
          return diff === null ? closed : closed.emit(ChatMarkdownEvents.RequestedOpenInDiff(diff));
        }
        if (value === "open-in-browser") {
          return closed.emit(
            ChatMarkdownEvents.RequestedOpenInBrowser({
              path: withoutTrailingSeparator(target.path),
            }),
          );
        }
        if (value === "copy-file") {
          const cwd = $.props.cwd;
          if (cwd === undefined) return closed;
          const m = messagesFor($.reads.i18n.locale);
          return closed.send(Toast.Owner, copyFileStartedToast(m)).run(
            CopyFile.make({
              environmentId: $.props.environmentId ?? null,
              source: { _tag: "Workspace", cwd, path: withoutTrailingSeparator(target.path) },
            }).pipe(Command.map((outcome) => ChatMarkdownMessage.SettledCopyFile({ outcome }))),
          );
        }
        if (value === "download") {
          const cwd = $.props.cwd;
          return cwd === undefined
            ? closed
            : closed.run(DownloadFile.make({ cwd, path: withoutTrailingSeparator(target.path) }));
        }
        if (!isFileChipMenuAction(value)) return $;
        switch (value) {
          case "files":
            return closed.emit(openFileEvent(target));
          case "editor":
            return closed.emit(openInEditorEvent(target));
          case "reveal":
            return closed.emit(
              ChatMarkdownEvents.RequestedRevealFile({
                path: withoutTrailingSeparator(target.path),
              }),
            );
          case "preview": {
            const threadId = $.props.threadId;
            if (
              $.props.previewLookup === true &&
              target.lookupPath !== undefined &&
              target.media !== null
            ) {
              return closed.emit(
                ChatMarkdownEvents.RequestedPreviewMedia({
                  path: target.path,
                  kind: target.media,
                  lookupPath: target.lookupPath,
                }),
              );
            }
            return threadId === undefined || target.media === null
              ? closed
              : closed.run(
                  PreviewMedia.make({
                    ...timelineAttachTo($.props),
                    ...($.props.environmentId === undefined
                      ? {}
                      : { environmentId: $.props.environmentId }),
                    threadId,
                    path: target.path,
                    kind: target.media,
                  }),
                );
          }
          case "copy-relative":
          case "copy-full":
            return closed.run(
              CopyPath.make({
                text: fileChipCopyText(target, value === "copy-relative" ? "relative" : "full"),
              }),
            );
        }
      },
      SettledCopyFile: ($, { outcome }) => {
        const toast = copyFileOutcomeToast(messagesFor($.reads.i18n.locale), outcome);
        return toast === null ? $ : $.send(Toast.Owner, toast);
      },
      FailedDownloadFile: ($, { message }) => {
        const m = messagesFor($.reads.i18n.locale);
        return $.send(
          Toast.Owner,
          Toast.add({
            id: "markdown-file-download",
            variant: "error",
            title: m(msg("Could not download file")),
            description: message || m(msg("Please try again.")),
          }),
        );
      },
      PressedRunCommand: ($, { command }) =>
        $.props.actions === true
          ? $.emit(ChatMarkdownEvents.RequestedRunInTerminal({ command }))
          : $,
      PressedUseArtifactTemplate: ($, { template }) =>
        $.props.actions === true
          ? $.emit(ChatMarkdownEvents.RequestedUseArtifactTemplate({ template }))
          : $,
      PressedChangeRequestLink: ($, { url }) =>
        $.emit(ChatMarkdownEvents.RequestedOpenChangeRequest({ url })),
      PressedLoopbackLink: ($, { url }) =>
        $.run(
          OpenLoopbackLink.make({ url }).pipe(
            Command.match({
              onSuccess: () => Component.noop,
              onFailure: ({ port, detail }) =>
                ChatMarkdownMessage.FailedOpenLoopbackLink({ port, detail }),
            }),
          ),
        ),
      FailedOpenLoopbackLink: ($, { port, detail }) => {
        const m = messagesFor($.reads.i18n.locale);
        return $.send(
          Toast.Owner,
          Toast.add({
            id: "markdown-loopback-link",
            variant: "error",
            title: m(msg("Unable to open in browser")),
            description: detail ?? unreachableLoopbackMessage(port, m),
          }),
        );
      },
      StartedFileChipDrag: ($, { path }) =>
        $.props.actions === true ? $.emit(ChatMarkdownEvents.RequestedFileDrag({ path })) : $,
      PressedOpenFile: ($, { path }) =>
        $.props.actions === true
          ? $.emit(
              ChatMarkdownEvents.RequestedOpenFile({
                path,
                line: null,
                column: null,
                isDirectory: false,
              }),
            )
          : $,
      RequestedImages: ($, { requests, remint }) => {
        const threadId = $.props.threadId;
        return threadId === undefined
          ? $
          : $.run(
              ResolveMarkdownImages.make({
                threadId,
                requests,
                ...(remint === true ? { shown: $.model.images } : {}),
              }),
            );
      },
      ResolvedImages: ($, { images }) => $.evolve({ images: (prev) => ({ ...prev, ...images }) }),
      PressedImage: ($, { gallery, hosts }) => {
        const { environmentId, threadId } = $.props;
        // apps/web's markdown asset images: their media actions mint the host file afresh.
        const items =
          environmentId === undefined || threadId === undefined
            ? gallery.items
            : gallery.items.map((item, at) => {
                const host = hosts[at];
                return host == null
                  ? item
                  : {
                      ...item,
                      asset: {
                        environmentId,
                        resource: mediaFileResource(threadId, host.path, host.hostOnly),
                      },
                    };
              });
        return $.run(ShowLightbox.make({ ...gallery, items, ...timelineAttachTo($.props) }));
      },
      PressedContextChip: ($, { contextId, anchorId }) =>
        $.emit(ChatMarkdownEvents.PressedContextChip({ contextId, anchorId })),
    },
    view: (h, model) => {
      const props = h.props;
      const locale = h.reads.i18n.locale;
      const m = messagesFor(locale);
      const actions = props.actions === true;
      const menu = model.menu;
      const fileMenu = model.fileMenu;
      const mentions = mentionsInMarkdown(
        props.markdown,
        mentionCatalogFor(h.reads.mentions, props.mentionKinds),
      );
      const body = h.div
        .class(props.className)
        .attr("data-thread-find-text", props.findText ? "true" : undefined)
        .onMount(
          DrawChatMarkdown({
            markdown: props.markdown,
            theme: props.theme,
            copiedTable: model.copied,
            actions,
            images: props.threadId === undefined ? null : model.images,
            editableTasks: props.editableTasks === true,
            workspaceRevision: h.reads.workspace?.revision ?? null,
            ...(locale ? { locale } : {}),
            ...(props.changeRequest ? { changeRequest: props.changeRequest } : {}),
            ...(props.cwd ? { cwd: props.cwd } : {}),
            ...(props.baseDir ? { baseDir: props.baseDir } : {}),
            ...(props.environmentLabels ? { environmentLabels: props.environmentLabels } : {}),
            ...(h.reads.serverOrigin ? { serverOrigin: h.reads.serverOrigin } : {}),
            ...(h.reads.hostPaths?.windowsDrivePaths === false ? { windowsDrivePaths: false } : {}),
            ...(h.reads.hostPaths?.homeDirectory
              ? { homeDirectory: h.reads.hostPaths.homeDirectory }
              : {}),
            ...(props.userMessage === true ? { userMessage: true } : {}),
            ...(props.lineBreaks === true ? { lineBreaks: true } : {}),
            ...(props.contextChips ? { contextChips: props.contextChips } : {}),
            ...(props.insights === true ? { insights: true } : {}),
            ...(mentions ? { mentions } : {}),
            ...(props.html === undefined ? {} : { html: props.html }),
            ...(props.mediaSizes ? { mediaSizes: props.mediaSizes } : {}),
            ...(props.attachedImages ? { attachedImages: props.attachedImages } : {}),
            ...(props.streaming === true ? { streaming: true } : {}),
            ...(props.inert === true ? { inert: true } : {}),
          }).pipe(
            Mount.map((event) => {
              switch (event._tag) {
                case "table":
                  return ChatMarkdownMessage.PressedTableCopy({ copy: event.copy });
                case "chip":
                  return ChatMarkdownMessage.PressedFileChip({
                    target: event.target,
                    gesture: event.gesture,
                    x: event.x,
                    y: event.y,
                  });
                case "run":
                  return ChatMarkdownMessage.PressedRunCommand({ command: event.command });
                case "template":
                  return ChatMarkdownMessage.PressedUseArtifactTemplate({
                    template: event.template,
                  });
                case "drag":
                  return ChatMarkdownMessage.StartedFileChipDrag({ path: event.path });
                case "images":
                  return ChatMarkdownMessage.RequestedImages({
                    requests: event.requests,
                    ...(event.remint === true ? { remint: true } : {}),
                  });
                case "openFile":
                  return ChatMarkdownMessage.PressedOpenFile({ path: event.path });
                case "gallery":
                  return ChatMarkdownMessage.PressedImage({
                    gallery: event.gallery,
                    hosts: [...event.hosts],
                  });
                case "changeRequest":
                  return ChatMarkdownMessage.PressedChangeRequestLink({ url: event.url });
                case "loopbackLink":
                  return ChatMarkdownMessage.PressedLoopbackLink({ url: event.url });
                case "context":
                  return ChatMarkdownMessage.PressedContextChip({
                    contextId: event.contextId,
                    anchorId: event.anchorId,
                  });
                case "linkHover":
                  return ChatMarkdownMessage.HoveredLink({
                    url: event.url,
                    anchorId: event.anchorId,
                    pullRequest: event.pullRequest,
                    reference: event.reference,
                    issue: event.issue,
                    contextId: event.contextId,
                    thread: event.thread,
                  });
                case "linkLeave":
                  return ChatMarkdownMessage.LeftLink();
                case "task":
                  return ChatMarkdownMessage.ToggledTaskCheckbox({
                    markerOffset: event.markerOffset,
                    checked: event.checked,
                  });
              }
            }),
          ),
        )
        .children(props.markdown);
      const tableItems =
        menu === null
          ? []
          : [
              { value: "markdown", label: m(msg("Copy as Markdown")) },
              { value: "csv", label: m(msg("Copy as CSV")) },
              { value: "html", label: m(msg("Copy as HTML")) },
              { value: "chat", label: m(msg("Copy for chat apps")) },
              ...(canCopyPng() ? [{ value: "png", label: m(msg("Copy as PNG")) }] : []),
            ];
      const fileItems =
        fileMenu === null
          ? []
          : withOpenDiff(
              fileMenuItems(fileMenu, fileMenuContext(props, m, h.reads.canCopyFiles)),
              model.fileMenuDiff !== null,
              m,
            );
      // One wrapper whether or not a menu shows, so opening it never remounts the markdown.
      const linkCard = model.linkCard;
      return h.div.class("contents").children(
        body,
        linkCard?.thread !== undefined &&
          LazyThreadChipCard(h, {
            key: `thread-card:${linkCard.anchorId}`,
            props: {
              environmentId: linkCard.thread.environmentId,
              threadId: linkCard.thread.threadId,
              title: linkCard.thread.title,
              anchorId: linkCard.anchorId,
              unreadable: false,
            },
            onEmit: () => ChatMarkdownMessage.ClosedLinkCard(),
          }),
        linkCard !== null &&
          linkCard.thread === undefined &&
          !linkCard.pullRequest &&
          linkCard.issue === true &&
          props.environmentId !== undefined &&
          LazyIssueLinkCard(h, {
            key: `issue-card:${linkCard.anchorId}`,
            props: {
              url: linkCard.url,
              anchorId: linkCard.anchorId,
              environmentId: props.environmentId,
              ...(props.threadId === undefined ? {} : { threadId: props.threadId }),
            },
            onEmit: (event) => {
              switch (event._tag) {
                case "EnteredCard":
                  return ChatMarkdownMessage.EnteredLinkCard();
                case "LeftCard":
                  return ChatMarkdownMessage.LeftLinkCard();
                case "RequestedClose":
                  return ChatMarkdownMessage.ClosedLinkCard();
              }
            },
          }),
        linkCard !== null &&
          linkCard.thread === undefined &&
          !linkCard.pullRequest &&
          linkCard.issue !== true &&
          LinkUrlTooltip(h, {
            url: linkCard.url,
            anchorId: linkCard.anchorId,
            onClose: ChatMarkdownMessage.ClosedLinkCard(),
          }),
        linkCard !== null &&
          linkCard.pullRequest &&
          LazyPullRequestLinkCard(h, {
            key: `link-card:${linkCard.anchorId}`,
            props: {
              url: linkCard.url,
              anchorId: linkCard.anchorId,
              ...(props.environmentId === undefined ? {} : { environmentId: props.environmentId }),
              ...(props.threadId === undefined ? {} : { threadId: props.threadId }),
              ...(linkCard.details === null ? {} : { details: linkCard.details }),
              ...(linkCard.reference === true ? { reference: true } : {}),
            },
            onEmit: (event) => {
              switch (event._tag) {
                case "EnteredCard":
                  return ChatMarkdownMessage.EnteredLinkCard();
                case "LeftCard":
                  return ChatMarkdownMessage.LeftLinkCard();
                case "RequestedClose":
                  return ChatMarkdownMessage.ClosedLinkCard();
              }
            },
          }),
        menu !== null &&
          Menu.Root(h, {
            key: menu.anchorId,
            props: {
              open: true,
              items: tableItems,
              anchor: menu.anchorId,
              side: "bottom",
              align: "end",
            },
            onEmit: Menu.events(h, {
              onClose: () => ChatMarkdownMessage.ClosedTableMenu(),
              onPick: (value) =>
                ChatMarkdownMessage.PickedTableFormat({
                  format:
                    value === "csv" || value === "html" || value === "chat" || value === "png"
                      ? value
                      : "markdown",
                }),
            }),
            view: (parts) =>
              Menu.Popup(h, parts).children(
                tableItems.map((item) =>
                  Menu.Item(h, parts, { value: item.value }).key(item.value).children(item.label),
                ),
              ),
          }),
        fileMenu !== null &&
          Menu.Root(h, {
            key: fileMenu.anchorId,
            props: {
              open: true,
              items: fileItems,
              anchor: fileMenu.anchorId,
              side: "bottom",
              align: "start",
            },
            onEmit: Menu.events(h, {
              onClose: () => ChatMarkdownMessage.ClosedFileMenu(),
              onPick: (value) => ChatMarkdownMessage.PickedFileAction({ value }),
            }),
            view: (parts) =>
              Menu.Popup(h, parts, { width: "context" }).children(
                fileItems.map((item) =>
                  Menu.Item(h, parts, { value: item.value }).key(item.value).children(item.label),
                ),
              ),
          }),
      );
    },
  })
  .pipe(
    Component.provide([
      ResolveMarkdownImages.layer,
      PreviewMedia.layer,
      DownloadFile.layer,
      CopyFile.layer,
      ResolveOpenInDiff.layer,
      ShowLightbox.layer,
      OpenLoopbackLink.layer,
    ]),
  );
