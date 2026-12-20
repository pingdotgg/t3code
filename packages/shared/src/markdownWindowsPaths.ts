import type { Nodes, Root } from "mdast";
import type { Processor } from "unified";
import { decodeString } from "micromark-util-decode-string";
import { bareMarkdownLinkDestinationEnd, UNFINISHED_DRIVE_PATH } from "./markdownLinks.ts";
import { isWindowsAbsolutePath, isWindowsDrivePath } from "./path.ts";

interface DestinationToken {
  readonly start: { readonly offset: number };
  readonly end: { readonly offset: number };
}

interface DestinationCompileContext {
  readonly stack: ReadonlyArray<{ readonly type: string; url?: string }>;
  resume(): string;
  sliceSerialize(token: DestinationToken): string;
}

const windowsDestinationUrl = (authored: string) => decodeString(authored.replaceAll("\\", "\\\\"));

// Link and image destinations micromark may have ended at the `)` of a `\(` in a drive path.
const groupedDestinations = new WeakMap<object, DestinationToken>();

function keepWindowsPathDestination(this: DestinationCompileContext, token: DestinationToken) {
  const decoded = this.resume();
  const authored = this.sliceSerialize(token);
  const node = this.stack.at(-1);
  if (!node) return;
  node.url = isWindowsAbsolutePath(authored) ? windowsDestinationUrl(authored) : decoded;
  if (node.type !== "definition" && isWindowsDrivePath(authored) && authored.includes("\\("))
    groupedDestinations.set(node, token);
}

/**
 * micromark reads the `\(` in `[a](C:\app\(group)\a.ts)` as an escape, so the link ends at the
 * `)` after `group` and the rest of the path shows as text. Words, the web renderer, and
 * `bareMarkdownLinkDestinationEnd` keep the whole path, so such a link takes the text back.
 */
function joinGroupedDestinations(tree: Root, source: string) {
  const visit = (parent: Nodes) => {
    if (!("children" in parent)) return;
    const children: Nodes[] = parent.children;
    for (let index = 0; index < children.length; index++) {
      const node = children[index]!;
      visit(node);
      const token = groupedDestinations.get(node);
      const next = children[index + 1];
      if (!token || (node.type !== "link" && node.type !== "image") || next?.type !== "text")
        continue;
      // Only a destination without a title, ended by the link's own `)`, can have been cut.
      const close = token.end.offset;
      const start = next.position?.start;
      if (source[token.start.offset - 1] === "<" || node.position?.end.offset !== close + 1)
        continue;
      const end = bareMarkdownLinkDestinationEnd(source, token.start.offset);
      const rest = end === null ? "" : source.slice(close + 1, end + 1);
      if (
        end === null ||
        source[end] !== ")" ||
        start?.offset !== close + 1 ||
        !next.value.startsWith(rest)
      )
        continue;
      node.url = windowsDestinationUrl(source.slice(token.start.offset, end));
      const joined = { line: start.line, column: start.column + rest.length, offset: end + 1 };
      node.position.end = joined;
      next.value = next.value.slice(rest.length);
      if (next.value) next.position!.start = joined;
      else children.splice(index + 1, 1);
    }
  };
  visit(tree);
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
  (this.data().fromMarkdownExtensions ??= []).push({
    exit: {
      resourceDestinationString: keepWindowsPathDestination,
      definitionDestinationString: keepWindowsPathDestination,
      characterEscape: keepWindowsPathEscape,
    },
  });
  return (tree: Root, file: { value: unknown }) => {
    // Positions skip the one leading BOM the parser consumes.
    const source = String(file.value).replace(/^\uFEFF/, "");
    if (source.includes("\\(")) joinGroupedDestinations(tree, source);
  };
}
