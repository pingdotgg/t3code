import type { FootnoteDefinition, Node, RootContent, Root } from "mdast";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { remarkCodexDirectives } from "./codexMarkdownDirectives.ts";
import { blankCodexQuestionFences } from "./codexQuestionBlocks.ts";
import { remarkGithubAlerts } from "./markdownGithubAlerts.ts";
import { mayContainMath } from "./markdownDisplayMath.ts";
import { markdownMathRanges, parseMarkdownWithMath } from "./markdownMath.ts";
import {
  absoluteFilePathMatches,
  inlineCodeFilePathCandidate,
  isMarkdownFileLinkLabel,
  parseMarkdownFileLink,
  safeDecodeURIComponent,
} from "./markdownLinks.ts";
import { scanRawHtmlAnchors } from "./markdownRawHtmlAnchors.ts";
import { remarkEndAutolinksAtScriptPunctuation } from "./markdownScriptPunctuationAutolinks.ts";
import { remarkKeepWindowsPaths } from "./markdownWindowsPaths.ts";
import { fileBasename } from "./path.ts";
import { parseThreadLinkHref } from "./threadLinks.ts";

// Codex citations and follow-ups are read as the chip or label the reply shows, not as syntax.
// Drive paths keep their backslashes as the reply's renderers do, so the same paths are files.
const parser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkEndAutolinksAtScriptPunctuation)
  .use(remarkKeepWindowsPaths)
  .use(remarkCodexDirectives)
  .freeze();
const mathParser = parser().use(remarkMath, { singleDollarTextMath: true }).freeze();

// Playback, seeks, and highlights read the same reply again and again, so the last one is kept.
// A tree can hold hundreds of bytes per character until the next reply, so long ones are not.
const MAX_CACHED_CHARS = 100_000;
const lastParsed = new Map<typeof parser | typeof mathParser, { markdown: string; tree: Root }>();

/** The reply's tree, shared between calls: callers must not change it. */
function parsedReply(markdown: string, used: typeof parser | typeof mathParser): Root {
  const cached = lastParsed.get(used);
  if (cached?.markdown === markdown) return cached.tree;
  const source = blankCodexQuestionFences(markdown);
  const tree =
    used === mathParser ? parseMarkdownWithMath(source, mathParser) : parser.parse(source);
  used.runSync(tree, { value: source });
  remarkGithubAlerts()(tree, source);
  if (markdown.length <= MAX_CACHED_CHARS) lastParsed.set(used, { markdown, tree });
  return tree;
}

const CLOSING_GUILLEMET = /(?:[ \u00a0\u202f]*»["'”’)\]]*)?/u.source;
const CLOSING_MARKS = /["'”’“)\]）」』]*/u.source + CLOSING_GUILLEMET;
const SENTENCE_END = new RegExp(`[.!?؟۔।॥…:;。！？：；]${CLOSING_MARKS}$`, "u");
const SPACED_END = `[.!?۔।॥]${CLOSING_MARKS}`;
const CJK_END = /[。！？]["'”’）」』]?[”’）」』]*/u.source;
const ARABIC_QUESTION = /؟["'”’)\]]?[”’)\]]*/u.source + CLOSING_GUILLEMET;
// Playback can restart after an Arabic question mark without a space. Audio chunks
// need a word boundary there so alignment can still find the whole word.
const CHUNK_END = new RegExp(
  String.raw`(?:${SPACED_END}|${ARABIC_QUESTION})(?=\s)|${CJK_END}`,
  "gu",
);
const RESTART_END = new RegExp(
  String.raw`${SPACED_END}\s+|(?:${ARABIC_QUESTION}|${CJK_END})\s*|\n`,
  "gu",
);
const SPACE = /\s/;
// Short forms whose period does not end a sentence. Ones that often do, such as "etc.", "p.m." or
// a single letter ("option B."), are left out: a sentence joined to the next is replayed when the
// speed changes, which is worse than the pause.
const ABBREVIATION =
  /(?:^|[^\p{L}\p{N}])(?:[Ee]\.g|[Ii]\.e|z\.\s?B|d\.\s?h|Dr|Mr|Mrs|Ms|Prof|vs|cf|approx)$/u;
const NUMBER_ABBREVIATION = /(?:^|[^\p{L}\p{N}])(?:No|Nr|Fig)$/u;
// The first period of the German "z. B." and "d. h.", written without the space between.
const SPACED_ABBREVIATION = /(?:^|[^\p{L}\p{N}])(?:z\.B|d\.h)\.$/u;
// "Dr." after a capitalised word can be a drive ("Main Dr.", "12 Main Dr."), which can end a
// sentence, so it stays an end unless that word is one no street is named after ("Ask Dr. Smith").
const STREET_DRIVE =
  /(?<![\p{L}\p{N}])(?!(?:Ask|Tell|Call|Contact|Email|See|Meet|Thank|Dear|Hi|Hello|The|And|But|Per|With|From|If|When|Herr|Frau)\s)\p{Lu}[\p{L}\p{M}\p{N}'’-]*[^\S\n]+Dr$/u;
const PERIOD_AND_SPACES = /^\.[^\S\n]+$/;
// Words split at spaces and after a Chinese, Japanese or Arabic sentence end, which no space may follow.
// One closing mark of any kind, then only directional ones: a second straight quote may open the next sentence.
const WORD = /[^\s。！？؟]*[。！？؟]+["'”’)\]）」』]?[”’)\]）」』]*|[^\s。！？؟]+/gu;
const PAUSE = /[,.;:!?…]/;
// A raw `<br>` (or `</br>`) renders as a line break, matching markdown hard breaks.
const HTML_BREAK = /^<\/?br[\s/>]/i;

/** Marks a spoken character that the markdown does not contain, such as an added full stop. */
const ADDED = -1;

// A single token (such as base64 in a code block) can exceed the engine's argument limit.
function sourceRange(sources: readonly number[]) {
  let start = Infinity;
  let end = -Infinity;
  for (const source of sources) {
    if (source === ADDED) continue;
    start = Math.min(start, source);
    end = Math.max(end, source + 1);
  }
  return { start, end };
}

/** A spoken block: its range in the spoken text and the markdown range it was read from. */
export interface ReadAloudBlock {
  readonly spokenStart: number;
  readonly spokenEnd: number;
  readonly sourceStart: number;
  readonly sourceEnd: number;
}

export interface ReadAloudSpeech {
  readonly text: string;
  /** The markdown offset of each UTF-16 unit of `text`, or -1 for punctuation added for speech. */
  readonly sources: ReadonlyArray<number>;
  readonly blocks: ReadonlyArray<ReadAloudBlock>;
  /** Markdown ranges of formulas read as words; renderers show them as math, not as text. */
  readonly formulas: ReadonlyArray<{ readonly start: number; readonly end: number }>;
  /**
   * Markdown ranges of what is read as words no renderer shows: symbols read as names, such as
   * emoji and key glyphs, and the opening mark of a file's path, where its added words sit.
   */
  readonly named: ReadonlyArray<{ readonly start: number; readonly end: number }>;
  /** Markdown ranges of escaped file names read decoded, each with the text renderers show. */
  readonly escapes: ReadonlyArray<{
    readonly start: number;
    readonly end: number;
    readonly text: string;
  }>;
  /** Markdown ranges of bare addresses, each with the label renderers show in full. */
  readonly addresses: ReadAloudSpeech["escapes"];
}

type Run = { text: string; sources: number[] };
type Positioned = Pick<Node, "position">;

const added = (text: string): Run => ({ text, sources: Array.from(text, () => ADDED) });

/** Words put in for something the reply shows otherwise, set apart by spaces it does not have. */
const padded = (run: Run) => concat([added(" "), run, added(" ")]);

function concat(runs: ReadonlyArray<Run>): Run {
  return {
    text: runs.map((run) => run.text).join(""),
    sources: runs.flatMap((run) => run.sources),
  };
}

function trim(run: Run): Run {
  let start = 0;
  let end = run.text.length;
  while (start < end && SPACE.test(run.text.charAt(start))) start++;
  while (end > start && SPACE.test(run.text.charAt(end - 1))) end--;
  return { text: run.text.slice(start, end), sources: run.sources.slice(start, end) };
}

/** Words said for a node shown some other way, such as a formula, spread over its source. */
function spread(value: string, node: Positioned): Run {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  return start === undefined || end === undefined ? added(value) : spreadOver(value, start, end);
}

function spreadOver(value: string, start: number, end: number): Run {
  const span = Math.max(end - start, 1);
  return {
    text: value,
    sources: Array.from(
      { length: value.length },
      (_, index) => start + Math.floor((index * span) / Math.max(value.length, 1)),
    ),
  };
}

/** A node's text with the markdown offset of each character. */
function located(markdown: string, value: string, node: Positioned): Run {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) return added(value);
  const at = markdown.slice(start, end) === value ? start : markdown.indexOf(value, start);
  if (at !== -1 && at + value.length <= end)
    return { text: value, sources: Array.from({ length: value.length }, (_, index) => at + index) };
  // Escapes and entities change the text, so its characters spread over the node's source.
  const span = Math.max(end - start, 1);
  return {
    text: value,
    sources: Array.from(
      { length: value.length },
      (_, index) => start + Math.floor((index * span) / value.length),
    ),
  };
}

/** Words for a TeX formula, or undefined to read its source. */
export type SpeakMath = (tex: string) => string | undefined;

/** The KaTeX renderer, passed in so only clients that speak formulas load it. */
export interface KatexRenderer {
  readonly renderToString: (
    tex: string,
    options: { output: "mathml"; displayMode: boolean; throwOnError: boolean },
  ) => string;
}

/**
 * Words for a TeX formula, as Speech Rule Engine's `toSpeech` says the MathML KaTeX renders for
 * it, or undefined when KaTeX cannot parse it.
 */
export function speakTex(
  katex: KatexRenderer,
  toSpeech: (mathml: string) => string,
  tex: string,
  display: boolean,
) {
  try {
    const markup = katex.renderToString(tex, {
      output: "mathml",
      displayMode: display,
      throwOnError: true,
    });
    const math = /<math[\s\S]*<\/math>/.exec(markup)?.[0];
    // The annotation repeats the TeX source, which would be read too.
    return math ? toSpeech(math.replace(/<annotation[\s\S]*?<\/annotation>/, "")) : undefined;
  } catch {
    return undefined;
  }
}

/** Words for an emoji, or undefined to leave it to the voice. */
export type SpeakEmoji = (emoji: string) => string | undefined;

/** Words for what a reply shows as something other than text. */
export interface ReadAloudWords {
  readonly math?: SpeakMath | undefined;
  readonly emoji?: SpeakEmoji | undefined;
  /**
   * The reply's host's `windowsDrivePaths` capability. On `false` a `C:\x` in prose shows as
   * text, not as a file's chip, and is read as written.
   */
  readonly windowsDrivePaths?: boolean | undefined;
  /** Origins whose thread routes the reply shows as the thread's title; see `parseThreadLinkHref`. */
  readonly appOrigins?: ReadonlyArray<string> | undefined;
}

const EMOJI =
  /\p{Regional_Indicator}{2}|[#*0-9]\uFE0F?\u20E3|\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]*(?:\u200D\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]*)*/gu;

/** Says each match of `pattern` that `wordsFor` has words for, spread over the match's source. */
function sayAs(
  run: Run,
  pattern: RegExp,
  wordsFor: (match: string) => string | undefined,
  named: Array<{ start: number; end: number }>,
): Run {
  const parts: Run[] = [];
  let from = 0;
  for (const match of run.text.matchAll(pattern)) {
    const said = wordsFor(match[0]);
    if (!said) continue;
    const sources = run.sources.slice(match.index, match.index + match[0].length);
    const shown = sourceRange(sources);
    if (shown.start < shown.end) named.push(shown);
    parts.push(
      { text: run.text.slice(from, match.index), sources: run.sources.slice(from, match.index) },
      padded({
        text: said,
        sources: Array.from(
          said,
          (_, index) => sources[Math.floor((index * sources.length) / said.length)] ?? ADDED,
        ),
      }),
    );
    from = match.index + match[0].length;
  }
  if (!parts.length) return run;
  parts.push({ text: run.text.slice(from), sources: run.sources.slice(from) });
  return concat(parts);
}

// Apple's names for the key symbols in shortcuts such as ⌘K or ⌥⇧↓.
const KEY_NAMES: Record<string, string> = {
  "⌘": "Command",
  "⌥": "Option",
  "⇧": "Shift",
  "⌃": "Control",
  "⎋": "Escape",
  "⏎": "Return",
  "↵": "Return",
  "↩": "Return",
  "⌤": "Enter",
  "⌫": "Delete",
  "⌦": "Forward Delete",
  "⇥": "Tab",
  "⇪": "Caps Lock",
  "⇞": "Page Up",
  "⇟": "Page Down",
  "↑": "Up",
  "↓": "Down",
  "←": "Left",
  "→": "Right",
};
// An arrow is a key only after a modifier; elsewhere, as in "a → b", the voice reads it.
const KEYS = /[⌘⌥⇧⌃]+[↑↓←→]?|[⎋⏎↵⌤⌫⌦⇥⇪⇞⇟]|↩(?!\uFE0F)/gu;
const sayKeys = (keys: string) => Array.from(keys, (key) => KEY_NAMES[key]).join(" ");

/** A file as it is said: its name, then the lines a chip shows after it. */
interface SpokenFile {
  readonly name: string;
  readonly lines: ReadonlyArray<string>;
}

function spokenFile(href: string): SpokenFile | undefined {
  const file = parseMarkdownFileLink(href);
  if (!file) return undefined;
  const lines =
    file.line === undefined
      ? []
      : file.endLine === undefined
        ? [file.line]
        : [file.line, file.endLine];
  return { name: fileBasename(file.path).normalize("NFC"), lines: lines.map(String) };
}

/** The file's words: its name and lines at even places, the words only said between them. */
const fileWords = ({ name, lines }: SpokenFile) => [
  name,
  ...lines.flatMap((line, index) => [index ? "to" : lines.length > 1 ? "lines" : "line", line]),
];

/** Where `path` holds the file's name and lines, in order, or null when it spells one otherwise. */
function fileParts(path: string, file: SpokenFile) {
  const parts: ReadAloudTextRange[] = [];
  // The name is the last segment, so a folder spelled like it is passed over.
  let from = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1;
  for (const part of [file.name, ...file.lines]) {
    const start = path.indexOf(part, from);
    if (start === -1) return null;
    from = start + part.length;
    parts.push({ start, end: from });
  }
  return parts;
}

/**
 * The parts of a path in inline code that are heard when it is read as a file: its name and
 * lines. Null for code read as written. Renderers search only these parts for a cue.
 */
export function readAloudFileParts(code: string) {
  const path = inlineCodeFilePathCandidate(code);
  const file = path ? spokenFile(path) : undefined;
  return file ? fileParts(code, file) : null;
}

const WEB_URL =
  /^https?:\/\/(?:[^@/?#]*@)?(\[[0-9a-f.]*:[0-9a-f:.]*\]|[^/?#:[\]]+)(?::\d*)?(\/[^?#]*)?([?#].*)?$/i;
// A host and one short path segment, such as `t3.codes/docs`, is read whole.
const SHORT_URL = 32;

/**
 * A bare web address as words: a place on a code host, a short address, or else its host. The part
 * said decoded, a file on a code host or a short path, is still escaped in `escaped`, said between
 * `lead` and `words`.
 */
function spokenUrl(href: string): {
  readonly lead?: string;
  readonly escaped?: string;
  readonly words: string;
} {
  const match = WEB_URL.exec(href);
  if (!match?.[1]) return { words: href };
  const host = match[1].toLowerCase().replace(/^www\./, "");
  const path = (match[2] ?? "").split("/").filter(Boolean);
  const place = sourceControlPlace(host, path);
  if (place) return place;
  const [segment] = path;
  if (match[3] || !segment || path.length > 1 || `${host}/${segment}`.length > SHORT_URL)
    return { words: host };
  return { lead: `${host}/`, escaped: segment, words: "" };
}

const unescaped = (escaped: string) => safeDecodeURIComponent(escaped).replace(/\p{Cc}+/gu, " ");

function sourceControlPlace(host: string, path: ReadonlyArray<string>) {
  const site = host === "github.com" ? "GitHub" : host === "gitlab.com" ? "GitLab" : undefined;
  if (!site || path.length === 0) return undefined;
  // GitLab nests groups, and puts `-` between a project and its pages.
  const dash = site === "GitLab" ? path.indexOf("-") : -1;
  const project = dash > 0 ? path.slice(0, dash) : site === "GitLab" ? path : path.slice(0, 2);
  const [kind, id, ...rest] = dash > 0 ? path.slice(dash + 1) : path.slice(project.length);
  const repo = project.at(-1);
  if (kind === "pull" && id) return { words: `${repo} pull request ${id}` };
  if (kind === "merge_requests" && id) return { words: `${repo} merge request ${id}` };
  if (kind === "issues" && id) return { words: `${repo} issue ${id}` };
  if (kind === "commit" && id) return { words: `${repo} commit ${id.slice(0, 7)}` };
  const file = rest.at(-1);
  if (kind === "blob" && file) return { escaped: file, words: ` in ${repo}` };
  return { words: `${repo} on ${site}` };
}

const nodeText = (node: RootContent): string =>
  "children" in node ? node.children.map(nodeText).join("") : "value" in node ? node.value : "";

function linkDefinitions(tree: Root) {
  const definitions = new Map<string, string>();
  const collect = (node: Root | RootContent) => {
    if (node.type === "definition") {
      if (!definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    } else if ("children" in node) for (const child of node.children) collect(child);
  };
  collect(tree);
  return definitions;
}

// GFM shows the first definition of each referenced footnote. A reference inside a note
// only counts if that note is shown too. Keep source order for jumps and highlighting.
function visibleFootnotes(tree: Root) {
  const notes = new Map<string, { node: FootnoteDefinition; refs: Set<string> }>();
  const collect = (node: Root | RootContent, refs: Set<string>) => {
    if (node.type === "footnoteReference") refs.add(node.identifier);
    else if (node.type === "footnoteDefinition") {
      const nested = new Set<string>();
      if (!notes.has(node.identifier)) notes.set(node.identifier, { node, refs: nested });
      for (const child of node.children) collect(child, nested);
    } else if (node.type === "table") {
      for (const row of node.children)
        for (const cell of row.children.slice(0, node.align?.length || undefined))
          collect(cell, refs);
    } else if ("children" in node) for (const child of node.children) collect(child, refs);
  };
  const refs = new Set<string>();
  collect(tree, refs);
  const visible = new Set<FootnoteDefinition>();
  // Set iteration visits newly added references once, even when notes refer back to each other.
  for (const id of refs) {
    const note = notes.get(id);
    if (!note) continue;
    visible.add(note.node);
    for (const nested of note.refs) refs.add(nested);
  }
  return visible;
}

/**
 * Plain text with one sentence per line, and where each spoken character came from in the
 * markdown. Speech engines read newlines as spaces, so every heading, paragraph, list item, and
 * table row ends in punctuation to keep its pause. With `words.math`, for replies that render
 * formulas, each formula is read as its words; without it, as the text the reply shows.
 */
export function readAloudSpeech(
  markdown: string,
  skipCodeBlocks: boolean,
  words: ReadAloudWords = {},
): ReadAloudSpeech {
  return speechOf(markdown, skipCodeBlocks, words, true);
}

/**
 * `asSpoken` says bare paths in prose as files and escapes in addresses decoded; without it both
 * are read as written.
 */
function speechOf(
  markdown: string,
  skipCodeBlocks: boolean,
  words: ReadAloudWords,
  asSpoken: boolean,
): ReadAloudSpeech {
  const { math: speakMath, appOrigins } = words;
  let text = "";
  const sources: number[] = [];
  const blocks: ReadAloudBlock[] = [];
  const formulas: Array<{ start: number; end: number }> = [];
  const named: Array<{ start: number; end: number }> = [];
  const escapes: Array<{ start: number; end: number; text: string }> = [];
  const addresses: typeof escapes = [];
  // The formula's words, noting where it is when they replace what the reply shows.
  const formula = (tex: string, node: Positioned) => {
    const spoken = speakMath?.(tex);
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (spoken !== undefined && start !== undefined && end !== undefined)
      formulas.push({ start, end });
    return spoken ?? tex;
  };
  const push = (run: Run) => {
    text += run.text;
    for (const source of run.sources) sources.push(source);
  };
  const speak = (run: Run, node: Positioned) => {
    let spokenStart: number | null = null;
    let lineStart = 0;
    while (lineStart <= run.text.length) {
      const newline = run.text.indexOf("\n", lineStart);
      const lineEnd = newline === -1 ? run.text.length : newline;
      const line: Run = { text: "", sources: [] };
      for (let index = lineStart; index < lineEnd; index++) {
        const character = run.text.charAt(index);
        const space = SPACE.test(character);
        if (space && line.text.endsWith(" ")) {
          // A space the reply has after padding is its own, so it keeps the place.
          const source = run.sources[index] ?? ADDED;
          if (source !== ADDED) line.sources[line.sources.length - 1] = source;
          continue;
        }
        // Words put in for an emoji or address are padded with spaces; none goes before a comma.
        // A space the reply itself has before the mark stays, as in `a ? b` or `a&nbsp;? b`, so
        // each word is one it shows.
        const next = index + 1 < lineEnd ? run.text.charAt(index + 1) : " ";
        // A space after a mark, as between table cells, is no padding.
        const ownSpace = line.sources.at(-1) !== ADDED || PAUSE.test(line.text.at(-2) ?? "");
        if (PAUSE.test(character) && SPACE.test(next) && line.text.endsWith(" ") && !ownSpace) {
          line.text = line.text.slice(0, -1);
          line.sources.pop();
        }
        line.text += space ? " " : character;
        line.sources.push(run.sources[index] ?? ADDED);
      }
      const sentence = trim(line);
      if (sentence.text) {
        if (text) push(added("\n"));
        spokenStart ??= text.length;
        push(sentence);
        if (!SENTENCE_END.test(sentence.text)) push(added("."));
      }
      lineStart = lineEnd + 1;
    }
    const sourceStart = node.position?.start.offset;
    const sourceEnd = node.position?.end.offset;
    if (spokenStart !== null && sourceStart !== undefined && sourceEnd !== undefined)
      blocks.push({ spokenStart, spokenEnd: text.length, sourceStart, sourceEnd });
  };
  // A file's name and lines keep their place in its path. The words between them, such as
  // "line", are only said: they sit on the node's opening mark, which cues leave out.
  const sayFileAt = (file: SpokenFile, start?: number, end?: number): Run => {
    const words = fileWords(file);
    if (start === undefined || end === undefined) return added(words.join(" "));
    const parts = fileParts(markdown.slice(start, end), file);
    // A reference link's path sits in its definition, so its name and lines spread over the link.
    const spreadSources = parts
      ? []
      : spreadOver(words.filter((_, index) => index % 2 === 0).join(""), start + 1, end).sources;
    let spreadAt = 0;
    if (words.length > 1) named.push({ start, end: start + 1 });
    const run: Run = { text: "", sources: [] };
    words.forEach((word, index) => {
      // The space goes with the word before it, so the name and lines stay apart in a cue.
      if (index) {
        run.text += " ";
        run.sources.push(run.sources.at(-1) ?? start);
      }
      const part = index % 2 ? undefined : parts?.[index / 2];
      run.text += word;
      for (let at = 0; at < word.length; at++)
        run.sources.push(
          index % 2 ? start : part ? start + part.start + at : (spreadSources[spreadAt++] ?? end),
        );
    });
    return run;
  };
  const sayFile = (file: SpokenFile, node: Positioned) =>
    sayFileAt(file, node.position?.start.offset, node.position?.end.offset);
  const sayText = (run: Run, code: boolean) => {
    const keys = sayAs(run, KEYS, sayKeys, named);
    return !code && words.emoji ? sayAs(keys, EMOJI, words.emoji, named) : keys;
  };
  // A bare absolute path in prose shows as a file's chip, so it is said as one. `text` is a text
  // node's own text, which is where the reply's renderers look for paths.
  const sayProse = (text: Run): Run => {
    const parts: Run[] = [];
    let from = 0;
    const source = (index: number) => {
      const at = text.sources[index];
      return at === undefined || at === ADDED ? undefined : at;
    };
    for (const { index, path } of absoluteFilePathMatches(text.text, words.windowsDrivePaths)) {
      const file = spokenFile(path);
      if (!file) continue;
      const end = index + path.length;
      const last = source(end - 1);
      parts.push(
        sayText(
          { text: text.text.slice(from, index), sources: text.sources.slice(from, index) },
          false,
        ),
        sayFileAt(file, source(index), last === undefined ? undefined : last + 1),
      );
      from = end;
    }
    if (!parts.length) return sayText(text, false);
    parts.push(sayText({ text: text.text.slice(from), sources: text.sources.slice(from) }, false));
    return concat(parts);
  };
  // An escaped part is said decoded; each of its words is cued by the whole part as shown.
  const sayUrl = (href: string, node: RootContent): Run => {
    const { lead = "", escaped, words } = spokenUrl(href);
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    // A thread link shows the thread's title, not its address.
    if (start !== undefined && end !== undefined && !parseThreadLinkHref(href, appOrigins))
      addresses.push({ start, end, text: nodeText(node) });
    if (!escaped) return spread(words, node);
    const said = asSpoken ? unescaped(escaped) : escaped;
    const shown = start === undefined || end === undefined ? "" : markdown.slice(start, end);
    const at = shown.lastIndexOf(escaped, shown.search(/[?#>]|$/));
    if (start === undefined || at === -1) return spread(lead + said + words, node);
    const from = start + at;
    const to = from + escaped.length;
    if (said !== escaped) escapes.push({ start: from, end: to, text: escaped });
    return concat([
      spreadOver(lead, start, from),
      spreadOver(said, from, to),
      spreadOver(words, start, from),
    ]);
  };
  // `linked` is text in a link's label, which shows as the link and never as a chip of its own.
  const inline = (node: RootContent, linked = false): Run => {
    if (node.type === "break" || (node.type === "html" && HTML_BREAK.test(node.value)))
      return added("\n");
    if (node.type === "html" || node.type === "image" || node.type === "imageReference")
      return added("");
    if (node.type === "inlineMath") return padded(spread(formula(node.value, node), node));
    // Files show as chips and bare addresses in full; both are read the way a person would say them.
    if (node.type === "inlineCode" && !linked) {
      const path = inlineCodeFilePathCandidate(node.value);
      const file = path ? spokenFile(path) : undefined;
      if (file) return sayFile(file, node);
    }
    const url =
      node.type === "link"
        ? node.url
        : node.type === "linkReference"
          ? definitions?.get(node.identifier)
          : undefined;
    if (url !== undefined) {
      const label = nodeText(node);
      const file = isMarkdownFileLinkLabel(label, url) ? spokenFile(url) : undefined;
      if (file) return sayFile(file, node);
      const bare =
        WEB_URL.test(url) && [label, `http://${label}`, `https://${label}`].includes(url);
      if (bare) return padded(sayUrl(url, node));
    }
    if ("children" in node) {
      const label = linked || node.type === "link" || node.type === "linkReference";
      return concat(node.children.map((child) => inline(child, label)));
    }
    if (node.type === "text")
      return linked || !asSpoken || insideAnchor?.(node)
        ? sayText(located(markdown, node.value, node), false)
        : sayProse(located(markdown, node.value, node));
    if (node.type === "inlineCode") return sayText(located(markdown, node.value, node), true);
    return "value" in node ? located(markdown, node.value, node) : added("");
  };
  const block = (node: Root | RootContent, visible = true) => {
    // A nested definition can be referenced even when its parent note is not.
    if (node.type === "footnoteDefinition") {
      const shown = footnotes?.has(node) ?? false;
      for (const child of node.children) block(child, shown);
    } else if (!visible) {
      if ("children" in node) for (const child of node.children) block(child, false);
    } else if (node.type === "paragraph" || node.type === "heading") speak(inline(node), node);
    else if (node.type === "table")
      for (const row of node.children) {
        const cells = row.children.slice(0, node.align?.length || undefined);
        const runs = cells.map((cell) => trim(inline(cell))).filter((cell) => cell.text);
        speak(concat(runs.flatMap((cell, index) => (index ? [added(", "), cell] : [cell]))), row);
      }
    else if (node.type === "math" || (speakMath && node.type === "code" && node.lang === "math"))
      speak(spread(formula(node.value, node), node), node);
    else if (node.type === "code") {
      // A diagram's source says nothing a listener can follow.
      if (!skipCodeBlocks && node.lang !== "mermaid")
        speak(located(markdown, node.value, node), node);
    } else if (node.type !== "html" && node.type !== "definition" && "children" in node)
      for (const child of node.children) block(child);
  };
  const used = speakMath && mayContainMath(markdown) ? mathParser : parser;
  const tree = parsedReply(markdown, used);
  const footnotes = markdown.includes("[^") ? visibleFootnotes(tree) : undefined;
  const definitions = markdown.includes("]:") ? linkDefinitions(tree) : undefined;
  // Text in a raw `<a>` is a link's label too, though no link node holds it.
  const insideAnchor =
    asSpoken && /<a[\s>]/i.test(markdown)
      ? scanRawHtmlAnchors("html")(tree).insideAnchor
      : undefined;
  block(tree);
  return { text, sources, blocks, formulas, named, escapes, addresses };
}

export function readAloudText(markdown: string, skipCodeBlocks: boolean, words?: ReadAloudWords) {
  return readAloudSpeech(markdown, skipCodeBlocks, words).text;
}

/** Splits at sentence ends below `limit`; `start` is each piece's offset in `text`. */
export function splitReadAloudSpans(text: string, limit = 3500) {
  const spans: Array<{ readonly start: number; readonly text: string }> = [];
  let rest = text.trim();
  let offset = text.length - text.trimStart().length;
  while (rest.length > limit) {
    const part = rest.slice(0, limit);
    let at = 0;
    for (const match of rest.slice(0, limit + 1).matchAll(CHUNK_END)) {
      const end = match.index + match[0].length;
      if (end <= limit) at = end;
    }
    if (!at) at = part.lastIndexOf(" ");
    if (at <= 0) at = limit;
    if (/[\uD800-\uDBFF]/.test(rest[at - 1] ?? "")) at--;
    spans.push({ start: offset, text: rest.slice(0, at).trim() });
    const next = rest.slice(at);
    rest = next.trim();
    offset += at + next.length - next.trimStart().length;
  }
  if (rest) spans.push({ start: offset, text: rest });
  return spans;
}

// Longer lead-ins delay the word picked by more speech than they are worth.
const MAX_LEAD_IN = 400;

/**
 * Whether `matched`, a period and the spaces after it at `index`, belongs to a short form, as in
 * "e.g. this", and so ends no sentence.
 */
export function isAbbreviationPeriod(text: string, index: number, matched: string) {
  if (!PERIOD_AND_SPACES.test(matched)) return false;
  const before = text.slice(Math.max(0, index - 48), index);
  const next = text.slice(index + matched.length, index + matched.length + 2);
  if (ABBREVIATION.test(before)) return !STREET_DRIVE.test(before);
  return (
    (NUMBER_ABBREVIATION.test(before) && /^\d/.test(next)) ||
    SPACED_ABBREVIATION.test(`${before.slice(-2)}.${next}`)
  );
}

/**
 * Where to start speech that should be heard from offset `at`: the start of its sentence, so the
 * voice reads the word in context, unless that sentence runs too long before it.
 */
export function readAloudSentenceStart(text: string, at: number) {
  const prefix = text.slice(0, at);
  let start = 0;
  for (const match of prefix.matchAll(RESTART_END))
    if (!isAbbreviationPeriod(text, match.index, match[0])) start = match.index + match[0].length;
  return at - start > MAX_LEAD_IN ? at : start;
}

/** Where each sentence of `text` ends, after the space that follows it; the last is its length. */
export function readAloudSentenceEnds(text: string) {
  const ends: number[] = [];
  for (const match of text.matchAll(RESTART_END)) {
    if (isAbbreviationPeriod(text, match.index, match[0])) continue;
    const end = match.index + match[0].length;
    if (end < text.length && text.slice(ends.at(-1) ?? 0, end).trim()) ends.push(end);
  }
  return [...ends, text.length];
}

export function splitReadAloudText(text: string, limit = 3500) {
  return splitReadAloudSpans(text, limit).map((span) => span.text);
}

/** The word of `text` that holds `index`, such as a speech boundary. */
export function spokenWordAt(text: string, index: number) {
  let at = Math.max(0, Math.min(index, text.length));
  while (at < text.length && SPACE.test(text.charAt(at))) at++;
  let start = at;
  let end = at;
  while (start > 0 && !SPACE.test(text.charAt(start - 1))) start--;
  while (end < text.length && !SPACE.test(text.charAt(end))) end++;
  for (const word of text.slice(start, end).matchAll(WORD))
    if (start + word.index + word[0].length > at)
      return { start: start + word.index, end: start + word.index + word[0].length };
  return { start, end };
}

/**
 * A word as a renderer finds it: the text shown for it and how many times that text appears
 * earlier in its block. Renderers search their own text, which can differ from the markdown.
 */
export interface ReadAloudCue {
  readonly text: string;
  readonly occurrence: number;
}

/** What is being read, as markdown offsets plus cues for renderers that search their text. */
export interface ReadAloudPosition {
  /** `first` and `last` are null for a block shown only as math, such as a block formula. */
  readonly block: {
    readonly start: number;
    readonly end: number;
    readonly first: ReadAloudCue | null;
    readonly last: ReadAloudCue | null;
  };
  /** `cue` is null for a word spoken for a formula, which renderers show as math. */
  readonly word: {
    readonly start: number;
    readonly end: number;
    readonly cue: ReadAloudCue | null;
  };
}

const occurrences = (text: string, find: string) => {
  let count = 0;
  for (let at = text.indexOf(find); at !== -1; at = text.indexOf(find, at + find.length)) count++;
  return count;
};

interface BlockCues {
  readonly edges: ReadAloudPosition["block"];
  /** The block's shown text, and how much of it comes before each spoken offset in the block. */
  readonly shown: string;
  readonly shownBefore: ReadonlyArray<number>;
}

const blockCues = new WeakMap<ReadAloudBlock, BlockCues>();

/** The block and word at a spoken range, or null when the range has no markdown source. */
export function readAloudPosition(
  speech: ReadAloudSpeech,
  spokenStart: number,
  spokenEnd: number,
): ReadAloudPosition | null {
  const block = speech.blocks.find(
    (entry) => spokenStart >= entry.spokenStart && spokenStart < entry.spokenEnd,
  );
  if (!block) return null;
  // A rendered formula or a named symbol is no text a renderer can search, so cues leave it out.
  const hidden = [...speech.formulas, ...speech.named];
  const shownAt = (index: number) => {
    const source = speech.sources[index] ?? ADDED;
    return source !== ADDED && !hidden.some((range) => source >= range.start && source < range.end);
  };
  const rangeAt = (ranges: ReadAloudSpeech["escapes"], index: number) => {
    const source = speech.sources[index] ?? ADDED;
    return ranges.find((range) => source >= range.start && source < range.end);
  };
  const escapeAt = (index: number) => rangeAt(speech.escapes, index);
  const addressAt = (index: number) => rangeAt(speech.addresses, index);
  // An escaped name shows once, at its first spoken character.
  const shownText = (index: number) => {
    const escape = escapeAt(index);
    if (!escape) return speech.text[index] ?? "";
    return index > block.spokenStart && escapeAt(index - 1) === escape ? "" : escape.text;
  };
  const shown = (start: number, end: number) => {
    let result = "";
    for (let index = start; index < end; index++) if (shownAt(index)) result += shownText(index);
    return result;
  };
  let cached = blockCues.get(block);
  // Built once per block so a word's occurrence count does not rebuild the block's prefix.
  let blockShown = cached?.shown ?? "";
  let shownBefore = cached?.shownBefore;
  if (!shownBefore) {
    const before: number[] = [];
    for (let index = block.spokenStart; index < block.spokenEnd; index++) {
      before.push(blockShown.length);
      // A shortened address shows in full: its own words count what is said, later ones its label.
      const address = addressAt(index);
      if (address && addressAt(index - 1) !== address) blockShown += address.text;
      if (address) continue;
      if (shownAt(index)) blockShown += shownText(index);
      // Renderers break their text between cells and lines, said as an added comma or newline.
      else if (speech.sources[index] === ADDED && /[,\n]/.test(speech.text.charAt(index)))
        blockShown += "\n";
    }
    shownBefore = before;
  }
  const cue = (from: number, end: number) => {
    // A word in an escaped name is cued by the whole name, from where the name starts.
    let start = from;
    const escape = escapeAt(start);
    while (escape && start > block.spokenStart && escapeAt(start - 1) === escape) start--;
    const text = shown(start, end);
    let said = start;
    while (addressAt(said) && addressAt(said - 1) === addressAt(said)) said--;
    const before = blockShown.slice(0, shownBefore[said - block.spokenStart]) + shown(said, start);
    return text ? { text, occurrence: occurrences(before, text) } : undefined;
  };
  // The block's outermost words with shown text, past any formula at either end. A mark the reply
  // sets apart at the end, as in "prêt ?", is in many blocks; the word before it finds this one.
  if (!cached) {
    const spoken = speech.text.slice(block.spokenStart, block.spokenEnd);
    const words = [...spoken.replace(/(?:\s[,.;:!?…]+)+$/, "").matchAll(/\S+/g)];
    const edge = (ordered: typeof words) => {
      for (const word of ordered) {
        const start = block.spokenStart + word.index;
        const found = cue(start, start + word[0].length);
        if (found) return found;
      }
      return null;
    };
    const edges = {
      start: block.sourceStart,
      end: block.sourceEnd,
      first: edge(words),
      last: edge([...words].reverse()),
    };
    cached = { edges, shown: blockShown, shownBefore };
    blockCues.set(block, cached);
  }
  const word = sourceRange(speech.sources.slice(spokenStart, spokenEnd));
  if (word.start >= word.end) return null;
  return {
    block: cached.edges,
    word: {
      ...word,
      cue: cue(spokenStart, spokenEnd) ?? null,
    },
  };
}

/** A UTF-16 range of the text a renderer shows. */
export interface ReadAloudTextRange {
  readonly start: number;
  readonly end: number;
}

type ComparedWord = ReadAloudTextRange & { readonly key: string };

/** How far ahead a word may be found before the match is resynchronized on a run of words. */
const ALIGN_WINDOW = 8;
const RESYNC_RUN = 3;

/** Words of `text` compared by letters and digits only, so markup and punctuation do not count. */
function comparedWords(text: string): ComparedWord[] {
  const words: ComparedWord[] = [];
  for (const match of text.matchAll(WORD)) {
    const key = match[0].toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    if (key) words.push({ key, start: match.index, end: match.index + match[0].length });
  }
  return words;
}

/**
 * The shown word each spoken word appears as, or -1. Matches move forward; a skip needs the next
 * words to agree, and a lost match resyncs on the next run of equal words anywhere ahead.
 */
function alignWords(spoken: ReadonlyArray<ComparedWord>, shown: ReadonlyArray<ComparedWord>) {
  const anchors = Array.from(spoken, () => -1);
  const agrees = (from: number, to: number, length: number) => {
    for (let offset = 0; offset < length; offset++) {
      const a = spoken[from + offset];
      const b = shown[to + offset];
      if (!a || !b) return offset > 0;
      if (a.key !== b.key) return false;
    }
    return true;
  };
  type ResyncBucket = { readonly positions: number[]; cursor: number };
  // Fall back to a lazy `RESYNC_RUN`-gram index once linear resync scanning exceeds a small
  // budget, keeping short/local resyncs allocation-free while preventing O(N * M) scans on long
  // divergent replies. Keys hold only letters/digits, so spaces cannot collide, and cursors
  // advance monotonically with `j`.
  let resyncIndex: Map<string, ResyncBucket> | null = null;
  let resyncSteps = 0;
  const resyncKey = (words: ReadonlyArray<ComparedWord>, from: number) => {
    let key = words[from]!.key;
    for (let offset = 1; offset < RESYNC_RUN; offset++) key += ` ${words[from + offset]!.key}`;
    return key;
  };
  const findResync = (from: number, after: number): number => {
    if (from + RESYNC_RUN > spoken.length) {
      for (let at = after + 1; at < shown.length; at++) {
        if (agrees(from, at, RESYNC_RUN)) return at;
      }
      return -1;
    }
    if (resyncIndex === null) {
      let at = after + 1;
      for (; at < shown.length && resyncSteps < 256; at++) {
        resyncSteps++;
        if (agrees(from, at, RESYNC_RUN)) return at;
      }
      if (at >= shown.length) return -1;
      resyncIndex = new Map();
      for (let pos = after + 1; pos + RESYNC_RUN <= shown.length; pos++) {
        const key = resyncKey(shown, pos);
        const bucket = resyncIndex.get(key);
        if (bucket) bucket.positions.push(pos);
        else resyncIndex.set(key, { positions: [pos], cursor: 0 });
      }
    }
    const bucket = resyncIndex.get(resyncKey(spoken, from));
    if (bucket) {
      while (bucket.cursor < bucket.positions.length && bucket.positions[bucket.cursor]! <= after) {
        bucket.cursor++;
      }
      const match = bucket.positions[bucket.cursor];
      if (match !== undefined) return match;
    }
    for (let at = Math.max(after + 1, shown.length - RESYNC_RUN + 1); at < shown.length; at++) {
      if (agrees(from, at, RESYNC_RUN)) return at;
    }
    return -1;
  };
  let i = 0;
  let j = 0;
  // A lone equal word is trusted only right after a match; elsewhere "the" would match anywhere.
  let synced = false;
  while (i < spoken.length && j < shown.length) {
    let next: { i: number; j: number } | null = null;
    for (let distance = 0; distance <= ALIGN_WINDOW && !next; distance++)
      for (let skip = 0; skip <= distance && !next; skip++)
        if (agrees(i + skip, j + distance - skip, distance === 0 && synced ? 1 : 2))
          next = { i: i + skip, j: j + distance - skip };
    if (!next) {
      const at = findResync(i, j);
      if (at !== -1) next = { i, j: at };
    }
    synced = next !== null;
    if (!next) {
      i++;
      continue;
    }
    anchors[next.i] = next.j;
    i = next.i + 1;
    j = next.j + 1;
  }
  return anchors;
}

/** How a renderer shows the reply: `math` when it draws formulas rather than their TeX. */
export interface ReadAloudShownOptions {
  readonly math?: boolean;
}

/**
 * The reply's spoken words, the words `shown` holds, and the shown word each spoken one matched.
 * Formulas drawn as math and symbols read as names show no words, so both are left out of the match.
 */
function matchShown(markdown: string, shown: string, math: boolean) {
  // A bare path is matched as written: a renderer shows it whole or as a chip with no words, and
  // the words said for it, such as "line", would match prose that happens to hold them. So would
  // the decoded words of an address, which shows escaped.
  const speech = speechOf(markdown, false, {}, false);
  const formulas = math ? markdownMathRanges(markdown) : [];
  const overlapsFormula = (start: number, end: number) => {
    if (formulas.length === 0 || !(start < end)) return false;
    let low = 0;
    let high = formulas.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (formulas[mid]!.end > start) high = mid;
      else low = mid + 1;
    }
    const range = formulas[low];
    return range !== undefined && range.start < end;
  };
  const named = new Set<number>();
  for (const range of speech.named) for (let at = range.start; at < range.end; at++) named.add(at);
  // Punctuation can sit in the same word as a name, as in "(↩)", so only what is compared counts.
  const isNamed = (word: ComparedWord) => {
    for (let at = word.start; at < word.end; at++)
      if (/[\p{L}\p{N}]/u.test(speech.text.charAt(at)))
        return named.has(speech.sources[at] ?? ADDED);
    return false;
  };
  const spoken = comparedWords(speech.text).map((word) => {
    const { start: sourceStart, end: sourceEnd } = sourceRange(
      speech.sources.slice(word.start, word.end),
    );
    const unshown = overlapsFormula(sourceStart, sourceEnd) || (named.size > 0 && isNamed(word));
    return { ...word, sourceStart, sourceEnd, unshown };
  });
  const shownWords = comparedWords(shown);
  const matchable = spoken.flatMap((word, index) => (word.unshown ? [] : [index]));
  const matched = alignWords(
    matchable.map((index) => spoken[index]!),
    shownWords,
  );
  const anchors = Array.from(spoken, () => -1);
  matchable.forEach((index, at) => {
    anchors[index] = matched[at] ?? -1;
  });
  return { spoken, shownWords, anchors };
}

let lastAlignment:
  | { markdown: string; shown: string; math: boolean; value: ReturnType<typeof matchShown> }
  | undefined;

/** `matchShown`, keeping the last match for the next highlight, tap, or selection. */
function alignShown(markdown: string, shown: string, { math = false }: ReadAloudShownOptions) {
  if (
    lastAlignment?.markdown === markdown &&
    lastAlignment.shown === shown &&
    lastAlignment.math === math
  )
    return lastAlignment.value;
  const value = matchShown(markdown, shown, math);
  if (markdown.length <= MAX_CACHED_CHARS && shown.length <= MAX_CACHED_CHARS)
    lastAlignment = { markdown, shown, math, value };
  return value;
}

/** The line of `text` around `range`: where renderers put each paragraph, item, and row. */
function shownLine(text: string, range: ReadAloudTextRange): ReadAloudTextRange {
  const end = text.indexOf("\n", range.end);
  return {
    start: text.lastIndexOf("\n", range.start - 1) + 1,
    end: end === -1 ? text.length : end,
  };
}

/**
 * Finds what read aloud is reading in a renderer's own text, such as a native view that reports
 * the text it shows but not where it came from in the markdown. The reply's words are matched to
 * the shown words in order. Words shown some other way, such as a formula, a file chip, or an
 * emoji, are found between the matched words around them; the block is its whole lines.
 */
export function readAloudShownText(
  markdown: string,
  shown: string,
  options: ReadAloudShownOptions = {},
) {
  const { spoken, shownWords, anchors } = alignShown(markdown, shown, options);
  const matched = (index: number) => shownWords[anchors[index] ?? -1];
  const span = (inside: (word: (typeof spoken)[number]) => boolean): ReadAloudTextRange | null => {
    let start = Infinity;
    let end = -Infinity;
    let first = -1;
    let last = -1;
    spoken.forEach((word, index) => {
      if (!inside(word)) return;
      if (first === -1) first = index;
      last = index;
      const match = matched(index);
      if (!match) return;
      start = Math.min(start, match.start);
      end = Math.max(end, match.end);
    });
    if (start < end) return { start, end };
    if (first === -1) return null;
    // None of them matched: what shows between the matched words around them, on one line.
    let before = 0;
    for (let index = first - 1; index >= 0 && !before; index--) before = matched(index)?.end ?? 0;
    let after = shown.length;
    for (let index = last + 1; index < spoken.length && after === shown.length; index++)
      after = matched(index)?.start ?? shown.length;
    const between = shown.slice(before, after);
    const lead = between.length - between.trimStart().length;
    const text = between.trim();
    return text && !text.includes("\n")
      ? { start: before + lead, end: before + lead + text.length }
      : null;
  };
  return (position: ReadAloudPosition) => {
    const word = span(
      (entry) => entry.sourceStart < position.word.end && entry.sourceEnd > position.word.start,
    );
    const block =
      span(
        (entry) =>
          entry.sourceStart >= position.block.start && entry.sourceEnd <= position.block.end,
      ) ?? word;
    return { block: block && shownLine(shown, block), word };
  };
}

/**
 * The markdown offset of the first word a renderer shows at or after `offset` of its text `shown`,
 * such as the place a user taps, or null when no later word matches the reply.
 */
export function readAloudSourceAtShown(
  markdown: string,
  shown: string,
  offset: number,
  options: ReadAloudShownOptions = {},
) {
  const { spoken, shownWords, anchors } = alignShown(markdown, shown, options);
  for (const [index, word] of spoken.entries()) {
    const match = shownWords[anchors[index] ?? -1];
    if (match && match.end > offset) return word.sourceStart;
  }
  return null;
}

/**
 * Where a tap at `offset` of a renderer's text `shown` reads from: the word there or next on its
 * line (`word`), else the line's block, as the markdown offset of a word in it. Null when nothing
 * on the line matches the reply.
 */
export function readAloudTapAtShown(
  markdown: string,
  shown: string,
  offset: number,
  options: ReadAloudShownOptions = {},
) {
  const { spoken, shownWords, anchors } = alignShown(markdown, shown, options);
  const line = shownLine(shown, { start: offset, end: offset });
  let block: number | null = null;
  for (const [index, word] of spoken.entries()) {
    const match = shownWords[anchors[index] ?? -1];
    if (!match || match.start < line.start || match.end > line.end) continue;
    if (match.end > offset) return { from: word.sourceStart, word: true };
    block ??= word.sourceStart;
  }
  return block === null ? null : { from: block, word: false };
}

/** The first spoken block that ends after markdown offset `from`: where reading from it starts. */
export function readAloudBlockFrom(speech: ReadAloudSpeech, from: number) {
  return speech.blocks.find((block) => block.sourceEnd > from);
}

// As often as dictation's meter and with its smoothing. Speech audio is mastered quieter than a
// close microphone, so it is scaled up more to fill the same waveform.
/** How often the read-aloud meter moves, wherever the loudness is measured. */
export const READ_ALOUD_LEVEL_INTERVAL_MS = 50;
const READ_ALOUD_LEVEL_GAIN = 8;
const READ_ALOUD_LEVEL_ATTACK = Math.exp(-READ_ALOUD_LEVEL_INTERVAL_MS / 75);
const READ_ALOUD_LEVEL_RELEASE = Math.exp(-READ_ALOUD_LEVEL_INTERVAL_MS / 200);

/** The meter's level, from 0 to 1, for audio whose samples (-1 to 1) average `meanSquare`. */
export function readAloudLevel(meanSquare: number) {
  return Math.min(1, Math.sqrt(meanSquare) * READ_ALOUD_LEVEL_GAIN) || 0;
}

/** Eases the meter from `previous` toward `target`: quick to rise, slower to fall. */
export function smoothReadAloudLevel(previous: number, target: number) {
  return (
    target +
    (previous - target) * (target > previous ? READ_ALOUD_LEVEL_ATTACK : READ_ALOUD_LEVEL_RELEASE)
  );
}
