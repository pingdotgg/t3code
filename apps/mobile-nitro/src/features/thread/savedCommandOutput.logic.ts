import {
  normalizeTerminalOutput,
  TERMINAL_OUTPUT_TAIL_CHARS,
  terminalOutputPlainText,
} from "@t3tools/shared/terminalOutput";

// The end of the output the server replays for the other clients' output panel.
const MAX_SOURCE_CHARS = 4 * TERMINAL_OUTPUT_TAIL_CHARS;
// A tab fills the most cells of any character, so a tabular log replays whole within this.
const CELLS_PER_CHAR = 8;

/** What a saved command's raw bytes left on the terminal, as plain text. A leading "…" line
 * marks output before the replayed end. Null when the screen ended up blank. */
export function savedCommandOutputScreen(output: string): string | null {
  let source = output;
  if (output.length > MAX_SOURCE_CHARS) {
    source = output.slice(-MAX_SOURCE_CHARS);
    // Start on a fresh line so no escape sequence is split.
    source = source.slice(source.indexOf("\n") + 1);
  }
  const screen = normalizeTerminalOutput(source, CELLS_PER_CHAR * MAX_SOURCE_CHARS);
  const text = terminalOutputPlainText(screen.text);
  if (text.trim() === "") return null;
  return source.length < output.length || screen.truncated ? `…\n${text}` : text;
}
