import {
  beforeCanceledEscapes,
  stripSavedOsc,
  terminalOutputCollapseRedraws,
  terminalOutputPlainText,
  terminalOutputReplayLineEdits,
} from "./terminalOutput.ts";

// Rewrites each DCS, SOS, PM or APC string that ESC opens, across lines. One that nothing
// ends, as in output cut off inside an image, runs to the end of the text.
// 8-bit openers are letters in latin-1 text ("ž" is 0x9E), so they never reach past their line.
function replaceEscStrings(
  text: string,
  replace: (before: string, controlString: string) => string,
): string {
  const start = /\u001b\0*[PX^_]/gu;
  const end = /\u001b(?:\0*\\)?|\u009c|[\u0018\u001a]/gu;
  let result = "";
  let cursor = 0;
  for (let match = start.exec(text); match; match = start.exec(text)) {
    end.lastIndex = start.lastIndex;
    const terminator = end.exec(text);
    // A bare ESC ends the string and begins the next command.
    const stop = !terminator
      ? text.length
      : terminator.index + (terminator[0] === "\u001b" ? 0 : terminator[0].length);
    result += replace(text.slice(cursor, match.index), text.slice(match.index, stop));
    cursor = start.lastIndex = stop;
  }
  return result + text.slice(cursor);
}

// Drops the string together with an unfinished escape before it, which the string canceled.
export const notebookStripEscStrings = (text: string) =>
  replaceEscStrings(text, (before) => beforeCanceledEscapes(before, true));

export const notebookPlainText = (text: string) =>
  terminalOutputPlainText(notebookStripEscStrings(stripSavedOsc(text)));

const LINE_EDIT =
  /(?:\u001b\0*\[|\u009b)(?:[\d;\0]*[@CDGIKPXZ`ab]|[0\0]*J|\0*[su])|\u001b\0*[78c]|\u0008/u;

const CONTROL_STRING = /\u001b\0*[PX^_]|[\u0090\u0098\u009e\u009f]/u;
// NEL and ESC E start a new line, as in live command output. A NEL inside a DCS, SOS, PM
// or APC payload stays hidden there, while any ESC ends the payload.
const NEXT_LINE = new RegExp(
  `((?:${CONTROL_STRING.source})[^\\u001b\\u009c\\u0018\\u001a\\n]*)|\\u001b\\0*E|\\u0085`,
  "gu",
);

export function notebookStreamText(
  text: string,
  stripControls: (text: string) => string = terminalOutputPlainText,
): string {
  // A payload that spans lines joins its first row, where replay hides it like any other.
  text = replaceEscStrings(
    stripSavedOsc(text),
    (before, controlString) =>
      beforeCanceledEscapes(before, true) + controlString.replace(/\r?\n/gu, ""),
  );
  let nextText = "";
  let cursor = 0;
  for (const match of text.matchAll(NEXT_LINE)) {
    if (match[1] !== undefined) continue;
    const before = text.slice(cursor, match.index);
    // Turning ESC E into "\n" would hide the ESC that canceled an unfinished sequence before it.
    nextText += (match[0].startsWith("\u001b") ? beforeCanceledEscapes(before) : before) + "\n";
    cursor = match.index + match[0].length;
  }
  text = nextText + text.slice(cursor);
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
