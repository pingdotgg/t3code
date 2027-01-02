import type { Nodes, Root } from "mdast";
import type { Processor } from "unified";
import { decodeString } from "micromark-util-decode-string";
import { bareMarkdownLinkDestinationEnd, UNFINISHED_DRIVE_PATH } from "./markdownLinks.ts";
import { isWindowsAbsolutePath, isWindowsDrivePath } from "./path.ts";

interface DestinationCompileContext {
  readonly stack: ReadonlyArray<{ readonly type: string; url?: string }>;
  resume(): string;
  sliceSerialize(token: unknown): string;
}

const windowsDestinationUrl = (authored: string) => decodeString(authored.replaceAll("\\", "\\\\"));

// Authored link and image destinations micromark may have ended at the `)` of a drive path's `\(`.
// The text, not the token, is kept: an insight reparse moves offsets but restores node positions.
const groupedDestinations = new WeakMap<object, string>();

function keepWindowsPathDestination(this: DestinationCompileContext, token: unknown) {
  const decoded = this.resume();
  const authored = this.sliceSerialize(token);
  const node = this.stack.at(-1);
  if (!node) return;
  node.url = isWindowsAbsolutePath(authored) ? windowsDestinationUrl(authored) : decoded;
  if (node.type !== "definition" && isWindowsDrivePath(authored) && authored.includes("\\("))
    groupedDestinations.set(node, authored);
}

/**
 * micromark reads the `\(` in `[a](C:\app\(group)\a.ts)` as an escape, so the link ends at the
 * `)` after `group` and the rest of the path shows as text. Words, the web renderer, and
 * `bareMarkdownLinkDestinationEnd` keep the whole path, so such a link takes the rest back.
 */
function joinGroupedDestinations(tree: Root, source: string) {
  const visit = (parent: Nodes) => {
    if (!("children" in parent)) return;
    const children: Nodes[] = parent.children;
    for (let index = 0; index < children.length; index++) {
      const node = children[index]!;
      visit(node);
      const authored = groupedDestinations.get(node);
      const position = node.position;
      if (!authored || (node.type !== "link" && node.type !== "image") || !position?.end.offset)
        continue;
      // Only a bare destination without a title, ended by the link's own `)`, can have been cut.
      const close = position.end.offset - 1;
      const start = close - authored.length;
      if (source[close] !== ")" || source.slice(start, close) !== authored) continue;
      const end = bareMarkdownLinkDestinationEnd(source, start);
      if (end === null || end <= close || source[end] !== ")") continue;
      // The rest parsed as the siblings up to the path's own `)`, the last maybe a longer text.
      let count = 0;
      let at = close + 1;
      let next = children[index + 1];
      while (
        next?.position?.start.offset === at &&
        (next.position.end.offset ?? Infinity) <= end + 1
      ) {
        at = next.position.end.offset!;
        next = children[index + 2 + count++];
      }
      // Its text is decoded, so the escapes in `\_layout.tsx` or `\[id]` must be decoded to match.
      const cut = at > end ? "" : decodeString(source.slice(at, end + 1));
      if (
        cut &&
        (next?.type !== "text" || next.position?.start.offset !== at || !next.value.startsWith(cut))
      )
        continue;
      node.url = windowsDestinationUrl(source.slice(start, end));
      // The rest is part of a destination, so it has no line ending.
      const joined = {
        line: position.end.line,
        column: position.end.column + end - close,
        offset: end + 1,
      };
      position.end = joined;
      children.splice(index + 1, count);
      if (cut && next?.type === "text") {
        next.value = next.value.slice(cut.length);
        if (next.value) next.position!.start = joined;
        else children.splice(index + 1, 1);
      }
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
