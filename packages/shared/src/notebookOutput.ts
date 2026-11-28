import {
  normalizeTerminalOutput,
  terminalOutputCollapseRedraws,
  terminalOutputPlainText,
} from "./terminalOutput.ts";

const ERASE_IN_LINE = /(\u001b\[0*[12]?K)/u;

export function notebookStreamText(
  text: string,
  stripControls: (text: string) => string = terminalOutputPlainText,
): string {
  if (!ERASE_IN_LINE.test(text)) return terminalOutputCollapseRedraws(stripControls(text));

  // Replay line erases before dropping controls. Keep other cursor commands out of the
  // replay so a saved stream cannot move back and overwrite previous lines.
  const lines = text.split(/(\r?\n)/u);
  for (let index = 0; index < lines.length; index += 2) {
    const parts = lines[index]!.split(ERASE_IN_LINE);
    const line = parts
      .map((part, index) => (index % 2 === 0 ? stripControls(part) : part))
      .join("");
    lines[index] = parts.length === 1 ? line : normalizeTerminalOutput(line, line.length).text;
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
