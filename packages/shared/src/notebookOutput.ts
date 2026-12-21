import {
  beforeCanceledEscapes,
  stripSavedOsc,
  terminalOutputCollapseRedraws,
  terminalOutputPlainText,
  terminalOutputReplayLineEdits,
} from "./terminalOutput.ts";

const ESC_STRING_END = /\u001b(?:\0*\\)?|\u009c|[\u0018\u001a]/gu;
const OSC_END = /\u001b(?:\0*\\)?|\u009c|[\u0007\u0018\u001a]/gu;
// No final byte, CAN, SUB or non-ASCII character, any of which would end the CSI first.
const UNFINISHED_CSI = /^\u001b\0*\[[\0-\u0017\u0019\u001c-?]*$/u;

// Rewrites each DCS, SOS, PM or APC string that ESC opens, across lines. One that nothing
// ends, as in output cut off inside an image, runs to the end of the text.
// 8-bit openers are letters in latin-1 text ("ž" is 0x9E), so they never reach past their line.
function replaceEscStrings(
  text: string,
  replace: (before: string, controlString: string) => string,
): string {
  const start = /\u001b\0*[PX^_]/gu;
  let result = "";
  let cursor = 0;
  for (let match = start.exec(text); match; match = start.exec(text)) {
    ESC_STRING_END.lastIndex = start.lastIndex;
    const terminator = ESC_STRING_END.exec(text);
    // A bare ESC ends the string and begins the next command.
    const stop = !terminator
      ? text.length
      : terminator.index + (terminator[0] === "\u001b" ? 0 : terminator[0].length);
    result += replace(text.slice(cursor, match.index), text.slice(match.index, stop));
    cursor = start.lastIndex = stop;
  }
  return result + text.slice(cursor);
}

// Drops unfinished escapes canceled by a later ESC, matching live terminal output, while
// keeping 7-bit string payloads intact for replay or downstream OSC stripping.
function dropCanceledEscapes(text: string): string {
  if (!text.includes("\u001b")) return text;
  let result = "";
  let cursor = 0;
  for (let search = 0; ;) {
    const esc = text.indexOf("\u001b", search);
    if (esc === -1) return result + text.slice(cursor);
    if (esc > cursor) {
      const span = text.slice(cursor, esc);
      // A 7-bit CSI with no final byte stays open across lines until this ESC cancels it.
      const kept = UNFINISHED_CSI.test(span) ? "" : beforeCanceledEscapes(span);
      const dropped = span.slice(kept.length);
      // Live output runs controls inside a CSI, so a carriage return still starts a redraw.
      result += /^(?:\u001b\0*\[|\u009b)/u.test(dropped)
        ? kept + dropped.replace(/[^\u0007\b\t\n\v\f\r]/gu, "")
        : kept;
    }
    let after = esc + 1;
    while (text[after] === "\0") after += 1;
    const intro = text[after];
    if (intro && "]PX^_".includes(intro)) {
      const end = intro === "]" ? OSC_END : ESC_STRING_END;
      end.lastIndex = after + 1;
      const terminator = end.exec(text);
      if (!terminator) return result + text.slice(esc);
      const bareEsc = terminator[0] === "\u001b";
      const stop = terminator.index + (bareEsc ? 0 : terminator[0].length);
      // Let a bare-ESC OSC pass through beforeCanceledEscapes so same-line ones drop
      // without eating later lines; keep non-OSC strings so stream replay hides them.
      if (!bareEsc || intro !== "]") result += text.slice(esc, stop);
      cursor = bareEsc && intro === "]" ? esc : stop;
      search = stop;
      continue;
    }
    cursor = esc;
    search = after;
  }
}

const SIMPLE_SGR_FALLBACK = /[\b\u0080-\u009f]/u;

function hasOnlySimpleSgrEscapes(text: string): boolean {
  if (SIMPLE_SGR_FALLBACK.test(text)) return false;
  for (let at = text.indexOf("\u001b"); at !== -1; at = text.indexOf("\u001b", at)) {
    if (text.charCodeAt(++at) !== 0x5b) return false;
    let code = text.charCodeAt(++at);
    while ((code >= 0x30 && code <= 0x39) || code === 0x3b) {
      code = text.charCodeAt(++at);
    }
    if (code !== 0x6d) return false;
    at += 1;
  }
  return true;
}

const stripEscStrings = (text: string) =>
  dropCanceledEscapes(replaceEscStrings(text, (before) => beforeCanceledEscapes(before, true)));

// Drops control strings and unfinished escapes canceled by a later ESC.
export const notebookStripEscStrings = (text: string) =>
  hasOnlySimpleSgrEscapes(text) ? text : stripEscStrings(text);

export const notebookPlainText = (text: string) =>
  terminalOutputPlainText(
    hasOnlySimpleSgrEscapes(text) ? text : stripEscStrings(stripSavedOsc(text)),
  );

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
  if (hasOnlySimpleSgrEscapes(text)) return terminalOutputCollapseRedraws(stripControls(text));
  // A payload that spans lines joins its first row, where replay hides it like any other.
  text = replaceEscStrings(
    stripSavedOsc(text),
    (before, controlString) =>
      beforeCanceledEscapes(before, true) + controlString.replace(/\r?\n/gu, ""),
  );
  // Drop escapes canceled by any later ESC before turning ESC E into a newline.
  text = dropCanceledEscapes(text).replace(NEXT_LINE, (match, payload) => (payload ? match : "\n"));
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
