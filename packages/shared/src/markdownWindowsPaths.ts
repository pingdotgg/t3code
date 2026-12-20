import type { Processor } from "unified";
import { decodeString } from "micromark-util-decode-string";
import { groupedDriveDestinations, UNFINISHED_DRIVE_PATH } from "./markdownLinks.ts";
import { isWindowsAbsolutePath } from "./path.ts";

interface DestinationCompileContext {
  readonly stack: ReadonlyArray<{ readonly type: string; url?: string }>;
  resume(): string;
  sliceSerialize(token: unknown): string;
}

const windowsPathDestination = (
  context: DestinationCompileContext,
  token: unknown,
  authoredGroups?: GroupedSource["authored"],
) => {
  const decoded = context.resume();
  const parsed = context.sliceSerialize(token);
  const authored = authoredGroups?.get(parsed) ?? parsed;
  const node = context.stack.at(-1);
  if (node)
    node.url = isWindowsAbsolutePath(authored)
      ? decodeString(authored.replaceAll("\\", "\\\\"))
      : decoded;
  return authored !== parsed;
};

interface GroupedSource {
  readonly document: string;
  /** The authored destination for each one micromark is given. */
  readonly authored: ReadonlyMap<string, string>;
  readonly count: number;
}

/**
 * micromark reads the `\(` in `[a](C:\app\(group)\a.ts)` as an escape and ends the link at the
 * `)` after `group`. In a drive path `/` separates as well, and `/(group)` is a balanced group
 * to micromark, so it parses a copy with that spelling. The copy is as long as the source,
 * which keeps every position.
 */
function groupedSource(document: string): GroupedSource | null {
  const destinations = groupedDriveDestinations(document);
  if (destinations.length === 0) return null;
  const authored = new Map<string, string>();
  let copy = "";
  let copied = 0;
  for (const { start, end } of destinations) {
    const destination = document.slice(start, end);
    let readable = "";
    let depth = 0;
    for (let index = 0; index < destination.length; index++) {
      const char = destination[index]!;
      const next = destination[index + 1];
      if (char === "(") depth += 1;
      else if (char === ")") depth -= 1;
      if (char !== "\\") readable += char;
      else if (next === "(" || (next === ")" && depth > 0)) readable += "/";
      else if (next === "\\" || next === ")") readable += char + destination[++index]!;
      else readable += char;
    }
    authored.set(readable, destination);
    copy += document.slice(copied, start) + readable;
    copied = end;
  }
  return { document: copy + document.slice(copied), authored, count: destinations.length };
}

interface EscapeCompileContext {
  readonly stack: ReadonlyArray<{
    readonly type: string;
    children?: Array<{ type: string; value?: string }>;
  }>;
}

const WHITESPACE = /\s/g;
// Text nodes only grow by appending while parsing, so each one is scanned for whitespace once.
const wordScans = new WeakMap<object, { scannedTo: number; wordStart: number }>();

function keepWindowsPathEscape(this: EscapeCompileContext) {
  const text = this.stack.at(-1)?.children?.at(-1);
  if (text?.type !== "text" || text.value === undefined) return;
  let scan = wordScans.get(text);
  if (!scan) wordScans.set(text, (scan = { scannedTo: 0, wordStart: 0 }));
  WHITESPACE.lastIndex = scan.scannedTo;
  while (WHITESPACE.exec(text.value)) scan.wordStart = WHITESPACE.lastIndex;
  // A prose path cannot cross whitespace, so preceding words cannot affect this escape.
  const end = text.value.length - 1;
  if (UNFINISHED_DRIVE_PATH.test(text.value.slice(scan.wordStart, end))) {
    text.value = `${text.value.slice(0, end)}\\${text.value.slice(end)}`;
  } else if (text.value[end] === ":") {
    // An escaped colon (`C\:`) opts out of drive-path escaping for later escapes in this word.
    scan.wordStart = text.value.length;
  }
  scan.scannedTo = text.value.length;
}

function keepWindowsProsePathEscape(this: EscapeCompileContext) {
  // Destinations, titles, and labels are buffered in a fragment.
  if (this.stack.at(-1)?.type !== "fragment") keepWindowsPathEscape.call(this);
}

/**
 * Keeps escapes inside drive paths in prose only, for parsers that already escape Windows
 * destinations themselves. Prose paths end at whitespace: past that, nothing tells a path
 * from a sentence, and `C:\x and \*this\*` must still read `*this*`.
 */
export function remarkKeepWindowsProsePaths(this: Processor) {
  (this.data().fromMarkdownExtensions ??= []).push({
    exit: { characterEscape: keepWindowsProsePathEscape },
  });
}

/**
 * CommonMark reads the `\.` in `C:\me\.t3\shot.png` as an escape. Every backslash in a
 * Windows path is a separator, so link, image, and definition destinations that are
 * Windows paths keep the text as written, and so do escapes inside drive paths.
 */
export function remarkKeepWindowsPaths(this: Processor) {
  let groups: GroupedSource | undefined;
  let kept = 0;
  function keepDestination(this: DestinationCompileContext, token: unknown) {
    if (windowsPathDestination(this, token, groups?.authored)) kept += 1;
  }
  (this.data().fromMarkdownExtensions ??= []).push({
    exit: {
      resourceDestinationString: keepDestination,
      definitionDestinationString: keepDestination,
      characterEscape: keepWindowsPathEscape,
    },
  });
  const parse = this.parser;
  if (!parse) return;
  this.parser = (document, file) => {
    groups = groupedSource(document) ?? undefined;
    if (!groups) return parse(document, file);
    kept = 0;
    try {
      const tree = parse(groups.document, file);
      // A destination micromark did not read as one would show its `/` as text.
      if (kept >= groups.count) return tree;
    } finally {
      groups = undefined;
    }
    return parse(document, file);
  };
}
