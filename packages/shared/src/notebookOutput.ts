import {
  stripSavedOsc,
  terminalOutputCollapseRedraws,
  terminalOutputPlainText,
  terminalOutputReplayLineEdits,
} from "./terminalOutput.ts";

export const notebookPlainText = (
  text: string,
  stripControls: (text: string) => string = terminalOutputPlainText,
) => stripControls(stripControlStrings(stripSavedOsc(text)));

const LINE_EDIT =
  /(?:\u001b\0*\[|\u009b)(?:[\d;\0]*[@CDGIKPXZ`ab]|[0\0]*J|\0*[su])|\u001b\0*[78c]|\u0008/u;

const CONTROL_STRING = /\u001b\0*[PX^_]|[\u0090\u0098\u009e\u009f]/u;
const CONTROL_STRING_START = new RegExp(CONTROL_STRING.source, "gu");
const CONTROL_STRING_END = /\u001b(?:\0*\\)?|\u009c|[\u0018\u001a]/gu;
// NEL and ESC E start a new line, as in live command output. A NEL inside a DCS, SOS, PM
// or APC payload stays hidden there, while any ESC ends the payload.
const NEXT_LINE = new RegExp(
  `((?:${CONTROL_STRING.source})[^\\u001b\\u009c\\u0018\\u001a\\n]*)|\\u001b\\0*E|\\u0085`,
  "gu",
);

// True when the ESC sequence starting at `at` is still unfinished at `end`. An ESC inside
// a sequence cancels it and starts the next one.
function escapeRunsTo(text: string, at: number, end: number): boolean {
  let pos = at + 1;
  while (pos < end) {
    while (pos < end && text.charCodeAt(pos) === 0x00) pos += 1;
    const csi = pos < end && text.charCodeAt(pos) === 0x5b;
    if (csi) pos += 1;
    let code = -1;
    while (pos < end) {
      code = text.charCodeAt(pos);
      if (code === 0x1b) break;
      if (
        csi
          ? code === 0x18 || code === 0x1a || code >= 0x40
          : (code < 0x20 || code > 0x2f) && code !== 0x00
      )
        return false;
      pos += 1;
    }
    if (pos < end) pos += 1;
  }
  return true;
}

function dropIncompleteEsc(text: string): string {
  let end = text.length;
  for (let at = end - 1; at >= 0 && text[at] !== "\n"; at -= 1) {
    if (text.charCodeAt(at) !== 0x1b) continue;
    if (!escapeRunsTo(text, at, end)) break;
    end = at;
  }
  return text.slice(0, end);
}

function stripControlStrings(text: string): string {
  CONTROL_STRING_START.lastIndex = 0;
  let result = "";
  let cursor = 0;
  let end: RegExpExecArray | null | undefined;
  for (
    let match = CONTROL_STRING_START.exec(text);
    match;
    match = CONTROL_STRING_START.exec(text)
  ) {
    // Starts only move forward, so lone C1 bytes before one terminator share its search.
    if (end === undefined || (end && end.index < CONTROL_STRING_START.lastIndex)) {
      CONTROL_STRING_END.lastIndex = CONTROL_STRING_START.lastIndex;
      end = CONTROL_STRING_END.exec(text);
    }
    // Latin-1 decoded text holds C1 bytes as letters (0x9E for "ž"), so an 8-bit opener
    // spans lines only up to an explicit terminator; the line handling below covers the rest.
    if (match[0].length === 1 && (!end || end[0] === "\u001b")) {
      CONTROL_STRING_START.lastIndex = match.index + 1;
      continue;
    }
    result += dropIncompleteEsc(text.slice(cursor, match.index));
    // A payload cut off by an ESC sequence that never finishes is still unterminated.
    if (!end || (end[0] === "\u001b" && escapeRunsTo(text, end.index, text.length))) return result;
    cursor = end[0] === "\u001b" ? end.index : end.index + end[0].length;
    CONTROL_STRING_START.lastIndex = cursor;
  }
  return result + text.slice(cursor);
}

export function notebookStreamText(
  text: string,
  stripControls: (text: string) => string = terminalOutputPlainText,
): string {
  text = stripControlStrings(stripSavedOsc(text)).replace(
    NEXT_LINE,
    (_match, payload?: string) => payload ?? "\n",
  );
  if (!LINE_EDIT.test(text) && !CONTROL_STRING.test(text))
    return terminalOutputCollapseRedraws(stripControls(text));

  // Replay horizontal edits, including cursor restores within a line. Keep each line
  // independent so a saved stream cannot overwrite previous rows.
  const lines = text.split(/(\r?\n)/u);
  for (let index = 0; index < lines.length; index += 2) {
    const line = lines[index]!;
    // Replay also hides control strings that a new line split from the row's edits.
    lines[index] =
      LINE_EDIT.test(line) || CONTROL_STRING.test(line)
        ? (terminalOutputReplayLineEdits(line) ?? stripControls(line))
        : stripControls(line);
  }
  return terminalOutputCollapseRedraws(lines.join(""));
}

function notebookStream(output: unknown) {
  if (
    !output ||
    typeof output !== "object" ||
    !("output_type" in output) ||
    output.output_type !== "stream" ||
    !("name" in output) ||
    (output.name !== "stdout" && output.name !== "stderr") ||
    !("text" in output) ||
    (typeof output.text !== "string" && !Array.isArray(output.text)) ||
    "data" in output
  ) {
    return undefined;
  }
  return { name: output.name, text: output.text };
}

export function* notebookOutputGroups(
  outputs: readonly unknown[],
  readText: (value: unknown) => string,
) {
  let streamName: string | undefined;
  let chunks: string[] = [];
  for (const output of outputs) {
    const stream = notebookStream(output);
    if (streamName !== undefined && streamName !== stream?.name) {
      yield { kind: "stream" as const, text: chunks.join("") };
      chunks = [];
    }
    streamName = stream?.name;
    if (stream) chunks.push(readText(stream.text));
    else yield { kind: "output" as const, output };
  }
  if (streamName !== undefined) yield { kind: "stream" as const, text: chunks.join("") };
}
