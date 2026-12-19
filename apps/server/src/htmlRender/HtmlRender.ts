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
import * as Predicate from "effect/Predicate";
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
// Round up, so a size just over a limit never reads as the limit itself.
const formatMib = (bytes: number) => `${(Math.ceil((bytes * 10) / MIB) / 10).toFixed(1)} MiB`;

export class HtmlRenderFileError extends Schema.TaggedError<HtmlRenderFileError>()(
  "HtmlRenderFileError",
  { path: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `${this.path} is not a readable HTML document. Pass an absolute path to a regular .html file that starts with <!doctype html> or <html>, or pass html instead.`;
  }
}

export class HtmlRenderFileNotFoundError extends Schema.TaggedError<HtmlRenderFileNotFoundError>()(
  "HtmlRenderFileNotFoundError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `${this.path} does not exist. Write the file first or fix the path, or pass html instead.`;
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
  String.raw`<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<\/template(?=[\s>])[^>]*>|<script(?=[\s/>])(${TAG_BODY})(?:>|$)([\s\S]*?)(?:<\/script\s*>|$)|<style(?=[\s/>])(${TAG_BODY})(?:>|$)([\s\S]*?)(?:<\/style\s*>|$)|<([a-z][^\s/>]*)(${TAG_BODY})`,
  "gi",
);
// Inside a tag, skip other attributes' quoted values, such as a title that mentions style=.
// A quote opens a value only right after `=`; an unquoted value such as `it's` or `a="b` runs to a space.
const TAG_STYLE =
  /\sstyle\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]+))|=\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)/gi;
// Preserve quotes, `<`, and non-ASCII whitespace in attribute names per HTML5 tokenization.
const TAG_ATTRIBUTE =
  /([^\t\n\f\r />=]+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\t\n\f\r >]*)))?|=[\t\n\f\r ]*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\t\n\f\r >]*)/g;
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
const BOUNDED_MAX_HEIGHT = /^(\+?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)[sld]?vh$/i;
const OVERFLOW_KEYWORD =
  /^(?:visible|hidden|clip|scroll|auto|overlay|initial|inherit|unset|revert|revert-layer)$/;
const BOUNDED_OVERFLOW = /^(?:auto|scroll|hidden|clip)$/;
const OUT_OF_FLOW = /^(?:absolute|fixed)$/;
const CONDITIONAL_AT = /^(?:media|supports|container|scope)$/;
const INTERACTIVE_PSEUDO = /^:(?:hover|active|popover-open|modal|fullscreen)$/i;
const MAX_VIEWPORT_GUARD_CHECKS = 50_000;
const PSEUDO_ELEMENT = /^(?:::|:(?:before|after|first-line|first-letter)$)/i;
const SIMPLE_SEL_TOKEN =
  /^(?:([a-z][a-z0-9-]*)|\*|#([a-z0-9_-]+)|\.([a-z0-9_-]+)|\[([a-z0-9_-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s\]"'=<>`]+)))?\]|(::?[a-z0-9_-]+(?:\([^()]*\))?))/i;

type PropVal = { readonly value: string; readonly important: boolean };
type ResolvedDecls = {
  readonly display: PropVal | undefined;
  readonly position: PropVal | undefined;
  readonly overflowY: PropVal | undefined;
  readonly boundedMaxHeight: string | undefined;
};
type CompoundSel = {
  readonly tag: string | undefined;
  readonly id: string | undefined;
  readonly classes: ReadonlyArray<string>;
  readonly attrs: ReadonlyArray<{ readonly name: string; readonly value: string | undefined }>;
};
type ParsedSel = {
  readonly exact: boolean;
  readonly isPseudoElement: boolean;
  readonly neverInitial: boolean;
  readonly target: CompoundSel | undefined;
};
type StyleRule = { readonly selectors: ReadonlyArray<ParsedSel>; readonly decls: ResolvedDecls };
type ElementInfo = {
  readonly tag: string;
  readonly id: string | undefined;
  readonly classes: ReadonlySet<string>;
  readonly attrs: ReadonlyMap<string, string>;
  readonly hasHiddenAttr: boolean;
  readonly inlineStyle: ResolvedDecls | undefined;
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
    let colon = -1;
    let depth = 0;
    for (const match of raw.matchAll(CSS_DELIMITER)) {
      const token = match[1];
      if (token === "(" || token === "[") depth += 1;
      else if (token === ")" || token === "]") depth = Math.max(0, depth - 1);
      else if (depth === 0 && token === ":") {
        colon = match.index;
        break;
      }
    }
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
      const numMatch = BOUNDED_MAX_HEIGHT.exec(val);
      const amount = numMatch ? Number(numMatch[1]) : Number.NaN;
      if (
        allowExemptions &&
        prop === "max-height" &&
        !val.includes("!") &&
        Number.isFinite(amount) &&
        amount >= 0 &&
        amount < 100
      ) {
        boundedMaxHeight ??= valFound;
      } else {
        return { ok: false, found: valFound };
      }
    }

    if (!val) continue;
    if (val.includes("!")) {
      if (
        prop.includes("\\") ||
        prop === "all" ||
        prop === "display" ||
        prop === "position" ||
        prop === "overflow" ||
        prop === "overflow-y"
      ) {
        display = applyDecl(display, "__reset__", true);
        position = applyDecl(position, "__reset__", true);
        overflowY = applyDecl(overflowY, "__reset__", true);
      }
      continue;
    }
    const lower = val.toLowerCase().replace(/\s+/g, " ");
    if (prop.includes("\\") || prop === "all") {
      display = applyDecl(display, "__reset__", important);
      position = applyDecl(position, "__reset__", important);
      overflowY = applyDecl(overflowY, "__reset__", important);
    } else if (prop === "display") {
      display = applyDecl(display, lower, important);
    } else if (prop === "position") {
      position = applyDecl(position, lower, important);
    } else if (prop === "overflow") {
      const tokens = lower.split(" ");
      if (tokens.length <= 2 && tokens.every((t) => OVERFLOW_KEYWORD.test(t))) {
        overflowY = applyDecl(overflowY, tokens[tokens.length - 1]!, important);
      } else if (/\b(?:var|env)\(/i.test(lower)) {
        overflowY = applyDecl(overflowY, "__dynamic__", important);
      }
    } else if (prop === "overflow-y") {
      if (OVERFLOW_KEYWORD.test(lower)) overflowY = applyDecl(overflowY, lower, important);
      else if (/\b(?:var|env)\(/i.test(lower)) {
        overflowY = applyDecl(overflowY, "__dynamic__", important);
      }
    } else if (
      (prop === "overflow-block" || prop === "overflow-inline") &&
      !BOUNDED_OVERFLOW.test(lower)
    ) {
      overflowY = applyDecl(overflowY, "__reset__", important);
    }
  }
  return { ok: true, resolved: { display, position, overflowY, boundedMaxHeight } };
};

const parseCompound = (raw: string) => {
  const s = raw.trim();
  let tag: string | undefined;
  let id: string | undefined;
  const classes: Array<string> = [];
  const attrs: Array<{ readonly name: string; readonly value: string | undefined }> = [];
  let neverInitial = false;
  let exact = true;
  let isPseudoElement = false;
  let i = 0;

  while (i < s.length) {
    const m = SIMPLE_SEL_TOKEN.exec(s.slice(i));
    if (!m || (m[1] !== undefined && i > 0)) {
      return { exact: false, isPseudoElement, neverInitial };
    }
    if (m[1] !== undefined) tag = m[1].toLowerCase();
    else if (m[2] !== undefined) {
      if (id !== undefined && id !== m[2]) neverInitial = true;
      id = m[2];
    } else if (m[3] !== undefined) classes.push(m[3]);
    else if (m[4] !== undefined)
      attrs.push({ name: m[4].toLowerCase(), value: m[5] ?? m[6] ?? m[7] });
    else if (m[8] !== undefined) {
      if (PSEUDO_ELEMENT.test(m[8])) {
        isPseudoElement = true;
        exact = false;
      } else if (/^:(?:is|where)\(/i.test(m[8])) {
        return { exact: false, isPseudoElement, neverInitial };
      } else if (INTERACTIVE_PSEUDO.test(m[8])) {
        neverInitial = true;
      } else {
        exact = false;
      }
    }
    i += m[0].length;
  }
  if (!s) return { exact: false, isPseudoElement, neverInitial };
  return { exact, isPseudoElement, neverInitial, compound: { tag, id, classes, attrs } };
};

const parseSelector = (raw: string): ParsedSel => {
  const trimmed = raw.trim();
  const parts: Array<string> = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === '"' || ch === "'") {
      while (++i < trimmed.length && trimmed[i] !== ch) if (trimmed[i] === "\\") i += 1;
    } else if (ch === "(" || ch === "[") depth += 1;
    else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    else if (depth === 0 && /[\s>+~]/.test(ch)) {
      const seg = trimmed.slice(start, i).trim();
      if (seg) parts.push(seg);
      while (i + 1 < trimmed.length && /[\s>+~]/.test(trimmed[i + 1]!)) i += 1;
      start = i + 1;
    }
  }
  const tail = trimmed.slice(start).trim();
  if (tail) parts.push(tail);

  let neverInitial = false;
  let isPseudoElement = false;
  let exact = parts.length > 0;
  let target: CompoundSel | undefined;
  for (let idx = 0; idx < parts.length; idx += 1) {
    const p = parseCompound(parts[idx]!);
    if (p.neverInitial) neverInitial = true;
    if (p.isPseudoElement) isPseudoElement = true;
    if (!p.exact) exact = false;
    if (!p.compound) {
      target = undefined;
      exact = false;
      break;
    }
    if (idx === parts.length - 1) target = p.compound;
  }
  return {
    exact: exact && !isPseudoElement,
    isPseudoElement,
    neverInitial,
    target,
  };
};

// Compare attribute values case-insensitively so HTML case-insensitive attributes (e.g. `type`) fail closed.
const matchesCompound = (c: CompoundSel, el: ElementInfo) =>
  (c.tag === undefined || c.tag === el.tag) &&
  (c.id === undefined || c.id === el.id) &&
  c.classes.every((cls) => el.classes.has(cls)) &&
  c.attrs.every(
    (a) =>
      el.attrs.has(a.name) &&
      (a.value === undefined || el.attrs.get(a.name)!.toLowerCase() === a.value.toLowerCase()),
  );

const compoundSubsumes = (broader: CompoundSel, narrower: CompoundSel) =>
  (broader.tag === undefined || broader.tag === narrower.tag) &&
  (broader.id === undefined || broader.id === narrower.id) &&
  broader.classes.every((cls) => narrower.classes.includes(cls)) &&
  broader.attrs.every((a) =>
    narrower.attrs.some(
      (n) =>
        n.name === a.name &&
        (a.value === undefined || n.value?.toLowerCase() === a.value.toLowerCase()),
    ),
  );

const parseStylesheet = (
  css: string,
  rules: Array<StyleRule>,
  state: { hasExternalStylesheet: boolean },
): string | undefined => {
  type Frame = {
    readonly selectors: ReadonlyArray<string> | null;
    readonly allowExemptions: boolean;
    readonly decls: Array<string>;
  };
  const stack: Array<Frame> = [{ selectors: null, allowExemptions: true, decls: [] }];
  let segStart = 0;
  let depth = 0;

  const pushSegment = (seg: string) => {
    const top = stack[stack.length - 1]!;
    if (top.selectors !== null) {
      if (seg.trim()) top.decls.push(seg);
      return undefined;
    }
    const cleanedTop = stripCssComments(seg).replace(/^(?:<!--|-->|\s)+/, "");
    if (/^@(?:import(?![\w-])|[^\s;{(]*\\)/i.test(cleanedTop)) {
      state.hasExternalStylesheet = true;
    }
    return findInCss(seg);
  };

  const flushFrame = (frame: Frame) => {
    if (frame.selectors === null || frame.decls.length === 0) return undefined;
    const parsed = parseDeclarations(frame.decls, frame.allowExemptions);
    if (!parsed.ok) return parsed.found;
    const d = parsed.resolved;
    if (d.boundedMaxHeight || d.display || d.position || d.overflowY) {
      rules.push({ selectors: frame.selectors.map(parseSelector), decls: d });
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
      const found = pushSegment(css.slice(segStart, match.index));
      if (found !== undefined) return found;
      segStart = match.index + 1;
    } else if (token === "{") {
      const prelude = css.slice(segStart, match.index);
      const found = findInCss(prelude);
      if (found !== undefined) return found;
      const top = stack[stack.length - 1]!;
      const cleaned = stripCssComments(prelude).trim();
      if (cleaned.startsWith("@")) {
        const at = /^@([a-z0-9_-]+)/i.exec(cleaned)?.[1]?.toLowerCase() ?? "";
        const container = CONDITIONAL_AT.test(at) || at === "layer";
        stack.push({
          selectors: container ? top.selectors : null,
          allowExemptions:
            container && top.allowExemptions && at !== "layer" && top.selectors === null,
          decls: [],
        });
      } else if (top.selectors !== null) {
        // Avoid nested selector expansion: disallow exemptions and treat nested overrides as wildcards.
        stack.push({ selectors: [""], allowExemptions: false, decls: [] });
      } else {
        const local = splitCssTopLevel(cleaned, ",")
          .map((sel) => sel.trim())
          .filter(Boolean);
        stack.push({
          selectors: local.length > 0 ? local : [""],
          allowExemptions: top.allowExemptions,
          decls: [],
        });
      }
      segStart = match.index + 1;
    } else if (token === "}") {
      const found = pushSegment(css.slice(segStart, match.index));
      if (found !== undefined) return found;
      if (stack.length > 1) {
        const err = flushFrame(stack.pop()!);
        if (err !== undefined) return err;
      }
      segStart = match.index + 1;
    }
  }

  const tailErr = pushSegment(css.slice(segStart));
  if (tailErr !== undefined) return tailErr;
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
    if (name === "style") styles.push(value);
  }
  return { attrs, styles };
};

const isHidden = (v: string) => v === "none";
const isOutOfFlow = (v: string) => OUT_OF_FLOW.test(v);
const isBoundedOverflow = (v: string) => BOUNDED_OVERFLOW.test(v);

type BreakerKey = "display" | "position" | "overflowY";
type Breaker = { readonly sel: ParsedSel; readonly important: boolean };

// Allow only a narrowly proven hidden out-of-flow container with bounded vertical overflow and max-height < 100vh.
// Inert <template> and non-CSS <style type=...> blocks are excluded from active rules and cannot grant exemptions.
const verifyBoundedViewportHeights = (html: string): string | undefined => {
  const rules: Array<StyleRule> = [];
  const elements: Array<ElementInfo> = [];
  const state = { hasExternalStylesheet: false };
  let templateDepth = 0;

  for (const [full, scriptTag, script, styleTag, sheet, tagName, tagAttrs] of html.matchAll(
    HTML_CSS_SOURCE,
  )) {
    if (/^<\/template/i.test(full)) {
      if (templateDepth > 0) templateDepth -= 1;
      continue;
    }
    if (script !== undefined) {
      const found = findInStyleAttributes(scriptTag ?? "") ?? findInScript(script);
      if (found !== undefined) return found;
    } else if (sheet !== undefined) {
      const styleTagFound = findInStyleAttributes(styleTag ?? "");
      if (styleTagFound !== undefined) return styleTagFound;
      const type =
        parseTagAttributes(styleTag ?? "")
          .attrs.get("type")
          ?.trim()
          .toLowerCase() ?? "";
      const activeStyle = templateDepth === 0 && (type === "" || type === "text/css");
      if (!activeStyle) {
        const found = findInCss(sheet);
        if (found !== undefined) return found;
      } else {
        const err = parseStylesheet(sheet, rules, state);
        if (err !== undefined) return err;
      }
    } else if (tagName !== undefined) {
      const lowerTag = tagName.toLowerCase();
      const { attrs, styles } = parseTagAttributes(tagAttrs ?? "");
      let inlineStyle: ResolvedDecls | undefined;
      for (let idx = 0; idx < styles.length; idx += 1) {
        const parsed = parseDeclarations(
          splitCssTopLevel(styles[idx]!, ";"),
          idx === 0 && templateDepth === 0,
        );
        if (!parsed.ok) return parsed.found;
        if (idx === 0) inlineStyle = parsed.resolved;
      }
      if (lowerTag === "template") {
        templateDepth += 1;
        continue;
      }
      if (templateDepth > 0) continue;
      if (
        lowerTag === "link" &&
        (attrs.get("rel") ?? "")
          .toLowerCase()
          .split(/[\t\n\f\r ]+/)
          .includes("stylesheet")
      ) {
        state.hasExternalStylesheet = true;
      }
      const hiddenAttr = attrs.get("hidden");
      elements.push({
        tag: lowerTag,
        id: attrs.get("id"),
        classes: new Set((attrs.get("class") ?? "").split(/[\t\n\f\r ]+/).filter(Boolean)),
        attrs,
        hasHiddenAttr: hiddenAttr !== undefined && hiddenAttr.toLowerCase() !== "until-found",
        inlineStyle,
      });
    }
  }

  // External stylesheets cannot be inspected statically, so fail closed on any viewport-height exemption.
  if (state.hasExternalStylesheet) {
    const inlineFound = elements.find((el) => el.inlineStyle?.boundedMaxHeight !== undefined)
      ?.inlineStyle?.boundedMaxHeight;
    if (inlineFound !== undefined) return inlineFound;
    const ruleFound = rules.find((rule) => rule.decls.boundedMaxHeight !== undefined)?.decls
      .boundedMaxHeight;
    if (ruleFound !== undefined) return ruleFound;
    return undefined;
  }

  const collectBreakers = (
    pick: (d: ResolvedDecls) => PropVal | undefined,
    safe: (v: string) => boolean,
  ): ReadonlyArray<Breaker> =>
    rules.flatMap((rule) => {
      const prop = pick(rule.decls);
      if (!prop || safe(prop.value)) return [];
      return rule.selectors
        .filter((sel) => !sel.neverInitial && !sel.isPseudoElement)
        .map((sel) => ({ sel, important: prop.important }));
    });
  const breakers: Record<BreakerKey, ReadonlyArray<Breaker>> = {
    display: collectBreakers((d) => d.display, isHidden),
    position: collectBreakers((d) => d.position, isOutOfFlow),
    overflowY: collectBreakers((d) => d.overflowY, isBoundedOverflow),
  };

  let budget = 0;
  const overBudget = () => ++budget > MAX_VIEWPORT_GUARD_CHECKS;
  const breakerCache = new Map<ElementInfo, Map<string, boolean>>();

  const elementBroken = (el: ElementInfo, key: BreakerKey, importantOnly: boolean): boolean => {
    const cacheKey = importantOnly ? `${key}!` : key;
    let perEl = breakerCache.get(el);
    const cached = perEl?.get(cacheKey);
    if (cached !== undefined) return cached;
    let broken = false;
    for (const breaker of breakers[key]) {
      if (overBudget()) return true;
      if (importantOnly && !breaker.important) continue;
      if (!breaker.sel.target || matchesCompound(breaker.sel.target, el)) {
        broken = true;
        break;
      }
    }
    if (!perEl) {
      perEl = new Map();
      breakerCache.set(el, perEl);
    }
    perEl.set(cacheKey, broken);
    return broken;
  };

  const inlineBroken = (el: ElementInfo, prop: PropVal | undefined, key: BreakerKey) => {
    if (prop?.important) return false;
    return elementBroken(el, key, prop !== undefined);
  };

  const isLocallyHidden = (el: ElementInfo) => {
    const inlineDisp = el.inlineStyle?.display;
    const byInline = inlineDisp !== undefined && isHidden(inlineDisp.value);
    const byAttr = el.hasHiddenAttr && inlineDisp === undefined;
    return (byInline || byAttr) && !inlineBroken(el, byInline ? inlineDisp : undefined, "display");
  };

  for (const el of elements) {
    const inline = el.inlineStyle;
    const found = inline?.boundedMaxHeight;
    if (!inline || found === undefined) continue;
    if (
      !isLocallyHidden(el) ||
      !inline.position ||
      !isOutOfFlow(inline.position.value) ||
      !inline.overflowY ||
      !isBoundedOverflow(inline.overflowY.value) ||
      inlineBroken(el, inline.position, "position") ||
      inlineBroken(el, inline.overflowY, "overflowY")
    ) {
      return found;
    }
  }

  for (const rule of rules) {
    const found = rule.decls.boundedMaxHeight;
    if (found === undefined) continue;
    const selfHidden = rule.decls.display !== undefined && isHidden(rule.decls.display.value);
    if (
      (rule.decls.display !== undefined && !selfHidden) ||
      !rule.decls.position ||
      !isOutOfFlow(rule.decls.position.value) ||
      !rule.decls.overflowY ||
      !isBoundedOverflow(rule.decls.overflowY.value)
    ) {
      return found;
    }
    const checks: ReadonlyArray<
      readonly [BreakerKey, (d: ResolvedDecls) => PropVal | undefined, (v: string) => boolean]
    > = [
      ...(selfHidden ? ([["display", (d: ResolvedDecls) => d.display, isHidden]] as const) : []),
      ["position", (d: ResolvedDecls) => d.position, isOutOfFlow] as const,
      ["overflowY", (d: ResolvedDecls) => d.overflowY, isBoundedOverflow] as const,
    ];

    for (const sel of rule.selectors) {
      if (!sel.exact || sel.neverInitial || !sel.target) return found;
      const matched: Array<ElementInfo> = [];
      for (const el of elements) {
        if (overBudget()) return found;
        if (matchesCompound(sel.target, el)) matched.push(el);
      }
      if (matched.length === 0) {
        if (!selfHidden) return found;
        for (const [key] of checks) {
          for (const breaker of breakers[key]) {
            if (overBudget()) return found;
            if (!breaker.sel.target || compoundSubsumes(breaker.sel.target, sel.target)) {
              return found;
            }
          }
        }
        continue;
      }
      for (const el of matched) {
        if (!selfHidden && !isLocallyHidden(el)) return found;
        const broken = checks.some(([key, pick, safe]) => {
          const inlineProp = el.inlineStyle ? pick(el.inlineStyle) : undefined;
          if (inlineProp) {
            return safe(inlineProp.value) ? inlineBroken(el, inlineProp, key) : true;
          }
          return elementBroken(el, key, false);
        });
        if (broken) return found;
      }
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
      | HtmlRenderFileNotFoundError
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
      | HtmlRenderFileNotFoundError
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
const ABSOLUTE_PATH = String.raw`(?:file:\/\/(?=\/(?![\\/]))|file:\/\/\/(?=[a-z]:[\\/]))?(?:/(?![\\/])|[a-z]:[\\/])`;
const LOCAL_IMAGE_PATTERN = new RegExp(
  String.raw`(["'\x60])(${ABSOLUTE_PATH}(?:(?!\1)[^\r\n]){0,2048}?\.(?:${IMAGE_EXTENSIONS}))(?:(?<=\.svg)#(?:(?!\1)[^\r\n]){0,2048})?\1` +
    String.raw`|url\(\s*(${ABSOLUTE_PATH}[^\r\n"'\x60()]{0,2048}?\.(?:${IMAGE_EXTENSIONS}))(?:(?<=\.svg)#[^\s"'\x60()]{0,2048})?\s*\)`,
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
const filePathFor = (reference: string) => {
  const local = /^file:\/\/\/[a-z]:[\\/]/i.test(reference)
    ? reference.slice("file:///".length)
    : /^file:\/\/\/(?![\\/])/i.test(reference)
      ? reference.slice("file://".length)
      : reference;
  return /^[a-z]:/i.test(local) ? local.replaceAll("\\\\", "\\") : local;
};

// Try the literal path first so raw filesystem strings keep working, then percent-decode URL paths.
const filePathCandidatesFor = (reference: string) => {
  const literal = filePathFor(reference);
  if (/^file:/i.test(literal)) return [];
  const decoded = safeDecodeURIComponent(literal);
  return [literal, ...(decoded !== literal ? [decoded] : [])].filter(
    (candidate) => !candidate.includes("\0") && !isNetworkPath(candidate),
  );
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
    const [primary, fallback] = filePathCandidatesFor(filePath).filter((candidate) =>
      path.isAbsolute(candidate),
    );
    if (primary === undefined) return yield* unreadable;
    // Check the resolved file, so a symlink named .html cannot reach another file.
    const realPath = yield* fileSystem.realPath(primary).pipe(
      Effect.catchIf(
        (cause) =>
          fallback !== undefined &&
          (cause.reason._tag === "NotFound" ||
            (cause.reason._tag === "Unknown" &&
              Predicate.hasProperty(cause.reason.cause, "code") &&
              cause.reason.cause.code === "ENAMETOOLONG")),
        () => fileSystem.realPath(fallback!),
      ),
      Effect.mapError((cause) =>
        cause.reason._tag === "NotFound"
          ? new HtmlRenderFileNotFoundError({ path: filePath, cause })
          : new HtmlRenderFileError({ path: filePath, cause }),
      ),
    );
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
