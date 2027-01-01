import { parser as markdown, Table, TaskList } from "@lezer/markdown";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Nodes } from "mdast";
import { parse, preprocess } from "micromark";
import { subtokenize } from "micromark-util-subtokenize";
import type {
  Code,
  Construct,
  Effects,
  Event,
  Extension,
  State,
  TokenizeContext,
} from "micromark-util-types";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { hostedAppUrl } from "./connectAuth.ts";
import {
  decodeMarkdownString,
  SCRIPT_PUNCTUATION,
  UNFINISHED_DRIVE_PATH,
} from "./markdownLinks.ts";
import { scanRawHtmlAnchors } from "./markdownRawHtmlAnchors.ts";
import { remarkKeepWindowsPaths } from "./markdownWindowsPaths.ts";
import { parseUrl } from "./url.ts";

export const THREAD_LINK_PROTOCOL = "t3-thread";
const V1_PREFIX = `${THREAD_LINK_PROTOCOL}://v1/`;
const V2_PREFIX = `${THREAD_LINK_PROTOCOL}://v2/`;
const HOSTED_SEGMENT = "[A-Za-z0-9_%-]+(?:\\.+[A-Za-z0-9_%-]+)*";
// GFM autolinks drop these after a URL, so a `?` followed only by them ends a sentence.
const TRAILING_PUNCTUATION = String.raw`[?!.,:;*_~'")]`;
// A redirect target belongs to the surrounding URL. Do not shorten an unrecognized URL
// to a thread ID just because its first characters match one.
const BARE_START = /(?<![A-Za-z0-9%/?#=&@+<\\-])(?<![\]/?#=&\\]\()/y;
const BARE_END = String.raw`(?!(?:\\?${TRAILING_PUNCTUATION}|&[A-Za-z]+;)*(?:[\w%/#+=@$(-]|\\(?!${TRAILING_PUNCTUATION})|&(?![A-Za-z]+;)))`;
// Custom IDs can contain colons and thread IDs can span path segments. Keep sentence punctuation out.
const CUSTOM_SEGMENT = "[A-Za-z0-9_%-]+(?:[.:]+[A-Za-z0-9_%-]+)*";
const CUSTOM_LINK = String.raw`${THREAD_LINK_PROTOCOL}://(?:v1/|v2/${CUSTOM_SEGMENT}/)${CUSTOM_SEGMENT}(?:/${CUSTOM_SEGMENT})*`;
const WHOLE_CUSTOM_LINK = new RegExp(`^${CUSTOM_LINK}$`);
const BARE_CUSTOM_LINK = new RegExp(`${BARE_START.source}${CUSTOM_LINK}${BARE_END}`, "g");

const hostedPrefix = () => {
  const origin = hostedAppUrl();
  return origin === undefined ? undefined : `${origin}/threads/`;
};

const startsHostedLink = (source: string, offset: number) => {
  const prefix = hostedPrefix();
  return prefix !== undefined && source.startsWith(prefix, offset);
};

function compileHostedPatterns(prefix: string | undefined) {
  // Without a hosted app nothing is a hosted link, so its alternative never matches.
  const hostedLink =
    prefix === undefined
      ? "(?!)"
      : `${prefix.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}${HOSTED_SEGMENT}/${HOSTED_SEGMENT}`;
  return {
    prefix,
    autolink: new RegExp(`^${hostedLink}${BARE_END}`),
    bareLink: new RegExp(`${BARE_START.source}(?:${hostedLink}|${CUSTOM_LINK})${BARE_END}`, "g"),
  };
}

let compiledHostedPatterns: ReturnType<typeof compileHostedPatterns> | undefined;

function hostedPatterns() {
  const prefix = hostedPrefix();
  if (compiledHostedPatterns === undefined || compiledHostedPatterns.prefix !== prefix) {
    compiledHostedPatterns = compileHostedPatterns(prefix);
  }
  return compiledHostedPatterns;
}

/** Plain text nodes only. Markdown source goes through replaceThreadLinks to skip code and links. */
export function bareThreadLinkMatches(text: string) {
  return text.matchAll(BARE_CUSTOM_LINK);
}

/** Words omits positions on emphasis. Escape only underscores in parsed bare destinations. */
export function bareThreadLinkUnderscores(markdown: string) {
  if (!markdown.includes(`${THREAD_LINK_PROTOCOL}://`) || !markdown.includes("_")) return;
  const offsets = new Set<number>();
  for (const { start, end } of readThreadLinks(markdown).spans) {
    if (!markdown.startsWith(`${THREAD_LINK_PROTOCOL}://`, start)) continue;
    for (let i = start; i < end; i++) if (markdown[i] === "_") offsets.add(i);
  }
  return offsets.size ? offsets : undefined;
}

const decodeThreadId = Schema.decodeUnknownOption(ThreadId);
const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);

/** A v1 link names no environment; the message's own, or a unique match, stands in. */
export interface ThreadLink {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId;
  readonly hosted?: boolean;
}

// Escapes even URL-safe punctuation, so a sentence's closing period never reads as part of an id.
const hostedSegment = (id: string) =>
  encodeURIComponent(id).replace(
    /[.!~*'()]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/**
 * Opens the thread from anywhere: the hosted app offers the desktop app, the mobile app, or itself.
 * Without a hosted app, a v2 link, which any client reading that environment opens.
 */
export function hostedThreadLink(ref: ScopedThreadRef, origin = hostedAppUrl()): string {
  if (origin === undefined) return environmentThreadLink(ref);
  const path = `/threads/${hostedSegment(ref.environmentId)}/${hostedSegment(ref.threadId)}`;
  return new URL(path, origin).toString();
}

const HOSTED_PATH = new RegExp(`^(${HOSTED_SEGMENT})/(${HOSTED_SEGMENT})$`);

function parseHostedThreadLinkPath(path: string): ThreadLink | null {
  const match = HOSTED_PATH.exec(path);
  if (!match) return null;
  try {
    const environmentId = Option.getOrNull(decodeEnvironmentId(decodeURIComponent(match[1]!)));
    const threadId = Option.getOrNull(decodeThreadId(decodeURIComponent(match[2]!)));
    return environmentId === null || threadId === null
      ? null
      : { environmentId, threadId, hosted: true };
  } catch {
    return null;
  }
}

// First path segments the web app or its server serve as something other than `/$env/$thread`.
const NON_THREAD_SEGMENTS = new Set([
  "api",
  "assets",
  "attachments",
  "draft",
  "mcp",
  "oauth",
  "projects",
  "settings",
]);

function parseAppThreadLink(href: string, appOrigins: ReadonlyArray<string>): ThreadLink | null {
  const url = parseUrl(href);
  // Opaque origins all serialize as "null", so they never name an app.
  if (!url || url.origin === "null" || url.search || url.hash) return null;
  if (!appOrigins.some((origin) => parseUrl(origin)?.origin === url.origin)) return null;
  if (url.pathname.startsWith("/threads/")) {
    return parseHostedThreadLinkPath(url.pathname.slice("/threads/".length));
  }
  const path = url.pathname.slice(1);
  return NON_THREAD_SEGMENTS.has(path.slice(0, path.indexOf("/")))
    ? null
    : parseHostedThreadLinkPath(path);
}

/**
 * The ids as written. Thread ids can hold percent escapes of their own, so they are not decoded,
 * except in a hosted link, which escapes them itself. `appOrigins` are origins serving T3 Code
 * (the page's own, a self-hosted server's), whose thread routes are hosted links too.
 */
export function parseThreadLinkHref(
  href: string,
  appOrigins: ReadonlyArray<string> = [],
): ThreadLink | null {
  const prefix = hostedPrefix();
  if (prefix !== undefined && href.startsWith(prefix)) {
    return parseHostedThreadLinkPath(href.slice(prefix.length));
  }
  if (appOrigins.length > 0 && /^https?:/i.test(href)) return parseAppThreadLink(href, appOrigins);
  if (href.startsWith(V1_PREFIX)) {
    const threadId = Option.getOrNull(decodeThreadId(href.slice(V1_PREFIX.length)));
    return threadId === null ? null : { environmentId: null, threadId };
  }
  if (!href.startsWith(V2_PREFIX)) return null;
  const path = href.slice(V2_PREFIX.length);
  const slash = path.indexOf("/");
  if (slash < 0) return null;
  const environmentId = Option.getOrNull(decodeEnvironmentId(path.slice(0, slash)));
  const threadId = Option.getOrNull(decodeThreadId(path.slice(slash + 1)));
  return environmentId === null || threadId === null ? null : { environmentId, threadId };
}

function percentDecodedThreadLinkId(threadId: ThreadId): ThreadId | null {
  try {
    const decoded = decodeURIComponent(threadId);
    return decoded === threadId ? null : Option.getOrNull(decodeThreadId(decoded));
  } catch {
    return null;
  }
}

/** The threads a link can name, in its own environment or else the message's: as written, then decoded for custom-scheme links. */
export function threadLinkCandidates(
  link: ThreadLink,
  messageEnvironmentId: EnvironmentId,
): ReadonlyArray<ScopedThreadRef> {
  const environmentId = link.environmentId ?? messageEnvironmentId;
  const written = { environmentId, threadId: link.threadId };
  if (link.hosted) return [written];
  const decodedId = percentDecodedThreadLinkId(link.threadId);
  return decodedId === null ? [written] : [written, { environmentId, threadId: decodedId }];
}

/** A v1 link its message's environment lacks opens a unique match elsewhere; a v2 link never does. */
export function guessThreadLinkRef(
  link: ThreadLink,
  refs: ReadonlyArray<ScopedThreadRef>,
): ScopedThreadRef | null {
  if (link.environmentId !== null) return null;
  const decodedId = percentDecodedThreadLinkId(link.threadId);
  for (const threadId of decodedId === null ? [link.threadId] : [link.threadId, decodedId]) {
    let match: ScopedThreadRef | null = null;
    for (const ref of refs) {
      if (ref.threadId !== threadId) continue;
      if (match !== null) return null;
      match = ref;
    }
    if (match !== null) return match;
  }
  return null;
}

// A Markdown destination cannot hold these verbatim. v2 ids are written unescaped, so those links
// become hosted links, which escape; without a hosted app, or in a v1 link, the thread id is escaped
// because readers also try decoding it.
const UNSAFE_HREF = /[\s<>\\\p{Cc}]/u;
const markdownSafeId = (id: string) => (UNSAFE_HREF.test(id) ? encodeURIComponent(id) : id);

const environmentThreadLink = ({ environmentId, threadId }: ScopedThreadRef) =>
  `${V2_PREFIX}${environmentId}/${markdownSafeId(threadId)}`;

function threadLinkHref({ environmentId, threadId }: ThreadLink): string {
  if (environmentId === null) {
    return V1_PREFIX + markdownSafeId(threadId);
  }
  // A v2 link splits at its first slash, so an environment id holding one cannot be written there.
  return environmentId.includes("/") || UNSAFE_HREF.test(environmentId + threadId)
    ? hostedThreadLink({ environmentId, threadId })
    : environmentThreadLink({ environmentId, threadId });
}

/** A bare link has no Markdown delimiters to disambiguate punctuation in an ID. */
export function bareThreadLinkHref(ref: ScopedThreadRef, origin?: string): string {
  if (origin !== undefined) return hostedThreadLink(ref, origin);
  const href = threadLinkHref(ref);
  if (!href.startsWith(V2_PREFIX) || WHOLE_CUSTOM_LINK.test(href)) return href;
  // Without a hosted app the thread id is escaped instead, because readers also try decoding it.
  return hostedAppUrl() === undefined
    ? `${V2_PREFIX}${ref.environmentId}/${hostedSegment(ref.threadId)}`
    : hostedThreadLink(ref);
}

// A label is plain text, such as a thread's title: escaped, its brackets, backslashes and inline
// markup show as written. A label already written as Markdown is read with `threadLinkLabelText`.
// Renderers keep escapes inside a drive path literally (`remarkKeepWindowsPaths`), so there
// characters are written as character references instead.
const linkLabel = (label: string | undefined) =>
  label
    ?.replace(/\s+/g, " ")
    .trim()
    .replace(/[[\]\\*_`~<&|$]/g, (character, index: number, text: string) =>
      UNFINISHED_DRIVE_PATH.test(text.slice(text.lastIndexOf(" ", index) + 1, index))
        ? `&#${character.charCodeAt(0)};`
        : `\\${character}`,
    );

const LABEL_SYNTAX = /[\\&*_`~<[]/;
const plainText = (node: Nodes): string =>
  node.type === "break"
    ? " "
    : "value" in node
      ? node.value
      : "children" in node
        ? node.children.map(plainText).join("")
        : "alt" in node
          ? (node.alt ?? "")
          : "";

function createLabelParser() {
  return unified().use(remarkParse).use(remarkGfm).use(remarkKeepWindowsPaths);
}
let labelParser: ReturnType<typeof createLabelParser> | undefined;

/** A written label as the text a Markdown renderer shows: escapes, entities and emphasis resolved. */
export function threadLinkLabelText(label: string): string {
  if (!LABEL_SYNTAX.test(label)) return label;
  // Parsed as link text, as the renderer reads it, so a label starting `#` or `-` stays inline.
  const link = (labelParser ??= createLabelParser()).parse(`[${label}](x)`).children[0];
  const text = link?.type === "paragraph" ? link.children[0] : undefined;
  return text?.type === "link" ? plainText(text) : label;
}

const linkDestination = (href: string) => (/[()]/.test(href) ? `<${href}>` : href);

/** Without a label, an autolink: clients show the thread's current title. */
export function formatThreadLink(ref: ThreadLink, label?: string): string {
  const cleaned = linkLabel(label);
  const href = threadLinkHref(ref);
  return cleaned ? `[${cleaned}](${linkDestination(href)})` : `<${href}>`;
}

/** What a person copies out of T3 Code: a Markdown link that opens the thread anywhere. */
export function formatHostedThreadLink(
  ref: ScopedThreadRef,
  label: string,
  origin?: string,
): string {
  const href = hostedThreadLink(ref, origin);
  const cleaned = linkLabel(label);
  return cleaned ? `[${cleaned}](${linkDestination(href)})` : href;
}

export function hasThreadLinks(markdown: string): boolean {
  if (markdown.includes(`${THREAD_LINK_PROTOCOL}://v`)) return true;
  const prefix = hostedPrefix();
  return prefix !== undefined && markdown.includes(prefix);
}

/** Every thread the markdown's links can name, so their titles are keyed reads. */
export function threadLinkRefs(
  markdown: string | ParsedThreadLinks,
  messageEnvironmentId: EnvironmentId,
): ReadonlyArray<ScopedThreadRef> {
  const refs = new Map<string, ScopedThreadRef>();
  replaceThreadLinks(markdown, (link) => {
    for (const ref of threadLinkCandidates(link, messageEnvironmentId)) {
      refs.set(`${ref.environmentId}/${ref.threadId}`, ref);
    }
    return undefined;
  });
  return [...refs.values()];
}

const isScriptPunctuationCode = (code: Code) =>
  code !== null &&
  code >= 0x060c &&
  code <= 0xffef &&
  SCRIPT_PUNCTUATION.test(String.fromCharCode(code));

// Renderers end a bare URL where its ASCII text meets script punctuation
// (`scriptPunctuationAfterAscii`). Showing GFM's tokenizer an end of file there does the same in
// one pass. The URL is read by nested attempts and checks, so each of those is wrapped too.
function endAutolinkAtScriptPunctuation(construct: Construct): Construct {
  return {
    ...construct,
    tokenize(effects, ok, nok) {
      let allAscii = true;
      let currentCode: Code = null;
      const wrapped = new Set<State>();
      const wrapOne = (value: Construct | Array<Construct> | undefined, restore: boolean) =>
        Array.isArray(value)
          ? value.map((item) => wrapConstruct(item, restore))
          : value && wrapConstruct(value, restore);
      const wrapTarget = (
        child: Parameters<Effects["attempt"]>[0],
        restore: boolean,
      ): Parameters<Effects["attempt"]>[0] =>
        Array.isArray(child) || ("tokenize" in child && typeof child.tokenize === "function")
          ? wrapOne(child as Construct | Array<Construct>, restore)!
          : Object.fromEntries(Object.entries(child).map(([k, v]) => [k, wrapOne(v, restore)]));
      const wrapConstruct = (sub: Construct, restoreOnOk: boolean): Construct => ({
        ...sub,
        tokenize(this: TokenizeContext, subEffects, subOk, subNok) {
          const saved = allAscii;
          let exited = false;
          const finish =
            (restore: boolean, next: State): State =>
            () => {
              exited = true;
              if (restore) allAscii = saved;
              return next(currentCode);
            };
          const cache = new Map<State, State>();
          const wrap = (state: State | undefined): State | undefined => {
            if (!state || wrapped.has(state)) return state;
            let fn = cache.get(state);
            if (!fn) {
              fn = (code) => {
                currentCode = code;
                const next = state(allAscii && isScriptPunctuationCode(code) ? null : code);
                return exited || !next ? next : wrap(next);
              };
              cache.set(state, fn);
              wrapped.add(fn);
            }
            return fn;
          };
          const hook =
            (kind: "attempt" | "check"): Effects["attempt"] =>
            (child, onOk, onNok) => {
              const state = subEffects[kind](
                wrapTarget(child, kind === "check"),
                wrap(onOk)!,
                wrap(onNok),
              );
              wrapped.add(state);
              return state;
            };
          const scopedEffects: Effects = {
            ...subEffects,
            consume(code) {
              if (code === null || code < 0x21 || code > 0x7e) allAscii = false;
              subEffects.consume(code);
            },
            attempt: hook("attempt"),
            check: hook("check"),
          };
          return wrap(
            sub.tokenize.call(
              this,
              scopedEffects,
              finish(restoreOnOk, subOk),
              finish(true, subNok),
            ),
          )!;
        },
      });
      return wrapConstruct(construct, false).tokenize.call(this, effects, ok, nok);
    },
  };
}

function mapTextConstructs(
  list: ReadonlyArray<Extension> | undefined,
  transform: (rule: Construct) => Construct | undefined,
): Array<Extension> | undefined {
  return list?.map((extension) => ({
    ...extension,
    text: Object.fromEntries(
      Object.entries(extension.text ?? {}).flatMap(([key, value]) => {
        const rules = (Array.isArray(value) ? value : value ? [value] : [])
          .map(transform)
          .filter((rule): rule is Construct => rule !== undefined);
        return rules.length ? [[key, rules]] : [];
      }),
    ),
  }));
}

const extensions = unified().use(remarkGfm).use(remarkMath).freeze().data().micromarkExtensions;
// GFM attempts an email autolink at every letter. Without an @ it can never succeed.
const withoutEmail = mapTextConstructs(extensions, (rule) =>
  rule.name === "emailAutolink" ? undefined : rule,
);
const withScriptPunctuation = (rule: Construct) =>
  rule.name === "protocolAutolink" || rule.name === "wwwAutolink"
    ? endAutolinkAtScriptPunctuation(rule)
    : rule;
const scriptPunctuationExtensions = mapTextConstructs(extensions, withScriptPunctuation);
const scriptPunctuationWithoutEmail = mapTextConstructs(withoutEmail, withScriptPunctuation);
// The wrapped rules are slower, so only text where a URL meets such a mark uses them.
// Looking back from the mark reads each run once, however many schemes it repeats.
const URL_BEFORE_SCRIPT_PUNCTUATION = new RegExp(
  `${SCRIPT_PUNCTUATION.source}(?<=(?:https?://|www\\.)[!-~]+.)`,
  "iu",
);

function parserExtensions(source: string) {
  const email = source.includes("@");
  if (URL_BEFORE_SCRIPT_PUNCTUATION.test(source)) {
    return email ? scriptPunctuationExtensions : scriptPunctuationWithoutEmail;
  }
  return email ? extensions : withoutEmail;
}

// For long unformatted paragraphs use the parser's own trigger characters. A GFM web
// address starts with a scheme or www, so ordinary words starting in h or w are cheap.
const inlineMarkers = Object.entries(parse({ extensions: withoutEmail }).constructs.text)
  .filter(
    ([code, rules]) =>
      Number(code) > 0 &&
      [rules]
        .flat()
        .some((rule) => rule && rule.name !== "protocolAutolink" && rule.name !== "wwwAutolink"),
  )
  .map(([code]) => "\\x" + Number(code).toString(16));
const inlineSyntax = new RegExp(`[${inlineMarkers.join("")}@]|https?://|www\\.`, "i");

// Let Lezer find blocks cheaply even in long lists. Only the final tree decides which
// inline ranges to read (e.g. a tentative table header can become an ordinary paragraph).
const blocks = markdown.configure([
  Table,
  TaskList,
  {
    defineNodes: ["ThreadProse"],
    parseInline: [
      {
        name: "ThreadProse",
        before: "Escape",
        parse(cx) {
          return hasThreadLinks(cx.text) || cx.text.includes("<")
            ? cx.addElement(cx.elt("ThreadProse", cx.offset, cx.end))
            : cx.end;
        },
      },
    ],
  },
]);

function* threadLinkNodes(source: string) {
  const nodes: InlineNode[] = [];
  const parser = parse({ extensions: parserExtensions(source) });
  // Use the renderer's full document grammar for definitions and math blocks.
  if (
    source.includes("]:") ||
    source.includes("$$") ||
    source.includes("\\[") ||
    (source.includes("|") && source.includes("$"))
  ) {
    appendInlineNodes(nodes, source, documentEvents(parser, source));
    return nodes;
  }
  // Lezer splits lines on LF. Keep CRLF at its original width and read inline text from source.
  const blocksSource = source.includes("\r")
    ? source.replace(/\r\n?/g, (end) => (end.length === 2 ? " \n" : "\n"))
    : source;
  const partial = blocks.startParse(blocksSource);
  let steps = 0;
  let tree;
  while (!(tree = partial.advance())) {
    if (++steps % 16 === 0) yield;
  }
  yield;
  const range = tree.cursor();
  do {
    if (++steps % 32 === 0) yield;
    if (range.name !== "ThreadProse") continue;
    if (!inlineSyntax.test(source.slice(range.from, range.to))) {
      nodes.push({ type: "text", start: range.from, end: range.to });
      continue;
    }
    let text = "";
    let cursor = range.from;
    // Preserve offsets across quote continuations without passing their markers to micromark.
    for (const mark of range.node.getChildren("QuoteMark")) {
      text += source.slice(cursor, mark.from) + " ";
      cursor = mark.to;
    }
    text += source.slice(cursor, range.to);
    const offset = range.from + (text.charCodeAt(0) === 0xfeff ? 1 : 0);
    const events = parser
      .text({ line: 1, column: 1, offset })
      .write(preprocess()(text, undefined, true));
    if (text.includes("\\")) subtokenize(events);
    appendInlineNodes(nodes, source, events);
  } while (range.next());
  return nodes;
}

function documentEvents(parser: ReturnType<typeof parse>, source: string) {
  const events = parser.document().write(preprocess()(source, undefined, true));
  // Resolve blocks and definitions first. Only tokenize inline content in paragraphs, headings
  // and cells that can contain a thread link or an HTML anchor around one.
  subtokenize(events);
  const inline: Event[] = [];
  let include = false;
  for (const event of events) {
    const [kind, token] = event;
    if (token.type !== "chunkText") continue;
    if (kind === "enter" && !token.previous) {
      let last = token;
      while (last.next) last = last.next;
      const text = source.slice(token.start.offset, last.end.offset);
      include = hasThreadLinks(text) || text.includes("<");
    }
    if (include) inline.push(event);
  }
  subtokenize(inline);
  // Destination strings only need their own tokens to locate Markdown escapes in custom ids.
  if (source.includes("\\")) subtokenize(inline);
  return inline;
}

interface ThreadLinkSpan {
  start: number;
  end: number;
  href: string;
  label?: string | undefined;
}

type InlineNode =
  | { type: "html"; value: string }
  | { type: "text"; start: number; end: number; autolink?: boolean }
  | { type: "link"; span?: ThreadLinkSpan };

function labeledLink(source: string, events: Event[], index: number): InlineNode {
  const link = events[index]![1];
  let label = "";
  let href = "";
  let cursor = 0;
  let destinationEnd = 0;
  let labelEnd = 0;
  for (let i = index + 1; i < events.length; i++) {
    const [kind, token] = events[i]!;
    if (token === link) break;
    // An image in the label can have a destination and title of its own.
    if (kind !== "enter" || token.start.offset < labelEnd) continue;
    if (token.type === "labelText") {
      labelEnd = token.end.offset;
      label = source.slice(token.start.offset, labelEnd);
    } else if (token.type === "resourceTitle") {
      return { type: "link" };
    } else if (token.type === "resourceDestinationString") {
      if (startsHostedLink(source, token.start.offset)) {
        href = decodeMarkdownString(source.slice(token.start.offset, token.end.offset));
      } else {
        cursor = token.start.offset;
        destinationEnd = token.end.offset;
      }
    } else if (token.type === "escapeMarker" && token.start.offset < destinationEnd) {
      // Custom ids keep character references verbatim, but escapes name the escaped character.
      href += source.slice(cursor, token.start.offset);
      cursor = token.end.offset;
    }
  }
  href += source.slice(cursor, destinationEnd);
  if (!href) return { type: "link" };
  return { type: "link", span: { start: link.start.offset, end: link.end.offset, href, label } };
}

function appendInlineNodes(nodes: InlineNode[], source: string, events: Event[]) {
  let skipUntil = 0;
  for (const [index, [kind, token]] of events.entries()) {
    const start = token.start.offset;
    const end = token.end.offset;
    if (kind !== "enter" || start < skipUntil) continue;
    // GFM adds token types beyond those declared by micromark.
    const type: string = token.type;
    if (type === "link" || type === "image" || type === "gfmFootnoteCall") {
      skipUntil = end;
      if (type === "link") nodes.push(labeledLink(source, events, index));
    } else if (type === "autolink") {
      nodes.push({ type: "link", span: { start, end, href: source.slice(start + 1, end - 1) } });
    } else if (type === "literalAutolink") {
      if (startsHostedLink(source, start)) {
        nodes.push({ type: "text", start, end, autolink: true });
      }
    } else if ((type === "emphasis" || type === "strong") && source[start] === "_") {
      // Markdown can split thread:_review_:0. Keep underscores inside IDs, but leave
      // emphasis around a whole URI to the renderer.
      const previous = nodes.at(-1);
      if (previous?.type !== "text" || previous.autolink || previous.end !== start) continue;
      const text = source.slice(previous.start, end);
      const prefix = text.lastIndexOf(`${THREAD_LINK_PROTOCOL}://`, start - previous.start);
      if (prefix >= 0 && WHOLE_CUSTOM_LINK.test(text.slice(prefix))) {
        previous.end = end;
        skipUntil = end;
      }
    } else if (type === "htmlText") {
      nodes.push({ type: "html", value: source.slice(start, end) });
    } else if (type === "data" || type === "characterEscape" || type === "characterReference") {
      // Micromark can split plain text at punctuation, including underscores in an id.
      const previous = nodes.at(-1);
      if (previous?.type === "text" && !previous.autolink && previous.end === start)
        previous.end = end;
      else nodes.push({ type: "text", start, end });
    }
  }
}

type ParsedSpan = Omit<ThreadLinkSpan, "href"> & { link: ThreadLink };

export interface ParsedThreadLinks {
  readonly markdown: string;
  readonly spans: ReadonlyArray<ParsedSpan>;
}

/** Mobile yields between batches of blocks so large lists don't occupy the render thread. */
export function* parseThreadLinks(markdown: string): Generator<void, ParsedThreadLinks> {
  if (!hasThreadLinks(markdown)) return { markdown, spans: [] };
  // Micromark omits a leading byte order mark from its offsets.
  const bom = markdown.startsWith("\uFEFF") ? 1 : 0;
  const source = markdown.slice(bom);
  let nodes: InlineNode[];
  try {
    nodes = yield* threadLinkNodes(source);
  } catch (error) {
    // Deeply nested Markdown can exceed the parser's stack. Leave it as written.
    if (error instanceof RangeError) return { markdown, spans: [] };
    throw error;
  }
  yield;
  const { insideAnchor } = scanRawHtmlAnchors("html")({ children: nodes });
  const { autolink, bareLink } = hostedPatterns();
  const spans: ParsedSpan[] = [];
  const add = ({ start, end, href, label }: ThreadLinkSpan) => {
    const link = parseThreadLinkHref(href);
    if (link) spans.push({ start: start + bom, end: end + bom, link, label });
  };
  let count = 0;
  for (const node of nodes) {
    if (++count % 32 === 0) yield;
    if (node.type === "link" && node.span) add(node.span);
    if (node.type !== "text" || insideAnchor(node)) continue;
    const text = source.slice(node.start, node.end);
    if (node.autolink) {
      // GFM may include a closing quote or CJK punctuation in the URL.
      BARE_START.lastIndex = node.start;
      // GFM can leave the backslash in the URL while dropping the punctuation it escapes.
      const candidate = text.endsWith("\\") ? source.slice(node.start, node.end + 1) : text;
      const href = BARE_START.test(source) && autolink.exec(candidate)?.[0];
      if (href) add({ start: node.start, end: node.start + href.length, href });
      continue;
    }
    for (const match of text.matchAll(bareLink)) {
      const start = node.start + match.index;
      add({ start, end: start + match[0].length, href: match[0] });
    }
  }
  return { markdown, spans };
}

function readThreadLinks(markdown: string) {
  const task = parseThreadLinks(markdown);
  let step = task.next();
  while (!step.done) step = task.next();
  return step.value;
}

/** Rewrites each link outside code `replace` answers for. `label` is a Markdown link's own text. */
export function replaceThreadLinks(
  input: string | ParsedThreadLinks,
  replace: (link: ThreadLink, label: string | undefined) => string | undefined,
): string {
  const { markdown, spans } = typeof input === "string" ? readThreadLinks(input) : input;
  let result = "";
  let cursor = 0;
  for (const { start, end, link, label } of spans) {
    const rewritten = replace(link, label);
    if (rewritten === undefined) continue;
    result += markdown.slice(cursor, start) + rewritten;
    cursor = end;
  }
  return cursor === 0 ? markdown : result + markdown.slice(cursor);
}
