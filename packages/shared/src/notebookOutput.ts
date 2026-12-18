import {
  terminalOutputCollapseRedraws,
  terminalOutputPlainText,
  terminalOutputReplayLineEdits,
} from "./terminalOutput.ts";

// Window-title (OSC) controls, ended by BEL or ST, or canceled by CAN or SUB.
const NOTEBOOK_OSC_PATTERN =
  /(?:\u001b\]|\u009d)[^\u0007\u0018\u001a\u001b\u009c\u009d]*(?:[\u0007\u0018\u001a\u009c]|\u001b\\)/gu;
export const notebookPlainText = (text: string) =>
  terminalOutputPlainText(text.replaceAll(NOTEBOOK_OSC_PATTERN, ""));

const LINE_EDIT =
  /(?:\u001b\0*\[|\u009b)(?:[\d;\0]*[@CDGKXZ`ab]|[0\0]*J|\0*[su])|\u001b\0*[78]|\u0008/u;

export function notebookStreamText(
  text: string,
  stripControls: (text: string) => string = terminalOutputPlainText,
): string {
  text = text.replaceAll(NOTEBOOK_OSC_PATTERN, "");
  if (!LINE_EDIT.test(text)) return terminalOutputCollapseRedraws(stripControls(text));

  // Replay horizontal edits, including cursor restores within a line. Keep each line
  // independent so a saved stream cannot overwrite previous rows.
  const lines = text.split(/(\r?\n)/u);
  for (let index = 0; index < lines.length; index += 2) {
    const line = lines[index]!;
    lines[index] = LINE_EDIT.test(line)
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
