import type { Processor } from "unified";
import { decodeString } from "micromark-util-decode-string";
import { markdownWithDriveFolderLinks, UNFINISHED_DRIVE_PATH } from "./markdownLinks.ts";
import { isWindowsAbsolutePath } from "./path.ts";

interface DestinationCompileContext {
  readonly stack: ReadonlyArray<{ readonly type: string; url?: string }>;
  resume(): string;
  sliceSerialize(token: unknown): string;
}

function keepWindowsPathDestination(this: DestinationCompileContext, token: unknown) {
  const decoded = this.resume();
  const authored = this.sliceSerialize(token);
  const node = this.stack.at(-1);
  if (node)
    node.url = isWindowsAbsolutePath(authored)
      ? decodeString(authored.replaceAll("\\", "\\\\"))
      : decoded;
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
 * Windows paths keep the text as written, and so do escapes inside drive paths. A drive folder
 * link that ends in `\` is closed before parsing, so this must follow `remarkParse`.
 */
export function remarkKeepWindowsPaths(this: Processor) {
  const parse = this.parser;
  if (parse) this.parser = (document, file) => parse(markdownWithDriveFolderLinks(document), file);
  (this.data().fromMarkdownExtensions ??= []).push({
    exit: {
      resourceDestinationString: keepWindowsPathDestination,
      definitionDestinationString: keepWindowsPathDestination,
      characterEscape: keepWindowsPathEscape,
    },
  });
}
