import {
  stripSavedOsc,
  terminalOutputCollapseRedraws,
  terminalOutputPlainText,
  terminalOutputReplayLineEdits,
} from "./terminalOutput.ts";

export const notebookPlainText = (text: string) => terminalOutputPlainText(stripSavedOsc(text));

const LINE_EDIT =
  /(?:\u001b\0*\[|\u009b)(?:[\d;\0]*[@CDGIKPXZ`ab]|[0\0]*J|\0*[su])|\u001b\0*[78]|\u0008/u;

const CONTROL_STRING = /\u001b\0*[PX^_]|[\u0090\u0098\u009e\u009f]/u;
// NEL and ESC E start a new line, as in live command output. A NEL inside a DCS, SOS, PM
// or APC payload stays hidden there, while any ESC ends the payload.
const NEXT_LINE = new RegExp(
  `((?:${CONTROL_STRING.source})[^\\u001b\\u009c\\u0018\\u001a\\n]*)(\\u001b\\0*c)?|\\u001b\\0*E|\\u0085`,
  "gu",
);
// A terminal reset is hidden like a screen clear, so the rows before it stay independent too.
// A reset that ends a payload leaves a string terminator, so the payload cannot hide what follows.
const RESET = /\u001b\0*c/gu;

export function notebookStreamText(
  text: string,
  stripControls: (text: string) => string = terminalOutputPlainText,
): string {
  text = stripSavedOsc(text)
    .replace(NEXT_LINE, (_match, payload?: string, reset?: string) =>
      payload === undefined ? "\n" : reset ? `${payload}\u001b\\` : payload,
    )
    .replace(RESET, "");
  if (!LINE_EDIT.test(text)) return terminalOutputCollapseRedraws(stripControls(text));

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
