import type { ThreadId } from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { safeDecodeURIComponent } from "@t3tools/shared/markdownLinks";
import { isNetworkPath } from "@t3tools/shared/path";
import {
  clampHtmlRenderHeight,
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_MAX_TITLE_LENGTH,
  HTML_RENDER_MEASURE_FONTS,
  HTML_RENDER_MEASURE_WIDTHS,
  htmlRenderTheme,
  htmlRenderThemeFragment,
  injectHtmlRenderBootstrap,
  type HtmlRenderReference,
} from "@t3tools/shared/htmlRender";
import {
  T3_CODE_DARK_THEME_COLORS,
  T3_CODE_LIGHT_THEME_COLORS,
  type ThemeAppearance,
} from "@t3tools/shared/themePalettes";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { openMediaFile } from "../assets/MediaFile.ts";
import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import { createAttachmentId } from "../attachmentStore.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import { resolveRootCliCommand } from "../cli/invocation.ts";
import * as ServerConfig from "../config.ts";
import { decodeHtmlAttribute } from "../project/ProjectFaviconResolver.ts";
import * as HeadlessChrome from "./headlessChrome.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as PreviewBrowserHost from "../preview/PreviewBrowserHost.ts";

const MIB = 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * MIB;
const MAX_PAGE_BYTES = 25 * MIB;
const HTML_FILE_EXTENSION = /\.html?$/i;
// Like the image check, judge the bytes: a renamed .env or key does not start like a page.
const HTML_DOCUMENT_START = /^\s*<(?:!doctype\s+html|html)[\s>]/i;
const formatMib = (bytes: number) => `${(bytes / MIB).toFixed(1)} MiB`;

export class HtmlRenderFileError extends Schema.TaggedError<HtmlRenderFileError>()(
  "HtmlRenderFileError",
  { path: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `${this.path} is not a readable HTML document. Pass an absolute path to a regular .html file that starts with <!doctype html> or <html>, or pass html instead.`;
  }
}

export class HtmlRenderFileTooLargeError extends Schema.TaggedError<HtmlRenderFileTooLargeError>()(
  "HtmlRenderFileTooLargeError",
  { path: Schema.String, sizeBytes: Schema.Number },
) {
  override get message(): string {
    return `${this.path} is ${formatMib(this.sizeBytes)}; a page must be at most ${formatMib(MAX_PAGE_BYTES)}.`;
  }
}

export class HtmlRenderImagesNotFoundError extends Schema.TaggedError<HtmlRenderImagesNotFoundError>()(
  "HtmlRenderImagesNotFoundError",
  { paths: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `These local images could not be read: ${this.paths.join(", ")}. Use absolute paths to existing image files, or remove them.`;
  }
}

export class HtmlRenderImageTooLargeError extends Schema.TaggedError<HtmlRenderImageTooLargeError>()(
  "HtmlRenderImageTooLargeError",
  { path: Schema.String, sizeBytes: Schema.Number },
) {
  override get message(): string {
    return `${this.path} is ${formatMib(this.sizeBytes)}; each local image must be at most ${formatMib(MAX_IMAGE_BYTES)}.`;
  }
}

export class HtmlRenderPageTooLargeError extends Schema.TaggedError<HtmlRenderPageTooLargeError>()(
  "HtmlRenderPageTooLargeError",
  { sizeBytes: Schema.Number },
) {
  override get message(): string {
    return `With its images inlined the page is ${formatMib(this.sizeBytes)}; the limit is ${formatMib(MAX_PAGE_BYTES)}. Use smaller images.`;
  }
}

export class HtmlRenderViewportHeightError extends Schema.TaggedError<HtmlRenderViewportHeightError>()(
  "HtmlRenderViewportHeightError",
  { found: Schema.String },
) {
  override get message(): string {
    return `The page uses a viewport height unit (${this.found}). The frame grows to fit the page, so a size that follows the viewport makes it grow again and again. Let content set the height, or use fixed pixel heights.`;
  }
}

// Check stylesheets, style attributes, and scripts (which may write either); skip comments whole.
// Consume unclosed comments, tags, or quotes through EOF to keep every pattern linear.
const HTML_CSS_ATTRIBUTE_VALUE = String.raw`=\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)`;
const HTML_CSS_TAG_ATTRIBUTES = String.raw`(?:${HTML_CSS_ATTRIBUTE_VALUE}|[^>])*`;
const HTML_TEXT_TAG_ATTRIBUTES = String.raw`(?:${HTML_CSS_ATTRIBUTE_VALUE}|/(?!>)|[^>/])*`;
const HTML_CSS_SOURCE = new RegExp(
  String.raw`<!--[\s\S]*?(?:-->|$)|<\?[^>]*(?:>|$)|<!\[(CDATA)\[|<![^>]*(?:>|$)` +
    String.raw`|<script(?=[\s/>])(${HTML_CSS_TAG_ATTRIBUTES})(?:>|$)([\s\S]*?)(?:</script\s*>|$)|<style(?=[\s/>])[^>]*(?:>|$)([\s\S]*?)(?:</style\s*>|$)` +
    String.raw`|</([a-z][^\t\n\f\r />]*)${HTML_CSS_TAG_ATTRIBUTES}(?:>|$)` +
    String.raw`|<([a-z][^\t\n\f\r />]*)(${HTML_TEXT_TAG_ATTRIBUTES})(\/?)(?:>|$)`,
  "gi",
);
const HTML_TEXT_END_PATTERNS = new Map(
  ["textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript"].map((tag) => [
    tag,
    new RegExp(String.raw`</${tag}(?=[\t\n\f\r />])${HTML_CSS_TAG_ATTRIBUTES}(?:>|$)`, "gi"),
  ]),
);
// Inside a tag, skip other attributes' quoted values, such as a title that mentions style=.
// A quote opens a value only right after `=`; an unquoted value such as `it's` or `a="b` runs to a space.
const TAG_STYLE =
  /\sstyle\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]+))|=\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)/gi;
const TAG_ENCODING =
  /\s(encoding)(?:[\t\n\f\r ]*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]*))|(?=[\t\n\f\r /]|$))|=\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)/gi;
const TAG_FONT_HTML_ATTRIBUTE =
  /\s(color|face|size)(?=[\t\n\f\r =/]|$)|=\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)/gi;
const FOREIGN_HTML_START_TAG =
  /^(?:b|big|blockquote|body|br|center|code|dd|div|dl|dt|em|embed|h[1-6]|head|hr|i|img|li|listing|menu|meta|nobr|ol|p|pre|ruby|s|small|span|strong|strike|sub|sup|table|tt|u|ul|var)$/;
const MATH_TEXT_INTEGRATION_POINT = /^(?:mi|mo|mn|ms|mtext)$/;
const HTML_NON_CONTAINER_TAG =
  /^(?:area|base|basefont|bgsound|body|br|caption|col|colgroup|embed|frame|frameset|head|hr|html|img|input|keygen|link|meta|param|source|tbody|td|tfoot|th|thead|tr|track|wbr)$/;
const HTML_P_CLOSING_TAG =
  /^(?:address|article|aside|blockquote|details|dialog|dd|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hgroup|hr|li|main|menu|nav|ol|p|pre|search|section|table|ul)$/;
const HTML_P_SCOPE_BOUNDARY = /^(?:applet|caption|html|marquee|object|table|td|template|th)$/;
// A script is not markup, so take any style block or attribute it spells out.
const SCRIPT_STYLE =
  /<!--[\s\S]*?(?:-->|$)|<style(?=[\s/>])[^>]*(?:>|$)([\s\S]*?)(?:<\/style\s*>|$)|\sstyle\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]+))/gi;
// vb and vmax follow the frame height too; vmin stays, as the frame width caps it.
// The lookbehind skips base64 runs, such as an inlined image that happens to contain "1vh",
// and identifiers such as `.h-100vmax` or `.h\+100vh`, while signed and scientific-notation lengths still count.
const VIEWPORT_HEIGHT_UNIT =
  /(?<![\w.+/\\-])[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?[sld]?v(?:h|b|max)(?![\w-])/i;
// In CSS, skip comments and strings so generated text like `content:"100vh"` passes.
// Escapes and unquoted url() bodies go first: there a quote or `/*` is plain text.
// An unclosed string ends at a newline, as CSS ends it there.
const CSS_VIEWPORT_HEIGHT_UNIT = new RegExp(
  String.raw`\\[\s\S]|url\((?!\s*["'])[^)]*\)?|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\(?:\r\n|[\s\S])|[^"\\\r\n\f])*"?|'(?:\\(?:\r\n|[\s\S])|[^'\\\r\n\f])*'?|(${VIEWPORT_HEIGHT_UNIT.source})`,
  "gi",
);

const findInCss = (css: string) => {
  for (const [, found] of css.matchAll(CSS_VIEWPORT_HEIGHT_UNIT)) {
    if (found !== undefined) return found;
  }
  return undefined;
};

// Generated text (`content`) only lives in stylesheets. Attribute values hold HTML character
// references and scripts hold their own quotes, so neither is parsed as CSS strings.
const findViewportHeight = (source: string, pattern: RegExp) => {
  for (const [, ...captures] of source.matchAll(pattern)) {
    for (const css of captures) {
      const found = css === undefined ? undefined : VIEWPORT_HEIGHT_UNIT.exec(css)?.[0];
      if (found !== undefined) return found;
    }
  }
  return undefined;
};

const mathAnnotationIntegratesHtml = (attributes: string) => {
  for (const [, name, doubleQuoted, singleQuoted, bare] of attributes.matchAll(TAG_ENCODING)) {
    if (name === undefined) continue;
    const value = doubleQuoted ?? singleQuoted ?? bare ?? "";
    const encoding = decodeHtmlAttribute(value, true).toLowerCase();
    return encoding === "text/html" || encoding === "application/xhtml+xml";
  }
  return false;
};

const rejectViewportHeight = Effect.fn("rejectViewportHeight")(function* (html: string) {
  const pattern = new RegExp(HTML_CSS_SOURCE.source, HTML_CSS_SOURCE.flags);
  const foreignStack: Array<{
    readonly tag: string;
    readonly namespace: "svg" | "math" | "html";
    readonly integrationPoint: boolean;
    readonly openPIndex: number | undefined;
    readonly previousIndex: number | undefined;
  }> = [];
  const foreignTagIndices = new Map<string, number>();
  const popForeignTag = () => {
    const entry = foreignStack.pop()!;
    if (entry.previousIndex === undefined) foreignTagIndices.delete(entry.tag);
    else foreignTagIndices.set(entry.tag, entry.previousIndex);
  };
  const exitForeignContent = () => {
    for (let current = foreignStack.at(-1); current; current = foreignStack.at(-1)) {
      if (current.namespace === "html" || current.integrationPoint) break;
      popForeignTag();
    }
  };
  for (let match = pattern.exec(html); match !== null; match = pattern.exec(html)) {
    const [, cdata, scriptTag, script, sheet, closeTag, tagName, tagAttributes, selfClosing] =
      match;
    const tag = tagName?.toLowerCase();
    let parent = foreignStack.at(-1);
    const isMathTextException = tag === "mglyph" || tag === "malignmark";
    const mathTextParent =
      parent?.namespace === "math" &&
      parent.integrationPoint &&
      MATH_TEXT_INTEGRATION_POINT.test(parent.tag);
    let foreignNamespace =
      parent &&
      parent.namespace !== "html" &&
      (!parent.integrationPoint || (isMathTextException && mathTextParent))
        ? parent.namespace
        : undefined;
    if (cdata !== undefined) {
      const foreignCdata = cdata === "CDATA" && parent !== undefined && parent.namespace !== "html";
      const end = foreignCdata ? "]]>" : ">";
      const endIndex = html.indexOf(end, pattern.lastIndex);
      if (endIndex === -1) break;
      pattern.lastIndex = endIndex + end.length;
      continue;
    }
    if (closeTag !== undefined) {
      const closed = closeTag.toLowerCase();
      if (closed === "p" || closed === "br") exitForeignContent();
      const index = foreignTagIndices.get(closed);
      if (index !== undefined) while (foreignStack.length > index) popForeignTag();
      continue;
    }
    const found =
      script !== undefined
        ? (findViewportHeight(scriptTag ?? "", TAG_STYLE) ??
          findViewportHeight(script, SCRIPT_STYLE))
        : tagAttributes !== undefined
          ? findViewportHeight(tagAttributes, TAG_STYLE)
          : findInCss(sheet ?? "");
    if (found !== undefined) return yield* new HtmlRenderViewportHeightError({ found });
    if (tag === undefined) continue;
    if (
      foreignNamespace !== undefined &&
      (FOREIGN_HTML_START_TAG.test(tag) ||
        (tag === "font" &&
          Array.from((tagAttributes ?? "").matchAll(TAG_FONT_HTML_ATTRIBUTE)).some(
            ([, attr]) => attr !== undefined,
          )))
    ) {
      exitForeignContent();
      parent = foreignStack.at(-1);
      foreignNamespace = undefined;
    }
    if (foreignNamespace === undefined) {
      if (tag === "plaintext") break;
      const endPattern = HTML_TEXT_END_PATTERNS.get(tag);
      if (endPattern !== undefined) {
        endPattern.lastIndex = pattern.lastIndex;
        if (endPattern.exec(html) === null) break;
        pattern.lastIndex = endPattern.lastIndex;
        continue;
      }
      if (parent?.openPIndex !== undefined && HTML_P_CLOSING_TAG.test(tag)) {
        const pIndex = parent.openPIndex;
        while (foreignStack.length > pIndex) popForeignTag();
        parent = foreignStack.at(-1);
      }
    }
    const opensForeign = tag === "svg" || tag === "math";
    const opensMathAnnotation = foreignNamespace === "math" && tag === "annotation-xml";
    const opensMathTextException = foreignNamespace === "math" && isMathTextException;
    const opensHtmlWrapper =
      foreignNamespace === undefined &&
      !opensForeign &&
      (parent?.integrationPoint || parent?.namespace === "html") &&
      !HTML_NON_CONTAINER_TAG.test(tag);
    const opensIntegrationPoint =
      (foreignNamespace === "svg" &&
        (tag === "title" || tag === "desc" || tag === "foreignobject")) ||
      (foreignNamespace === "math" && MATH_TEXT_INTEGRATION_POINT.test(tag)) ||
      (opensMathAnnotation && mathAnnotationIntegratesHtml(tagAttributes ?? ""));
    const namespace = opensHtmlWrapper
      ? "html"
      : tag === "svg" && parent?.tag === "annotation-xml"
        ? "svg"
        : (foreignNamespace ?? (opensForeign ? tag : undefined));
    if (
      namespace !== undefined &&
      (opensHtmlWrapper ||
        (!selfClosing &&
          (opensForeign || opensIntegrationPoint || opensMathAnnotation || opensMathTextException)))
    ) {
      const previousIndex = foreignTagIndices.get(tag);
      const nextIndex = foreignStack.length;
      const openPIndex =
        namespace !== "html" || HTML_P_SCOPE_BOUNDARY.test(tag)
          ? undefined
          : tag === "p"
            ? nextIndex
            : parent?.openPIndex;
      foreignTagIndices.set(tag, nextIndex);
      foreignStack.push({
        tag,
        namespace,
        integrationPoint: opensIntegrationPoint,
        openPIndex,
        previousIndex,
      });
    }
  }
});

export class HtmlRenderStoreError extends Schema.TaggedError<HtmlRenderStoreError>()(
  "HtmlRenderStoreError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The HTML render could not be saved.";
  }
}

export type HtmlRenderPrepareError =
  | HtmlRenderImagesNotFoundError
  | HtmlRenderImageTooLargeError
  | HtmlRenderPageTooLargeError
  | HtmlRenderViewportHeightError;

export type HtmlRenderSource = { readonly html: string } | { readonly path: string };

export interface HtmlPreview {
  readonly png: string;
  readonly width: number;
  readonly contentHeight: number;
  readonly capturedHeight: number;
  readonly consoleMessages: ReadonlyArray<HeadlessChrome.ConsoleMessage>;
  readonly missingImages?: ReadonlyArray<string>;
}

export class HtmlRender extends Context.Service<
  HtmlRender,
  {
    readonly prepare: (html: string) => Effect.Effect<string, HtmlRenderPrepareError>;
    readonly publish: (
      input: HtmlRenderSource & {
        readonly threadId: ThreadId;
        readonly title: string;
        readonly height: number;
      },
    ) => Effect.Effect<
      HtmlRenderReference,
      | HtmlRenderFileError
      | HtmlRenderFileTooLargeError
      | HtmlRenderPrepareError
      | HtmlRenderStoreError
    >;
    readonly preview: (
      input: HtmlRenderSource & {
        readonly threadId?: ThreadId | undefined;
        readonly width?: number | undefined;
        readonly appearance?: ThemeAppearance | undefined;
      },
    ) => Effect.Effect<
      HtmlPreview,
      | HtmlRenderFileError
      | HtmlRenderFileTooLargeError
      | Exclude<HtmlRenderPrepareError, HtmlRenderImagesNotFoundError>
      | PreviewBrowser.PreviewBrowserInstallError
      | PreviewBrowser.PreviewBrowserInstallingError
      | PreviewBrowser.PreviewBrowserUnsupportedError
      | PreviewBrowserHost.PreviewBrowserHostError
      | HeadlessChrome.HtmlRenderBrowserError
    >;
  }
>()("t3/htmlRender/HtmlRender") {}

const IMAGE_MIME_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
};
const IMAGE_EXTENSIONS = Object.keys(IMAGE_MIME_TYPES).join("|");
const ABSOLUTE_PATH = String.raw`(?:/(?!/)|[a-z]:[\\/])`;
const LOCAL_IMAGE_PATTERN = new RegExp(
  String.raw`(["'\x60])(${ABSOLUTE_PATH}(?:(?!\1)[^\r\n]){0,2048}?\.(?:${IMAGE_EXTENSIONS}))(?:(?<=\.svg)#(?:(?!\1)[^\r\n]){0,2048})?\1` +
    String.raw`|url\(\s*(${ABSOLUTE_PATH}[^\s"'\x60()]{0,2048}?\.(?:${IMAGE_EXTENSIONS}))(?:(?<=\.svg)#[^\s"'\x60()]{0,2048})?\s*\)`,
  "gid",
);
const HTML_TAG_END = String.raw`(?:[^"'<>]|"[^"]*(?:"|$)|'[^']*(?:'|$))*(?:>|$)`;
const HTML_COMMENT_CONTEXT = new RegExp(
  String.raw`<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)(?=[\s/>])${HTML_TAG_END}[\s\S]*?(?:</\1(?=[\s/>])${HTML_TAG_END}|$)|<plaintext(?=[\s/>])[\s\S]*$|<[a-z!/]${HTML_TAG_END}`,
  "gi",
);

// A path in text content between tags is visible text, never an image reference.
const findLocalImages = (html: string) => {
  const contexts = html.matchAll(HTML_COMMENT_CONTEXT);
  let context = contexts.next().value;
  return Array.from(
    // Preserve raw text and quoted attributes; blank only comments without shifting offsets.
    html
      .replace(HTML_COMMENT_CONTEXT, (source) =>
        source.startsWith("<!--")
          ? source.replace(/[^\r\n]+/g, (run) => " ".repeat(run.length))
          : source,
      )
      .matchAll(LOCAL_IMAGE_PATTERN),
  ).flatMap((match) => {
    const span = match.indices?.[2] ?? match.indices?.[3];
    if (!span) return [];
    const [start, end] = span;
    const rawPath = html.slice(start, end);
    while (context && context.index + context[0].length <= start) context = contexts.next().value;
    if (!context || start < context.index) return [];
    const [source, rawText] = context;
    const path =
      !rawText &&
      /^<(?!plaintext(?=[\s/>]))[a-z]/i.test(source) &&
      end <= context.index + source.length
        ? decodeHtmlAttribute(rawPath, true)
        : rawPath;
    return path !== rawPath && isNetworkPath(path) ? [] : [{ start, end, path }];
  });
};

// Inside a JS string literal a Windows path's backslashes are escaped.
const filePathFor = (reference: string) =>
  /^[a-z]:/i.test(reference) ? reference.replaceAll("\\\\", "\\") : reference;

// Try the literal path first so raw filesystem strings keep working, then percent-decode URL paths.
const filePathCandidatesFor = (reference: string) => {
  const literal = filePathFor(reference);
  const decoded = safeDecodeURIComponent(literal);
  return decoded !== literal && !decoded.includes("\0") && !isNetworkPath(decoded)
    ? [literal, decoded]
    : [literal];
};

const dataUriPrefix = (path: string) =>
  `data:${IMAGE_MIME_TYPES[path.slice(path.lastIndexOf(".") + 1).toLowerCase()] ?? "application/octet-stream"};base64,`;

const latin1 = (bytes: Uint8Array, start: number, end: number) =>
  String.fromCharCode(...bytes.subarray(start, end));

// Validate bytes, not filenames, so renamed files or symlinks cannot inline secrets.
const isImageBytes = (bytes: Uint8Array) => {
  const head = latin1(bytes, 0, 12);
  if (
    head.startsWith("\x89PNG") ||
    head.startsWith("\xff\xd8\xff") ||
    head.startsWith("GIF8") ||
    head.startsWith("\0\0\x01\0") ||
    (head.startsWith("BM") && head.slice(6, 10) === "\0\0\0\0") ||
    (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") ||
    /^ftyp(?:avif|avis|mif1)$/.test(head.slice(4, 12))
  ) {
    return true;
  }
  return hasSvgRoot(new TextDecoder().decode(bytes.subarray(0, 4096)));
};

const after = (text: string, token: string, from: number) => {
  const at = text.indexOf(token, from);
  return at === -1 ? -1 : at + token.length;
};

const hasSvgRoot = (text: string) => {
  let at = 0;
  while (at !== -1) {
    while (/\s/.test(text.charAt(at))) at += 1;
    if (text.startsWith("<?", at)) at = after(text, "?>", at + 2);
    else if (text.startsWith("<!--", at)) at = after(text, "-->", at + 4);
    else if (text.slice(at, at + 9).toLowerCase() === "<!doctype") at = afterDoctype(text, at + 9);
    // XML names are case-sensitive, and only these characters can end one here.
    else return /^<svg[ \t\r\n/>]/.test(text.slice(at, at + 5));
  }
  return false;
};

const afterDoctype = (text: string, from: number) => {
  let inSubset = false;
  let at = from;
  while (at !== -1 && at < text.length) {
    const char = text[at];
    if (char === '"' || char === "'") at = after(text, char, at + 1);
    else if (inSubset && text.startsWith("<!--", at)) at = after(text, "-->", at + 4);
    else if (inSubset && text.startsWith("<?", at)) at = after(text, "?>", at + 2);
    else if (char === ">" && !inSubset) return at + 1;
    else {
      if (char === "[") inSubset = true;
      else if (char === "]") inSubset = false;
      at += 1;
    }
  }
  return -1;
};

const inlineLocalImages = Effect.fn("HtmlRender.inlineLocalImages")(function* (html: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const references = findLocalImages(html);
  const files = yield* Effect.forEach(
    [...new Set(references.map((reference) => reference.path))],
    (path) =>
      Effect.gen(function* () {
        for (const candidate of filePathCandidatesFor(path)) {
          const info = yield* fileSystem.stat(candidate).pipe(Effect.option);
          if (Option.isSome(info) && info.value.type === "File") {
            return { path, filePath: candidate, size: Number(info.value.size) };
          }
        }
        return { path, filePath: undefined, size: undefined };
      }),
    { concurrency: 8 },
  );
  const oversized = files.find((file) => file.size !== undefined && file.size > MAX_IMAGE_BYTES);
  if (oversized?.size !== undefined) {
    return yield* new HtmlRenderImageTooLargeError({
      path: oversized.path,
      sizeBytes: oversized.size,
    });
  }
  const sizes = new Map(files.map((file) => [file.path, file.size]));
  const pageBytes = references.reduce((total, reference) => {
    const size = sizes.get(reference.path);
    return size === undefined
      ? total
      : total +
          dataUriPrefix(reference.path).length +
          Math.ceil(size / 3) * 4 -
          Buffer.byteLength(html.slice(reference.start, reference.end));
  }, Buffer.byteLength(html));
  if (pageBytes > MAX_PAGE_BYTES) {
    return yield* new HtmlRenderPageTooLargeError({ sizeBytes: pageBytes });
  }
  // Files can grow after stat; bound each read and stop when accumulated images cannot fit.
  let readBytes = 0;
  const images = yield* Effect.forEach(
    files.filter((file) => file.size !== undefined),
    (file) =>
      Effect.gen(function* () {
        if (file.filePath === undefined) return [];
        const read = yield* fileSystem
          .stream(file.filePath, { bytesToRead: MAX_IMAGE_BYTES + 1 })
          .pipe(Stream.mkUint8Array, Effect.option);
        if (Option.isNone(read) || !isImageBytes(read.value)) return [];
        const bytes = read.value;
        if (bytes.byteLength > MAX_IMAGE_BYTES) {
          return yield* new HtmlRenderImageTooLargeError({
            path: file.path,
            sizeBytes: bytes.byteLength,
          });
        }
        readBytes += Math.ceil(bytes.byteLength / 3) * 4;
        if (readBytes > MAX_PAGE_BYTES) {
          return yield* new HtmlRenderPageTooLargeError({ sizeBytes: readBytes });
        }
        return [{ path: file.path, bytes }];
      }),
    { concurrency: 4 },
  ).pipe(Effect.map((entries) => entries.flat()));
  const dataUris = new Map(
    images.map(
      (image) =>
        [
          image.path,
          dataUriPrefix(image.path) + Buffer.from(image.bytes).toString("base64"),
        ] as const,
    ),
  );
  const parts: Array<string> = [];
  let cursor = 0;
  for (const reference of references) {
    const dataUri = dataUris.get(reference.path);
    if (dataUri === undefined) continue;
    parts.push(html.slice(cursor, reference.start), dataUri);
    cursor = reference.end;
  }
  parts.push(html.slice(cursor));
  const inlined = parts.join("");
  const inlinedBytes = Buffer.byteLength(inlined);
  if (inlinedBytes > MAX_PAGE_BYTES) {
    return yield* new HtmlRenderPageTooLargeError({ sizeBytes: inlinedBytes });
  }
  return {
    html: inlined,
    missing: files.filter((file) => !dataUris.has(file.path)).map((file) => file.path),
  };
});

const MIN_PREVIEW_WIDTH = 240;
const MAX_PREVIEW_WIDTH = 1_600;
const MAX_CONCURRENT_BROWSERS = 2;
const MEASURE_TIMEOUT = "6 seconds";

const MEASURE_FRAGMENT = htmlRenderThemeFragment(
  htmlRenderTheme(T3_CODE_DARK_THEME_COLORS, "dark", HTML_RENDER_MEASURE_FONTS),
);

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  const previewBrowser = yield* PreviewBrowser.PreviewBrowser;
  const threadViewers = yield* ThreadViewers.ThreadViewers;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const services = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >();
  const browsers = yield* Semaphore.make(MAX_CONCURRENT_BROWSERS);
  // Keep Chrome sandboxed unless explicitly disabled; root must opt out to run.
  const noSandbox = PreviewBrowserHost.sandboxDisabled(yield* HostProcess.Environment);
  // sudo resets the environment, so the command has to name this server's home.
  const setupCommand = yield* resolveRootCliCommand(PreviewBrowserHost.SETUP_SUBCOMMAND, [
    "--base-dir",
    config.baseDir,
  ]);

  const launching = <A>(
    executable: string,
    run: (noSandbox: boolean) => Effect.Effect<A, HeadlessChrome.HtmlRenderBrowserError>,
  ) =>
    browsers.withPermits(1)(
      run(noSandbox).pipe(
        Effect.catchTags({
          HtmlRenderBrowserError: (error) =>
            error.output === undefined
              ? Effect.fail(error)
              : PreviewBrowserHost.diagnoseLaunchFailure({
                  executable,
                  setupCommand,
                  output: error.output,
                }).pipe(
                  Effect.provideContext(services),
                  Effect.flatMap((hostError) => Effect.fail(hostError ?? error)),
                ),
        }),
      ),
    );

  const measure = Effect.fn("HtmlRender.measure")(
    function* (html: string) {
      const executable = yield* previewBrowser.installed;
      if (Option.isNone(executable)) return undefined;
      const heights = yield* launching(executable.value, (noSandbox) =>
        HeadlessChrome.measureHtmlHeights({
          executable: executable.value,
          noSandbox,
          html,
          widths: HTML_RENDER_MEASURE_WIDTHS,
          urlFragment: MEASURE_FRAGMENT,
        }).pipe(Effect.provideContext(services)),
      ).pipe(
        Effect.timeoutOrElse({
          duration: MEASURE_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new HeadlessChrome.HtmlRenderBrowserError({
                reason: `measuring took longer than ${MEASURE_TIMEOUT}`,
              }),
            ),
        }),
      );
      return heights.toSorted(([left], [right]) => left - right);
    },
    Effect.catch((cause) =>
      Effect.logWarning("Could not measure an HTML render; publishing it without heights.", {
        cause,
      }).pipe(Effect.as(undefined)),
    ),
  );

  const readPageFile = Effect.fn("HtmlRender.readPageFile")(function* (filePath: string) {
    const unreadable = new HtmlRenderFileError({ path: filePath });
    if (!path.isAbsolute(filePath) || isNetworkPath(filePath)) return yield* unreadable;
    // Check the resolved file, so a symlink named .html cannot reach another file.
    const realPath = yield* fileSystem
      .realPath(filePath)
      .pipe(Effect.mapError((cause) => new HtmlRenderFileError({ path: filePath, cause })));
    if (!HTML_FILE_EXTENSION.test(realPath) || (yield* isServerInternalPath(realPath))) {
      return yield* unreadable;
    }
    // Open without following links and recheck the path, so a link or FIFO swapped in is refused.
    const html = yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* openMediaFile(realPath).pipe(
          Effect.mapError((cause) => new HtmlRenderFileError({ path: filePath, cause })),
        );
        // Unlike client reads, the caller may be sandboxed: a second hard link could give any
        // file an .html name.
        if (file === null || file.info.nlink !== 1n) return yield* unreadable;
        if (file.info.size > BigInt(MAX_PAGE_BYTES)) {
          return yield* new HtmlRenderFileTooLargeError({
            path: filePath,
            sizeBytes: Number(file.info.size),
          });
        }
        // One read may return fewer bytes, so fill up to the checked size; growth past it is ignored.
        return yield* Effect.tryPromise({
          try: async () => {
            const buffer = Buffer.alloc(Number(file.info.size));
            let filled = 0;
            while (filled < buffer.length) {
              const { bytesRead } = await file.handle.read(buffer, filled, buffer.length - filled);
              if (bytesRead === 0) break;
              filled += bytesRead;
            }
            return buffer.toString("utf8", 0, filled);
          },
          catch: (cause) => new HtmlRenderFileError({ path: filePath, cause }),
        });
      }),
    );
    return HTML_DOCUMENT_START.test(html) ? html : yield* unreadable;
  });

  const readSource = (input: HtmlRenderSource) =>
    "path" in input ? readPageFile(input.path) : Effect.succeed(input.html);

  // The bootstrap goes in first so its head scan never runs over inlined image data.
  const inline = (html: string) =>
    inlineLocalImages(injectHtmlRenderBootstrap(html)).pipe(Effect.provideContext(services));

  const prepare = Effect.fn("HtmlRender.prepare")(function* (html: string) {
    yield* rejectViewportHeight(html);
    const inlined = yield* inline(html);
    if (inlined.missing.length > 0) {
      return yield* new HtmlRenderImagesNotFoundError({ paths: inlined.missing });
    }
    return inlined.html;
  });

  const publish = Effect.fn("HtmlRender.publish")(function* (
    input: HtmlRenderSource & {
      readonly threadId: ThreadId;
      readonly title: string;
      readonly height: number;
    },
  ) {
    const source = yield* readSource(input);
    const html = yield* prepare(source);
    // The `-html` id suffix makes the asset route serve it as a sandboxed text/html document.
    const attachmentId = createAttachmentId(input.threadId, "html");
    const filePath =
      attachmentId === null
        ? null
        : resolveAttachmentRelativePath({
            attachmentsDir: config.attachmentsDir,
            relativePath: `${attachmentId}.html`,
          });
    if (attachmentId === null || filePath === null) {
      return yield* new HtmlRenderStoreError({ cause: new Error("Invalid thread id.") });
    }
    const baseReference: HtmlRenderReference = {
      attachmentId,
      title: input.title.trim().slice(0, HTML_RENDER_MAX_TITLE_LENGTH) || "HTML",
      height: clampHtmlRenderHeight(input.height),
    };
    return yield* fileSystem.writeFileString(filePath, html).pipe(
      Effect.mapError((cause) => new HtmlRenderStoreError({ cause })),
      Effect.uninterruptible,
      Effect.andThen(measure(html)),
      Effect.andThen((heights) => {
        const reference: HtmlRenderReference = {
          ...baseReference,
          ...(heights === undefined ? {} : { heights }),
        };
        return mcpSessions
          .recordHtmlRender(
            input.threadId,
            {
              html: source,
              path: "path" in input ? input.path : undefined,
              title: input.title,
              height: input.height,
            },
            reference,
          )
          .pipe(Effect.as(reference));
      }),
      // An interrupted publish must leave neither an attachment nor a recoverable reference.
      Effect.onError(() =>
        Effect.all(
          [
            fileSystem.remove(filePath, { force: true }).pipe(Effect.ignore),
            mcpSessions.takeHtmlRender(input.threadId, input, baseReference).pipe(Effect.ignore),
          ],
          { discard: true },
        ),
      ),
    );
  });

  const preview = Effect.fn("HtmlRender.preview")(function* (
    input: HtmlRenderSource & {
      readonly threadId?: ThreadId | undefined;
      readonly width?: number | undefined;
      readonly appearance?: ThemeAppearance | undefined;
    },
  ) {
    const width = Math.min(
      MAX_PREVIEW_WIDTH,
      Math.max(MIN_PREVIEW_WIDTH, Math.round(input.width ?? HTML_RENDER_COLUMN_WIDTH)),
    );
    const viewerTheme =
      input.threadId === undefined ? undefined : threadViewers.previewTheme(input.threadId);
    const appearance = input.appearance ?? viewerTheme?.appearance ?? "dark";
    const source = yield* readSource(input);
    yield* rejectViewportHeight(source);
    const inlined = yield* inline(source);
    const executable = yield* previewBrowser.executable;
    const baseTheme = htmlRenderTheme(
      appearance === "light" ? T3_CODE_LIGHT_THEME_COLORS : T3_CODE_DARK_THEME_COLORS,
      appearance,
      HTML_RENDER_MEASURE_FONTS,
    );
    const theme =
      viewerTheme?.appearance === appearance
        ? {
            appearance,
            variables: Object.fromEntries(
              Object.entries(baseTheme.variables).map(([key, value]) => [
                key,
                key === "--radius" || key.startsWith("--font-")
                  ? value
                  : (viewerTheme.colors[key] ?? value),
              ]),
            ),
          }
        : baseTheme;
    const screenshot = yield* launching(executable, (noSandbox) =>
      HeadlessChrome.captureHtmlScreenshot({
        executable,
        noSandbox,
        html: inlined.html,
        width,
        urlFragment: htmlRenderThemeFragment(theme),
        appearance,
      }).pipe(Effect.provideContext(services)),
    );
    return {
      ...screenshot,
      width,
      ...(inlined.missing.length === 0 ? {} : { missingImages: inlined.missing }),
    } satisfies HtmlPreview;
  });

  return HtmlRender.of({ prepare, publish, preview });
});

export const layer = Layer.effect(HtmlRender, make);
