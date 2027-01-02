// AGENTS, STOP ADDING A FRICKING REGEX FOR EVERY CLI THAT PRINTS A FILE PATH.
// IF YOUR FIX NEEDS TO KNOW WHICH TOOL PRINTED THE LINE, DON'T ADD IT HERE.

import { parseFileUrlHref, resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { isMacPlatform } from "@t3tools/shared/keybindings";

export type TerminalLinkKind = "url" | "path";

export interface TerminalLinkMatch {
  kind: TerminalLinkKind;
  text: string;
  start: number;
  end: number;
}

export interface TerminalBufferLineLike {
  readonly isWrapped?: boolean;
  translateToString(trimRight?: boolean): string;
}

export interface WrappedTerminalLinkLineSegment {
  bufferLineNumber: number;
  text: string;
  startIndex: number;
  endIndex: number;
}

export interface WrappedTerminalLinkLine {
  text: string;
  segments: ReadonlyArray<WrappedTerminalLinkLineSegment>;
}

// Persian and other scripts join letters with zero-width characters.
const WORD = String.raw`\p{L}\p{M}\p{N}_\u200C\u200D`;
const URL_PATTERN = new RegExp(
  String.raw`https?://(?:[${WORD}\-.~:/?#@!$&*+,;=%]|\([^\s()]*\)|\[[^\s[\]]*\])+(?<![.,:;!?*])`,
  "giu",
);
const FILE_URL_PATTERN = /file:\/\/[^\s"'`<>()]+(?<![.,:;!?*])/giu;

const FIRST_CHAR = String.raw`[${WORD}.~@$+\-]`;
const TOKEN_START = String.raw`(?<![${WORD}.~@$+\-/\\])`;
// Route folders such as `[id]` and `(home)` are part of a path; `a.ts[4]` and `a.ts(3,7)` are not.
const ROUTE_PART = String.raw`(?:\[{1,2}[${WORD}.\-]+\]{1,2}(?=[${WORD}./\\\-])|\([${WORD}.\-]+\)(?=[/\\]))`;
// Next.js puts `(.)`, `(..)` or `(...)` in front of the folder name of an intercepting route.
const INTERCEPT = String.raw`(?:(?:\(\.{1,3}\)){1,9}(?=[${WORD}\-([]))?`;
const PATH_CHAR = String.raw`(?:[${WORD}.~@$+\-#=%]|${ROUTE_PART})`;
const LINE_AND_COLUMN = String.raw`(?::\d+){0,2}`;
// `dir/file`, `/dir`, `~/dir`, `../..` or `C:\dir`, or a lone `file.ext` that a position follows.
const PATH_PATTERN = new RegExp(
  String.raw`${TOKEN_START}(${INTERCEPT}${ROUTE_PART}?)(?:(?:[A-Za-z]:|${FIRST_CHAR}+)?(?:[/\\]${INTERCEPT}${PATH_CHAR}+)+(?:(?<!\.)|(?<=[/\\]\.{1,2}))|${FIRST_CHAR}*\.\p{L}[${WORD}]*(?=:\d|\(\d+[,:)]|[,:]?(?: on)? line \d))${LINE_AND_COLUMN}`,
  "gu",
);
const INNER_APOSTROPHE_PATTERN = new RegExp(`(?<=[${WORD}])’(?=[${WORD}])`, "gu");
const QUOTED_PATTERN = new RegExp(
  String.raw`(?<![${WORD}])(["'\x60])((?:(?!\1).)*?(?:[/\\](?:(?!\1).)*|\.\p{L}[${WORD}]*${LINE_AND_COLUMN}))\1(?![${WORD}])`,
  "gu",
);
// An unquoted path from a root may hold spaces, up to its file extension.
const SPACED_PATTERN = new RegExp(
  String.raw`${TOKEN_START}(?:[A-Za-z]:|~|\.{1,2})?[/\\](?:[^\s:"'\x60<>|]| (?=[\p{L}\p{N}([]))+?\.\p{L}[${WORD}]*(?=\.?(?:[\s:,;()\]]|$))${LINE_AND_COLUMN}`,
  "gu",
);
// `(3,7)`, `(3:7)` or `(3)`, or `, line 3`, ` on line 3` and `: line 3`, right after a path.
const POSITION_AFTER_PATH_PATTERN =
  /^(?:\((\d+)(?:[,:] ?(\d+))?\)|["'`]?[,:]?(?: on)? line (\d+)\b)/u;

/** The links on a line. Matches may overlap; the first one that names a file is the link. */
export function extractTerminalLinks(line: string): TerminalLinkMatch[] {
  const links: TerminalLinkMatch[] = [];
  for (const { 0: text, index: start } of line.matchAll(URL_PATTERN))
    links.push({ kind: "url", text, start, end: start + text.length });
  for (const { 0: url, index: start } of line.matchAll(FILE_URL_PATTERN)) {
    const text = url.replace(/:(\d+)(?::(\d+))?$/u, (_, row: string, column?: string) =>
      column ? `#L${row}C${column}` : `#L${row}`,
    );
    links.push({ kind: "path", text, start, end: start + url.length });
  }
  const urls = [...links];
  const addPath = (path: string, start: number, end = start + path.length) => {
    if (urls.some((url) => start < url.end && url.start < end)) return;
    const position = /:\d+$/u.test(path) ? null : POSITION_AFTER_PATH_PATTERN.exec(line.slice(end));
    const row = position?.[1] ?? position?.[3];
    const column = position?.[2];
    const text = `${path}${row ? `:${row}` : ""}${column ? `:${column}` : ""}`;
    links.push({ kind: "path", text, start, end });
  };
  // `PATH_PATTERN` already finds a quoted `dir/file` without these characters.
  for (const { 2: path = "", index } of line.matchAll(QUOTED_PATTERN))
    if (/[ ,']/u.test(path) || !/[/\\]/u.test(path)) addPath(path, index + 1);
  for (const { 0: path, index } of line.matchAll(SPACED_PATTERN))
    if (path.includes(" ")) addPath(path, index);
  const addPaths = (source: string, isJoined: boolean) => {
    for (const { 0: match, 1: folder, index } of source.matchAll(PATH_PATTERN)) {
      let end = index + match.length;
      let path = line.slice(index, end);
      if (isJoined) {
        // In `‘src/a.ts’s contents` the `’` closes the quote; in `‘docs/team’s’` it does not.
        const closing =
          line[index - 1] === "‘" && line[end] !== "’" ? /’s((?::\d+){0,2})$/u.exec(path) : null;
        const position = closing?.[1];
        if (closing) path = path.slice(0, closing.index) + position;
        if (closing && !position) end = index + path.length;
        if (!path.includes("’") && !position) continue;
      }
      addPath(path, index, end);
      // It may be a tag instead, as in `[ERROR]src/a.ts`.
      if (folder) addPath(path.slice(folder.length), index + folder.length, end);
    }
  };
  // Offer a name with a `’` inside, such as `team’s-notes.md`, before the paths around the `’`.
  // `_` stands in for `’` so that both follow the same pattern.
  const joined = line.replace(INNER_APOSTROPHE_PATTERN, "_");
  if (joined !== line) addPaths(joined, true);
  addPaths(line, false);
  return links;
}

export function isTerminalUrl(value: string): boolean {
  return /^https?:\/\//iu.test(value);
}

/**
 * Explicit OSC 8 targets may be `file://` URIs; everything else is a path relative to `cwd`.
 * `hostname` is the terminal's environment's, which producers such as GNU `ls` put in the URI, and
 * `homeDirectory` its home, which `~/` paths name.
 * A URI's path is the exact filename, so only its `#L12C3` hash is a position.
 */
export function resolveTerminalLinkTarget(
  text: string,
  cwd: string,
  hostname?: string,
  homeDirectory?: string,
): string {
  const fileUrl = /^file:\/\//iu.test(text) ? parseFileUrlHref(text, hostname) : null;
  if (!fileUrl) return resolvePathLinkTarget(text, cwd, homeDirectory);
  // Keep URI identity until consumers decode the filename, separately from its position.
  const uri = new URL(text);
  if (!fileUrl.path.startsWith("\\")) uri.hostname = "";
  return uri.href;
}

export function collectWrappedTerminalLinkLine(
  bufferLineNumber: number,
  getLine: (bufferLineIndex: number) => TerminalBufferLineLike | null | undefined,
): WrappedTerminalLinkLine | null {
  const anchorLine = getLine(bufferLineNumber - 1);
  if (!anchorLine) return null;

  let startBufferLineNumber = bufferLineNumber;
  let startLine = anchorLine;

  while (startBufferLineNumber > 1 && startLine.isWrapped) {
    const previousLine = getLine(startBufferLineNumber - 2);
    if (!previousLine) return null;
    startBufferLineNumber -= 1;
    startLine = previousLine;
  }

  const segments: WrappedTerminalLinkLineSegment[] = [];
  let nextStartIndex = 0;
  let currentBufferLineNumber = startBufferLineNumber;

  while (true) {
    const currentLine = getLine(currentBufferLineNumber - 1);
    if (!currentLine) break;

    const nextLine = getLine(currentBufferLineNumber);
    const hasWrappedContinuation = nextLine?.isWrapped === true;
    const text = currentLine.translateToString(!hasWrappedContinuation);

    segments.push({
      bufferLineNumber: currentBufferLineNumber,
      text,
      startIndex: nextStartIndex,
      endIndex: nextStartIndex + text.length,
    });
    nextStartIndex += text.length;

    if (!hasWrappedContinuation) break;
    currentBufferLineNumber += 1;
  }

  return {
    text: segments.map((segment) => segment.text).join(""),
    segments,
  };
}

export function isTerminalLinkActivation(
  event: Pick<MouseEvent, "metaKey" | "ctrlKey">,
  platform = typeof navigator === "undefined" ? "" : navigator.platform,
): boolean {
  if (platform.length === 0) return false;
  return isMacPlatform(platform)
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
}
