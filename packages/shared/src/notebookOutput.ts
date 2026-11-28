import {
  normalizeTerminalOutput,
  terminalOutputBatchLineRedraws,
  terminalOutputCollapseRedraws,
  terminalOutputPlainText,
} from "./terminalOutput.ts";

const ERASE_IN_LINE = /(?:\u001b\[|\u009b)0*[12]?K/u;
const LINE_COMMAND = /(?:\u001b\[|\u009b)(0*[12]?K|\d*[CDG])/gu;

export function notebookStreamText(
  text: string,
  stripControls: (text: string) => string = terminalOutputPlainText,
): string {
  if (!ERASE_IN_LINE.test(text)) return terminalOutputCollapseRedraws(stripControls(text));

  // Replay horizontal commands on lines with erases. Other cursor commands stay
  // out of the replay so a saved stream cannot overwrite previous rows.
  const lines = text.split(/(\r?\n)/u);
  for (let index = 0; index < lines.length; index += 2) {
    const line = lines[index]!;
    if (!ERASE_IN_LINE.test(line)) {
      lines[index] = stripControls(line);
      continue;
    }
    const replay = line
      .split(LINE_COMMAND)
      .map((part, index) =>
        index % 2 === 0 ? terminalOutputBatchLineRedraws(stripControls(part)) : `\u001b[${part}`,
      )
      .join("");
    lines[index] = normalizeTerminalOutput(replay).text;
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
