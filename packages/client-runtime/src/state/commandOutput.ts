import type { OrchestrationV2CommandOutputFrame } from "@t3tools/contracts/orchestrationV2";
import {
  appendTerminalOutput,
  EMPTY_TERMINAL_OUTPUT,
  type TerminalOutputState,
} from "@t3tools/shared/terminalOutput";

/** One command row's output as a client holds it. */
export interface CommandOutputView {
  readonly output: TerminalOutputState;
  readonly savedOutputPath?: string | null | undefined;
  /** False once the command settled and `output` is final. */
  readonly running: boolean;
}

export const EMPTY_COMMAND_OUTPUT: CommandOutputView = {
  output: EMPTY_TERMINAL_OUTPUT,
  running: true,
};

// Servers through 0.1.17 scrolled history out of a 64-row screen with 63 blank
// rows and erased them. Keep the newline that ended the last history line.
const LEGACY_SCROLL_PADDING = "\n".repeat(64) + "\u001b[2J";

/**
 * Applies one server frame. A `replace` carries the whole bounded tail (the
 * first frame, a viewer that fell behind, or the final output); an `append`
 * is raw terminal text normalized with the same rules the server uses.
 */
export function applyCommandOutputFrame(
  view: CommandOutputView,
  frame: OrchestrationV2CommandOutputFrame,
): CommandOutputView {
  const base =
    frame.kind === "replace"
      ? { ...EMPTY_TERMINAL_OUTPUT, lineOffset: frame.lineOffset }
      : view.output;
  return {
    output: appendTerminalOutput(
      { ...base, truncated: base.truncated || frame.truncated },
      frame.kind === "replace" && frame.running
        ? frame.text.replace(LEGACY_SCROLL_PADDING, "\n")
        : frame.text,
    ),
    savedOutputPath: frame.savedOutputPath,
    running: frame.running,
  };
}
