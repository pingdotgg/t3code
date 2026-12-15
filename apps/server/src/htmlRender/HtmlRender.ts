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

export class HtmlRenderLocalImagesDeniedError extends Schema.TaggedError<HtmlRenderLocalImagesDeniedError>()(
  "HtmlRenderLocalImagesDeniedError",
  { paths: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `Embed these images as data: URIs instead of local paths: ${this.paths.join(", ")}. Only full-access threads may pass a local image path.`;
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
// A start tag's attributes, where a quoted value may hold `>`, as in `media="(width > 400px)"`.
const TAG_BODY = String.raw`(?:=[\t\n\f\r ]*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)|[^>])*`;
const HTML_CSS_SOURCE = new RegExp(
  String.raw`<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<script(?=[\s/>])(${TAG_BODY})(?:>|$)([\s\S]*?)(?:<\/script\s*>|$)|<style(?=[\s/>])(${TAG_BODY})(?:>|$)([\s\S]*?)(?:<\/style\s*>|$)|<([a-z][^\s/>]*)(${TAG_BODY})`,
  "gi",
);
// Inside a tag, skip other attributes' quoted values, such as a title that mentions style=.
// A quote opens a value only right after `=`; an unquoted value such as `it's` or `a="b` runs to a space.
const TAG_STYLE =
  /\sstyle\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]+))|=\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)/gi;
const TAG_ATTRIBUTE =
  /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]*)))?|=\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)/g;
// A script is not markup, so take any style block or attribute it spells out.
const SCRIPT_STYLE =
  /<!--[\s\S]*?(?:-->|$)|<style(?=[\s/>])[^>]*(?:>|$)([\s\S]*?)(?:<\/style\s*>|$)|\sstyle\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]+))/gi;
// vb and vmax follow the frame height too; vmin stays, as the frame width caps it.
const VIEWPORT_HEIGHT_LENGTH = String.raw`[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?[sld]?v(?:h|b|max)(?![\w-])`;
// The lookbehind skips base64 runs, such as an inlined image that happens to contain "1vh",
// and identifiers such as `.h-100vmax` or `.h\+100vh`, while signed and scientific-notation lengths still count.
const VIEWPORT_HEIGHT_UNIT = new RegExp(String.raw`(?<![\w.+/\\-])${VIEWPORT_HEIGHT_LENGTH}`, "i");
// In CSS, skip comments, strings (ended by a newline, as CSS does) and unquoted url() bodies whole,
// so a length may follow `/`, as in `*/100vh` or `14px/3vh`. Escapes go first, running on
// through their identifier (`.h\/100vh`): after one, a quote or `/*` is plain text.
const CSS_OPAQUE = String.raw`\\[\s\S]|url\((?!\s*["'])[^)]*\)?|"(?:\\(?:\r\n|[\s\S])|[^"\\\r\n\f])*"?|'(?:\\(?:\r\n|[\s\S])|[^'\\\r\n\f])*'?`;
const CSS_VIEWPORT_HEIGHT_UNIT = new RegExp(
  String.raw`\\[\s\S][\w-]*|url\((?!\s*["'])[^)]*\)?|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\(?:\r\n|[\s\S])|[^"\\\r\n\f])*"?|'(?:\\(?:\r\n|[\s\S])|[^'\\\r\n\f])*'?|((?<![\w.+\\-])${VIEWPORT_HEIGHT_LENGTH})`,
  "gi",
);
const CSS_COMMENT = new RegExp(String.raw`${CSS_OPAQUE}|\/\*[\s\S]*?(?:\*\/|$)`, "gi");
const CSS_DELIMITER = new RegExp(
  String.raw`${CSS_OPAQUE}|\/\*[\s\S]*?(?:\*\/|$)|([{};:()[\],])`,
  "gi",
);
const BOUNDED_MAX_HEIGHT_VALUE = /^(\+?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)[sld]?v(?:h|b)$/i;
const OVERFLOW_KEYWORDS = new Set([
  "visible",
  "hidden",
  "clip",
  "scroll",
  "auto",
  "overlay",
  "initial",
  "inherit",
  "unset",
  "revert",
  "revert-layer",
]);
const BOUNDED_OVERFLOW = new Set(["auto", "scroll", "hidden", "clip"]);
const OUT_OF_FLOW_POSITIONS = new Set(["absolute", "fixed"]);
const CONDITIONAL_AT_RULES = new Set([
  "media",
  "supports",
  "container",
  "scope",
  "document",
  "-moz-document",
]);
const INTERACTIVE_PSEUDOS = new Set([
  "hover",
  "focus",
  "focus-within",
  "focus-visible",
  "active",
  "target",
  "popover-open",
  "open",
  "modal",
  "fullscreen",
]);
const LEGACY_PSEUDO_ELEMENTS = new Set(["before", "after", "first-line", "first-letter"]);
const NARROWING_PSEUDOS = new Set([
  "first-child",
  "last-child",
  "only-child",
  "first-of-type",
  "last-of-type",
  "only-of-type",
  "empty",
  "root",
  "link",
  "visited",
  "checked",
  "disabled",
  "enabled",
  "placeholder-shown",
  "read-only",
  "read-write",
  "valid",
  "invalid",
  "required",
  "optional",
  "nth-child",
  "nth-last-child",
  "nth-of-type",
  "nth-last-of-type",
  "has",
  "lang",
  "dir",
]);
const MAX_SPEC = [Infinity, Infinity, Infinity] as const;

type Specificity = readonly [number, number, number];
type PropVal = { readonly value: string; readonly important: boolean };
type ResolvedDecls = {
  readonly display: PropVal | undefined;
  readonly position: PropVal | undefined;
  readonly overflowY: PropVal | undefined;
  readonly boundedMaxHeight: string | undefined;
};
type AttrPred = {
  readonly name: string;
  readonly op: "=" | "~=" | "|=" | "^=" | "$=" | "*=" | undefined;
  readonly value: string | undefined;
  readonly ci: boolean;
};
type CompoundSel = {
  readonly tag: string | undefined;
  readonly id: string | undefined;
  readonly classes: ReadonlyArray<string>;
  readonly attrs: ReadonlyArray<AttrPred>;
  readonly nots: ReadonlyArray<CompoundSel>;
};
type ParsedSel = {
  readonly raw: string;
  readonly parseable: boolean;
  readonly exactGrant: boolean;
  readonly isPseudoElement: boolean;
  readonly hasCombinator: boolean;
  readonly neverInitial: boolean;
  readonly spec: Specificity;
  readonly target: CompoundSel | undefined;
};
type StyleRule = {
  readonly selectors: ReadonlyArray<ParsedSel>;
  readonly decls: ResolvedDecls;
  readonly conditional: boolean;
  readonly layered: boolean;
  readonly order: number;
};
type ElementInfo = {
  readonly tag: string;
  readonly id: string | undefined;
  readonly classes: ReadonlySet<string>;
  readonly attrs: ReadonlyMap<string, string>;
  readonly hasHiddenAttr: boolean;
  readonly inlineStyle: ResolvedDecls | undefined;
};
type CascadeEntry = {
  readonly value: string;
  readonly origin: "ua" | "author" | "inline";
  readonly important: boolean;
  readonly layered: boolean;
  readonly spec: Specificity;
  readonly order: number;
  readonly breaking: boolean;
};

const findInCss = (css: string) => {
  for (const [, found] of css.matchAll(CSS_VIEWPORT_HEIGHT_UNIT)) {
    if (found !== undefined) return found;
  }
  return undefined;
};

// A style attribute is CSS once its character references are decoded.
const findInStyleAttributes = (tag: string) => {
  for (const [, ...values] of tag.matchAll(TAG_STYLE)) {
    for (const css of values) {
      const found = css === undefined ? undefined : findInCss(decodeHtmlAttribute(css, true));
      if (found !== undefined) return found;
    }
  }
  return undefined;
};

// Scripts hold their own quotes, so what they write is not parsed as CSS strings.
const findInScript = (script: string) => {
  for (const [, ...captures] of script.matchAll(SCRIPT_STYLE)) {
    for (const css of captures) {
      const found = css === undefined ? undefined : VIEWPORT_HEIGHT_UNIT.exec(css)?.[0];
      if (found !== undefined) return found;
    }
  }
  return undefined;
};

const stripCssComments = (css: string) =>
  css.replace(CSS_COMMENT, (token) => (token.startsWith("/*") ? " " : token));

const splitCssTopLevel = (source: string, delimiter: string) => {
  const parts: Array<string> = [];
  let start = 0;
  let depth = 0;
  for (const match of source.matchAll(CSS_DELIMITER)) {
    const token = match[1];
    if (token === "(" || token === "[") depth += 1;
    else if (token === ")" || token === "]") depth = Math.max(0, depth - 1);
    else if (depth === 0 && token === delimiter) {
      parts.push(source.slice(start, match.index));
      start = match.index + 1;
    }
  }
  parts.push(source.slice(start));
  return parts;
};

const findTopLevelColon = (decl: string) => {
  let depth = 0;
  for (const match of decl.matchAll(CSS_DELIMITER)) {
    const token = match[1];
    if (token === "(" || token === "[") depth += 1;
    else if (token === ")" || token === "]") depth = Math.max(0, depth - 1);
    else if (depth === 0 && token === ":") return match.index;
  }
  return -1;
};

const isBoundedMaxHeight = (value: string) => {
  const match = BOUNDED_MAX_HEIGHT_VALUE.exec(value);
  if (!match) return false;
  const amount = Number(match[1]);
  return Number.isFinite(amount) && amount >= 0 && amount < 100;
};

const applyDecl = (cur: PropVal | undefined, value: string, important: boolean): PropVal =>
  cur === undefined || important || !cur.important ? { value, important } : cur;

const parseDeclarations = (
  declarations: ReadonlyArray<string>,
  allowExemptions: boolean,
):
  | { readonly ok: true; readonly resolved: ResolvedDecls }
  | { readonly ok: false; readonly found: string } => {
  let display: PropVal | undefined;
  let position: PropVal | undefined;
  let overflowY: PropVal | undefined;
  let boundedMaxHeight: string | undefined;

  for (const raw of declarations) {
    const colon = findTopLevelColon(raw);
    if (colon === -1) {
      const found = findInCss(raw);
      if (found !== undefined) return { ok: false, found };
      continue;
    }
    const rawProp = raw.slice(0, colon);
    const rawVal = raw.slice(colon + 1);
    const propFound = findInCss(rawProp);
    if (propFound !== undefined) return { ok: false, found: propFound };

    const prop = stripCssComments(rawProp).trim().toLowerCase();
    const cleaned = stripCssComments(rawVal).trim();
    const imp = /\s*!\s*important$/i.exec(cleaned);
    const important = imp !== null;
    const val = (imp ? cleaned.slice(0, imp.index) : cleaned).trim();
    const valFound = findInCss(rawVal);

    if (valFound !== undefined) {
      if (
        allowExemptions &&
        (prop === "max-height" || prop === "max-block-size") &&
        !val.includes("!") &&
        isBoundedMaxHeight(val)
      ) {
        boundedMaxHeight ??= valFound;
      } else {
        return { ok: false, found: valFound };
      }
    }

    if (val.length === 0 || val.includes("!")) continue;
    const lower = val.toLowerCase().replace(/\s+/g, " ");
    if (prop === "all") {
      display = applyDecl(display, "__reset__", important);
      position = applyDecl(position, "__reset__", important);
      overflowY = applyDecl(overflowY, "__reset__", important);
    } else if (prop === "display") {
      display = applyDecl(display, lower, important);
    } else if (prop === "position") {
      position = applyDecl(position, lower, important);
    } else if (prop === "overflow") {
      const tokens = lower.split(" ");
      if (tokens.length === 1 && OVERFLOW_KEYWORDS.has(tokens[0]!)) {
        overflowY = applyDecl(overflowY, tokens[0]!, important);
      } else if (
        tokens.length === 2 &&
        OVERFLOW_KEYWORDS.has(tokens[0]!) &&
        OVERFLOW_KEYWORDS.has(tokens[1]!)
      ) {
        overflowY = applyDecl(overflowY, tokens[1]!, important);
      } else if (/\b(?:var|env)\(/i.test(lower)) {
        overflowY = applyDecl(overflowY, "__dynamic__", important);
      }
    } else if (prop === "overflow-y" || prop === "overflow-block") {
      if (OVERFLOW_KEYWORDS.has(lower)) overflowY = applyDecl(overflowY, lower, important);
      else if (/\b(?:var|env)\(/i.test(lower))
        overflowY = applyDecl(overflowY, "__dynamic__", important);
    }
  }
  return { ok: true, resolved: { display, position, overflowY, boundedMaxHeight } };
};

const cmpSpec = (l: Specificity, r: Specificity) =>
  l[0] !== r[0] ? l[0] - r[0] : l[1] !== r[1] ? l[1] - r[1] : l[2] - r[2];

const parseCompound = (
  raw: string,
  depth = 0,
): {
  readonly parseable: boolean;
  readonly exactGrant: boolean;
  readonly isPseudoElement: boolean;
  readonly neverInitial: boolean;
  readonly spec: Specificity;
  readonly compound: CompoundSel;
} => {
  const s = raw.trim();
  let tag: string | undefined;
  let id: string | undefined;
  const classes: Array<string> = [];
  const attrs: Array<AttrPred> = [];
  const nots: Array<CompoundSel> = [];
  let neverInitial = false;
  let exactGrant = true;
  let isPseudoElement = false;
  let uncertainSpec = false;
  let a = 0;
  let b = 0;
  let c = 0;
  let i = 0;

  const fail = () => ({
    parseable: false,
    exactGrant: false,
    isPseudoElement,
    neverInitial,
    spec: MAX_SPEC,
    compound: { tag, id, classes, attrs, nots },
  });
  if (s.length === 0) return fail();
  const ident = () => {
    const start = i;
    while (i < s.length && /[a-zA-Z0-9_-]/.test(s[i]!)) i += 1;
    return s.slice(start, i);
  };

  while (i < s.length) {
    const ch = s[i];
    if (ch === "*") {
      i += 1;
    } else if (ch === "#") {
      i += 1;
      const name = ident();
      if (!name) return fail();
      if (id !== undefined && id !== name) neverInitial = true;
      id = name;
      a += 1;
    } else if (ch === ".") {
      i += 1;
      const name = ident();
      if (!name) return fail();
      classes.push(name);
      b += 1;
    } else if (ch === "[") {
      const close = s.indexOf("]", i + 1);
      if (close === -1) return fail();
      const m =
        /^([a-zA-Z0-9_-]+)(?:\s*([~|^$*]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s\]"'=<>`]+))(?:\s+([iIsS]))?)?$/.exec(
          s.slice(i + 1, close).trim(),
        );
      if (!m) return fail();
      attrs.push({
        name: m[1]!.toLowerCase(),
        op: m[2] as AttrPred["op"],
        value: m[3] ?? m[4] ?? m[5],
        ci: m[6]?.toLowerCase() === "i",
      });
      b += 1;
      i = close + 1;
    } else if (ch === ":") {
      const dbl = s[i + 1] === ":";
      i += dbl ? 2 : 1;
      const pseudo = ident().toLowerCase();
      if (!pseudo) return fail();
      let hasArgs = false;
      let arg = "";
      if (s[i] === "(") {
        hasArgs = true;
        const argStart = i + 1;
        let pDepth = 1;
        i += 1;
        while (i < s.length && pDepth > 0) {
          const cur = s[i];
          if (cur === '"' || cur === "'") {
            const q = cur;
            i += 1;
            while (i < s.length && s[i] !== q) i += s[i] === "\\" ? 2 : 1;
          } else if (cur === "(") pDepth += 1;
          else if (cur === ")") pDepth -= 1;
          i += 1;
        }
        if (pDepth !== 0) return fail();
        arg = s.slice(argStart, i - 1);
      }
      if (dbl || (!hasArgs && LEGACY_PSEUDO_ELEMENTS.has(pseudo))) {
        isPseudoElement = true;
        exactGrant = false;
        c += 1;
      } else if (hasArgs) {
        if (pseudo === "not" && depth < 2) {
          let maxArg: Specificity = [0, 0, 0];
          for (const item of splitCssTopLevel(arg, ",")) {
            const p = parseCompound(item, depth + 1);
            if (!p.parseable || !p.exactGrant || p.neverInitial) return fail();
            nots.push(p.compound);
            if (cmpSpec(p.spec, maxArg) > 0) maxArg = p.spec;
          }
          a += maxArg[0];
          b += maxArg[1];
          c += maxArg[2];
        } else if (NARROWING_PSEUDOS.has(pseudo)) {
          exactGrant = false;
          uncertainSpec = true;
        } else {
          return fail();
        }
      } else if (INTERACTIVE_PSEUDOS.has(pseudo)) {
        neverInitial = true;
        b += 1;
      } else if (NARROWING_PSEUDOS.has(pseudo)) {
        exactGrant = false;
        b += 1;
      } else {
        return fail();
      }
    } else if (i === 0 && /[a-zA-Z]/.test(ch!)) {
      tag = ident().toLowerCase();
      c += 1;
    } else {
      return fail();
    }
  }
  return {
    parseable: true,
    exactGrant,
    isPseudoElement,
    neverInitial,
    spec: uncertainSpec ? MAX_SPEC : [a, b, c],
    compound: { tag, id, classes, attrs, nots },
  };
};

const parseSelector = (raw: string): ParsedSel => {
  const trimmed = raw.trim().replace(/\s+/g, " ");
  const parts: Array<string> = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === '"' || ch === "'") {
      i += 1;
      while (i < trimmed.length && trimmed[i] !== ch) i += trimmed[i] === "\\" ? 2 : 1;
    } else if (ch === "(" || ch === "[") depth += 1;
    else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    else if (depth === 0 && /[\s>+~]/.test(ch)) {
      const seg = trimmed.slice(start, i).trim();
      if (seg) parts.push(seg);
      while (i + 1 < trimmed.length && /[\s>+~]/.test(trimmed[i + 1]!)) i += 1;
      start = i + 1;
    }
  }
  const last = trimmed.slice(start).trim();
  if (last) parts.push(last);
  if (parts.length === 0) {
    return {
      raw: trimmed,
      parseable: false,
      exactGrant: false,
      isPseudoElement: false,
      hasCombinator: false,
      neverInitial: false,
      spec: MAX_SPEC,
      target: undefined,
    };
  }
  let spec: Specificity = [0, 0, 0];
  let neverInitial = false;
  let isPseudoElement = false;
  let exactGrant = parts.length === 1;
  let target: CompoundSel | undefined;
  let parseable = true;
  for (let idx = 0; idx < parts.length; idx += 1) {
    const p = parseCompound(parts[idx]!);
    if (p.neverInitial) neverInitial = true;
    if (p.isPseudoElement) isPseudoElement = true;
    if (!p.exactGrant) exactGrant = false;
    if (!p.parseable) parseable = false;
    else {
      spec = [spec[0] + p.spec[0], spec[1] + p.spec[1], spec[2] + p.spec[2]];
      if (idx === parts.length - 1) target = p.compound;
    }
  }
  return {
    raw: trimmed,
    parseable,
    exactGrant: parseable && exactGrant && !isPseudoElement,
    isPseudoElement,
    hasCombinator: parts.length > 1,
    neverInitial,
    spec: parseable ? spec : MAX_SPEC,
    target: parseable ? target : undefined,
  };
};

const matchesAttr = (attr: AttrPred, el: ElementInfo) => {
  if (!el.attrs.has(attr.name)) return false;
  if (attr.op === undefined || attr.value === undefined) return true;
  const raw = el.attrs.get(attr.name)!;
  const a = attr.ci ? raw.toLowerCase() : raw;
  const e = attr.ci ? attr.value.toLowerCase() : attr.value;
  if (attr.op === "=") return a === e;
  if (attr.op === "~=") return e.length > 0 && a.split(/\s+/).includes(e);
  if (attr.op === "|=") return a === e || a.startsWith(`${e}-`);
  if (attr.op === "^=") return e.length > 0 && a.startsWith(e);
  if (attr.op === "$=") return e.length > 0 && a.endsWith(e);
  return e.length > 0 && a.includes(e);
};

const matchesCompound = (c: CompoundSel, el: ElementInfo): boolean =>
  (c.tag === undefined || c.tag === el.tag) &&
  (c.id === undefined || c.id === el.id) &&
  c.classes.every((cls) => el.classes.has(cls)) &&
  c.attrs.every((attr) => matchesAttr(attr, el)) &&
  !c.nots.some((n) => matchesCompound(n, el));

// True when every element matched by `narrower` would also be matched by `broader`.
const compoundSubsumes = (broader: CompoundSel, narrower: CompoundSel): boolean =>
  (broader.tag === undefined || broader.tag === narrower.tag) &&
  (broader.id === undefined || broader.id === narrower.id) &&
  broader.classes.every((cls) => narrower.classes.includes(cls)) &&
  broader.attrs.every((a) =>
    narrower.attrs.some(
      (n) =>
        n.name === a.name &&
        (a.op === undefined || (n.op === a.op && n.value === a.value && n.ci === a.ci)),
    ),
  ) &&
  !broader.nots.some((n) => compoundSubsumes(n, narrower));

const parseStylesheet = (
  css: string,
  conditional: boolean,
  orderRef: { next: number },
  rules: Array<StyleRule>,
): string | undefined => {
  type Frame = {
    readonly parentSelectors: ReadonlyArray<string> | null;
    readonly allowExemptions: boolean;
    readonly conditional: boolean;
    readonly layered: boolean;
    readonly order: number;
    readonly decls: Array<string>;
  };
  const stack: Array<Frame> = [
    {
      parentSelectors: null,
      allowExemptions: true,
      conditional,
      layered: false,
      order: -1,
      decls: [],
    },
  ];
  let segStart = 0;
  let depth = 0;

  const flushFrame = (frame: Frame) => {
    if (frame.parentSelectors === null || frame.decls.length === 0) return undefined;
    const parsed = parseDeclarations(frame.decls, frame.allowExemptions);
    if (!parsed.ok) return parsed.found;
    const d = parsed.resolved;
    if (d.boundedMaxHeight || d.display || d.position || d.overflowY) {
      rules.push({
        selectors: frame.parentSelectors.map(parseSelector),
        decls: d,
        conditional: frame.conditional,
        layered: frame.layered,
        order: frame.order,
      });
    }
    return undefined;
  };

  for (const match of css.matchAll(CSS_DELIMITER)) {
    const token = match[1];
    if (token === undefined) continue;
    if (token === "(" || token === "[") depth += 1;
    else if (token === ")" || token === "]") depth = Math.max(0, depth - 1);
    else if (depth > 0) continue;
    else if (token === ";") {
      const seg = css.slice(segStart, match.index);
      const top = stack[stack.length - 1]!;
      if (top.parentSelectors !== null) top.decls.push(seg);
      else {
        const found = findInCss(seg);
        if (found !== undefined) return found;
      }
      segStart = match.index + 1;
    } else if (token === "{") {
      const prelude = css.slice(segStart, match.index);
      const found = findInCss(prelude);
      if (found !== undefined) return found;
      const top = stack[stack.length - 1]!;
      const cleaned = stripCssComments(prelude).trim();
      if (cleaned.startsWith("@")) {
        const at = /^@([a-z0-9_-]+)/i.exec(cleaned)?.[1]?.toLowerCase() ?? "";
        if (CONDITIONAL_AT_RULES.has(at) || at === "layer") {
          stack.push({
            parentSelectors: top.parentSelectors,
            allowExemptions: top.allowExemptions,
            conditional: top.conditional || at !== "layer",
            layered: top.layered || at === "layer",
            order: orderRef.next++,
            decls: [],
          });
        } else {
          stack.push({
            parentSelectors: null,
            allowExemptions: false,
            conditional: true,
            layered: top.layered,
            order: orderRef.next++,
            decls: [],
          });
        }
      } else {
        const local = splitCssTopLevel(cleaned, ",")
          .map((sel) => sel.trim())
          .filter(Boolean);
        const combined =
          top.parentSelectors === null
            ? local
            : top.parentSelectors.flatMap((p) =>
                local.map((l) => (l.includes("&") ? l.replaceAll("&", p) : `${p} ${l}`)),
              );
        stack.push({
          parentSelectors: combined.length > 0 ? combined : [""],
          allowExemptions: top.allowExemptions,
          conditional: top.conditional,
          layered: top.layered,
          order: orderRef.next++,
          decls: [],
        });
      }
      segStart = match.index + 1;
    } else if (token === "}") {
      const seg = css.slice(segStart, match.index);
      const top = stack[stack.length - 1]!;
      if (top.parentSelectors !== null) {
        if (seg.trim()) top.decls.push(seg);
      } else {
        const found = findInCss(seg);
        if (found !== undefined) return found;
      }
      if (stack.length > 1) {
        const err = flushFrame(stack.pop()!);
        if (err !== undefined) return err;
      }
      segStart = match.index + 1;
    }
  }

  const tail = css.slice(segStart);
  const top = stack[stack.length - 1]!;
  if (top.parentSelectors !== null) {
    if (tail.trim()) top.decls.push(tail);
  } else {
    const found = findInCss(tail);
    if (found !== undefined) return found;
  }
  while (stack.length > 1) {
    const err = flushFrame(stack.pop()!);
    if (err !== undefined) return err;
  }
  return undefined;
};

const parseTagAttributes = (tagAttrs: string) => {
  const attrs = new Map<string, string>();
  const styles: Array<string> = [];
  for (const [, rawName, dq, sq, uq] of tagAttrs.matchAll(TAG_ATTRIBUTE)) {
    if (!rawName) continue;
    const name = rawName.toLowerCase();
    const raw = dq ?? sq ?? uq;
    const value = raw === undefined ? "" : decodeHtmlAttribute(raw, true);
    if (!attrs.has(name)) attrs.set(name, value);
    if (name === "style" && raw !== undefined) styles.push(value);
  }
  return { attrs, styles };
};

// Fail-closed cascade comparison; ambiguous layer ordering lets a breaking declaration win.
const candidateBeats = (c: CascadeEntry, cur: CascadeEntry) => {
  const rank = (e: CascadeEntry) =>
    e.origin === "inline"
      ? e.important
        ? 5
        : 3
      : e.origin === "author"
        ? e.important
          ? 4
          : 2
        : 1;
  const rDiff = rank(c) - rank(cur);
  if (rDiff !== 0) return rDiff > 0;
  if (c.origin !== "author") return c.order >= cur.order;
  if (c.layered !== cur.layered) return c.important ? c.layered : !c.layered;
  if (c.layered && cur.layered) return c.breaking || !cur.breaking;
  const sDiff = cmpSpec(c.spec, cur.spec);
  return sDiff !== 0 ? sDiff > 0 : c.order >= cur.order;
};

const resolveProp = (entries: ReadonlyArray<CascadeEntry>) => {
  let winner: CascadeEntry | undefined;
  for (const e of entries) if (!winner || candidateBeats(e, winner)) winner = e;
  return winner?.value;
};

const isHidden = (v: string) => v === "none";
const isOutOfFlow = (v: string) => OUT_OF_FLOW_POSITIONS.has(v);
const isBoundedOverflow = (v: string) => BOUNDED_OVERFLOW.has(v);

const isSelfContained = (d: ResolvedDecls) =>
  d.display !== undefined &&
  isHidden(d.display.value) &&
  d.position !== undefined &&
  isOutOfFlow(d.position.value) &&
  d.overflowY !== undefined &&
  isBoundedOverflow(d.overflowY.value);

const isElementHiddenAndBounded = (
  el: ElementInfo,
  rules: ReadonlyArray<StyleRule>,
  trigger?: { readonly rule: StyleRule; readonly sel: ParsedSel },
) => {
  const props = [
    { pick: (d: ResolvedDecls) => d.display, safe: isHidden, list: [] as Array<CascadeEntry> },
    { pick: (d: ResolvedDecls) => d.position, safe: isOutOfFlow, list: [] as Array<CascadeEntry> },
    {
      pick: (d: ResolvedDecls) => d.overflowY,
      safe: isBoundedOverflow,
      list: [] as Array<CascadeEntry>,
    },
  ] as const;

  if (el.hasHiddenAttr) {
    props[0].list.push({
      value: "none",
      origin: "ua",
      important: false,
      layered: false,
      spec: [0, 0, 0],
      order: -1,
      breaking: false,
    });
  }
  for (const p of props) {
    const inline = el.inlineStyle ? p.pick(el.inlineStyle) : undefined;
    if (inline) {
      p.list.push({
        value: inline.value,
        origin: "inline",
        important: inline.important,
        layered: false,
        spec: [0, 0, 0],
        order: 0,
        breaking: !p.safe(inline.value),
      });
    }
  }
  for (const rule of rules) {
    for (const sel of rule.selectors) {
      if (sel.isPseudoElement) continue;
      const isTrigger = trigger?.rule === rule && trigger.sel === sel;
      for (const p of props) {
        const val = p.pick(rule.decls);
        if (!val) continue;
        const safe = p.safe(val.value);
        if (safe) {
          if (
            !isTrigger &&
            (rule.conditional ||
              !sel.exactGrant ||
              sel.neverInitial ||
              !sel.target ||
              !matchesCompound(sel.target, el))
          ) {
            continue;
          }
          p.list.push({
            value: val.value,
            origin: "author",
            important: val.important,
            layered: rule.layered,
            spec: sel.spec,
            order: rule.order,
            breaking: false,
          });
        } else if (
          !sel.neverInitial &&
          (!sel.parseable || (sel.target && matchesCompound(sel.target, el)))
        ) {
          p.list.push({
            value: val.value,
            origin: "author",
            important: val.important,
            layered: rule.layered,
            spec: sel.parseable ? sel.spec : MAX_SPEC,
            order: rule.order,
            breaking: true,
          });
        }
      }
    }
  }
  return props.every((p) => {
    const resolved = resolveProp(p.list);
    return resolved !== undefined && p.safe(resolved);
  });
};

const isSelfContainedOverridden = (
  rule: StyleRule,
  sel: ParsedSel,
  rules: ReadonlyArray<StyleRule>,
) =>
  (
    [
      [rule.decls.display!, (d: ResolvedDecls) => d.display, isHidden],
      [rule.decls.position!, (d: ResolvedDecls) => d.position, isOutOfFlow],
      [rule.decls.overflowY!, (d: ResolvedDecls) => d.overflowY, isBoundedOverflow],
    ] as const
  ).some(([selfVal, pick, safe]) => {
    const selfEntry: CascadeEntry = {
      value: selfVal.value,
      origin: "author",
      important: selfVal.important,
      layered: rule.layered,
      spec: sel.spec,
      order: rule.order,
      breaking: false,
    };
    return rules.some((other) => {
      const prop = pick(other.decls);
      if (!prop || safe(prop.value)) return false;
      return other.selectors.some((oSel) => {
        if (oSel.neverInitial || oSel.isPseudoElement) return false;
        const applies =
          !oSel.parseable ||
          !sel.parseable ||
          !sel.target ||
          oSel.raw === sel.raw ||
          (oSel.target !== undefined &&
            !oSel.hasCombinator &&
            compoundSubsumes(oSel.target, sel.target));
        return (
          applies &&
          candidateBeats(
            {
              value: prop.value,
              origin: "author",
              important: prop.important,
              layered: other.layered,
              spec: oSel.parseable ? oSel.spec : MAX_SPEC,
              order: other.order,
              breaking: true,
            },
            selfEntry,
          )
        );
      });
    });
  });

// Allow a hidden out-of-flow element with bounded vertical overflow and max-height < 100vh/vb.
const verifyBoundedViewportHeights = (html: string): string | undefined => {
  const rules: Array<StyleRule> = [];
  const elements: Array<ElementInfo> = [];
  const orderRef = { next: 0 };

  for (const [, scriptTag, script, styleTag, sheet, tagName, tagAttrs] of html.matchAll(
    HTML_CSS_SOURCE,
  )) {
    if (script !== undefined) {
      const found = findInStyleAttributes(scriptTag ?? "") ?? findInScript(script);
      if (found !== undefined) return found;
    } else if (sheet !== undefined) {
      const styleTagFound = findInStyleAttributes(styleTag ?? "");
      if (styleTagFound !== undefined) return styleTagFound;
      const media =
        parseTagAttributes(styleTag ?? "")
          .attrs.get("media")
          ?.trim()
          .toLowerCase() ?? "";
      const err = parseStylesheet(sheet, media.length > 0 && media !== "all", orderRef, rules);
      if (err !== undefined) return err;
    } else if (tagName !== undefined) {
      const { attrs, styles } = parseTagAttributes(tagAttrs ?? "");
      let inlineStyle: ResolvedDecls | undefined;
      for (let idx = 0; idx < styles.length; idx += 1) {
        const parsed = parseDeclarations(splitCssTopLevel(styles[idx]!, ";"), idx === 0);
        if (!parsed.ok) return parsed.found;
        if (idx === 0) inlineStyle = parsed.resolved;
      }
      const hiddenAttr = attrs.get("hidden");
      elements.push({
        tag: tagName.toLowerCase(),
        id: attrs.get("id"),
        classes: new Set((attrs.get("class") ?? "").split(/\s+/).filter(Boolean)),
        attrs,
        hasHiddenAttr: hiddenAttr !== undefined && hiddenAttr.toLowerCase() !== "until-found",
        inlineStyle,
      });
    }
  }

  for (const el of elements) {
    const found = el.inlineStyle?.boundedMaxHeight;
    if (found !== undefined && !isElementHiddenAndBounded(el, rules)) return found;
  }

  for (const rule of rules) {
    const found = rule.decls.boundedMaxHeight;
    if (found === undefined) continue;
    const self = isSelfContained(rule.decls);
    for (const sel of rule.selectors) {
      if (sel.isPseudoElement) return found;
      if (!sel.parseable) {
        if (
          !self ||
          isSelfContainedOverridden(rule, sel, rules) ||
          elements.some(
            (el) =>
              el.inlineStyle !== undefined &&
              ((el.inlineStyle.display && !isHidden(el.inlineStyle.display.value)) ||
                (el.inlineStyle.position && !isOutOfFlow(el.inlineStyle.position.value)) ||
                (el.inlineStyle.overflowY && !isBoundedOverflow(el.inlineStyle.overflowY.value))),
          )
        ) {
          return found;
        }
        continue;
      }
      if (sel.neverInitial) {
        if (!self) return found;
        continue;
      }
      const matched = sel.target ? elements.filter((el) => matchesCompound(sel.target!, el)) : [];
      if (matched.length === 0) {
        if (!self || isSelfContainedOverridden(rule, sel, rules)) return found;
        continue;
      }
      if (matched.some((el) => !isElementHiddenAndBounded(el, rules, { rule, sel }))) return found;
    }
  }
  return undefined;
};

const rejectViewportHeight = (html: string) => {
  let hasCssCandidate = false;
  for (const [, scriptTag, script, styleTag, sheet, tagName, tagAttrs] of html.matchAll(
    HTML_CSS_SOURCE,
  )) {
    if (script !== undefined) {
      const found = findInStyleAttributes(scriptTag ?? "") ?? findInScript(script);
      if (found !== undefined) return Effect.fail(new HtmlRenderViewportHeightError({ found }));
    } else if (sheet !== undefined) {
      const styleTagFound = findInStyleAttributes(styleTag ?? "");
      if (styleTagFound !== undefined) {
        return Effect.fail(new HtmlRenderViewportHeightError({ found: styleTagFound }));
      }
      if (!hasCssCandidate && findInCss(sheet) !== undefined) hasCssCandidate = true;
    } else if (tagName !== undefined && !hasCssCandidate) {
      if (findInStyleAttributes(tagAttrs ?? "") !== undefined) hasCssCandidate = true;
    }
  }
  if (!hasCssCandidate) return Effect.void;
  const found = verifyBoundedViewportHeights(html);
  return found === undefined
    ? Effect.void
    : Effect.fail(new HtmlRenderViewportHeightError({ found }));
};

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
  | HtmlRenderLocalImagesDeniedError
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
    /** `localImages`: whether the caller may have local image files read for it. */
    readonly prepare: (
      html: string,
      localImages: boolean,
    ) => Effect.Effect<string, HtmlRenderPrepareError>;
    readonly publish: (
      input: HtmlRenderSource & {
        readonly threadId: ThreadId;
        readonly title: string;
        readonly height: number;
        readonly localImages: boolean;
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
        readonly localImages: boolean;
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
  String.raw`<!--(?:-?>|[\s\S]*?(?:--!?>|$))|(<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)(?=[\s/>])${HTML_TAG_END})[\s\S]*?(?:</\2(?=[\s/>])${HTML_TAG_END}|$)|<plaintext(?=[\s/>])[\s\S]*$|<[a-z!/]${HTML_TAG_END}`,
  "gi",
);
const isStartTag = (source: string) => /^<(?!plaintext(?=[\s/>]))[a-z]/i.test(source);
const HTML_TAG_ATTR = /([^\s"'<>/=]+)(?:\s*=\s*("[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*))?/g;
const PLAIN_TEXT_ATTR = /^(?:title|alt|placeholder|aria-label|aria-description)$/i;
const blank = (source: string) => source.replace(/[^\r\n]+/g, (run) => " ".repeat(run.length));
const blankPlainTextAttrs = (tag: string) =>
  tag.replace(HTML_TAG_ATTR, (attr, name: string, value: string | undefined) =>
    value && PLAIN_TEXT_ATTR.test(name) ? attr.slice(0, -value.length) + blank(value) : attr,
  );

// A path in text content or a text attribute like `title` is visible text, never an image reference.
const findLocalImages = (html: string) => {
  const contexts = html.matchAll(HTML_COMMENT_CONTEXT);
  let context = contexts.next().value;
  return Array.from(
    // Blank comments and text attribute values without shifting offsets; keep everything else.
    html
      .replace(HTML_COMMENT_CONTEXT, (source, openTag: string | undefined) =>
        source.startsWith("<!--")
          ? blank(source)
          : openTag
            ? blankPlainTextAttrs(openTag) + source.slice(openTag.length)
            : isStartTag(source)
              ? blankPlainTextAttrs(source)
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
    const [source, , rawText] = context;
    const path =
      !rawText && isStartTag(source) && end <= context.index + source.length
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

const inlineLocalImages = Effect.fn("HtmlRender.inlineLocalImages")(function* (
  html: string,
  localImages: boolean,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const references = findLocalImages(html);
  // Decided on the exact references read below, before any file is touched.
  if (!localImages && references.length > 0) {
    return yield* new HtmlRenderLocalImagesDeniedError({
      paths: [...new Set(references.map((reference) => reference.path))],
    });
  }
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
  const inline = (html: string, localImages: boolean) =>
    inlineLocalImages(injectHtmlRenderBootstrap(html), localImages).pipe(
      Effect.provideContext(services),
    );

  const prepare = Effect.fn("HtmlRender.prepare")(function* (html: string, localImages: boolean) {
    yield* rejectViewportHeight(html);
    const inlined = yield* inline(html, localImages);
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
      readonly localImages: boolean;
    },
  ) {
    const source = yield* readSource(input);
    const html = yield* prepare(source, input.localImages);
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
      readonly localImages: boolean;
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
    const inlined = yield* inline(source, input.localImages);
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
