import type {
  OrchestrationV2CommandOutputFrame,
  OrchestrationV2CommandProgress,
} from "@t3tools/contracts/orchestrationV2";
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

/**
 * Applies one server frame. A `replace` carries the whole bounded tail (the
 * first frame, a viewer that fell behind, or the final output); an `append`
 * is raw terminal text normalized with the same rules the server uses.
 */
export function applyCommandOutputFrame(
  view: CommandOutputView,
  frame: OrchestrationV2CommandOutputFrame,
): CommandOutputView {
  const base = frame.kind === "replace" ? EMPTY_TERMINAL_OUTPUT : view.output;
  return {
    output: appendTerminalOutput(
      { ...base, truncated: base.truncated || frame.truncated },
      frame.text,
    ),
    savedOutputPath: frame.savedOutputPath,
    running: frame.running,
  };
}

/** A collapsed row's parsed progress. Times are on this client's clock. */
export interface CommandProgressView {
  readonly progress: OrchestrationV2CommandProgress | undefined;
  readonly lastOutputAt: number | undefined;
  /** When the estimate says the command ends; frames stop while it is quiet, so count down to it. */
  readonly etaAt: number | undefined;
}

export function commandProgressView(
  frame: OrchestrationV2CommandOutputFrame,
  receivedAt: number,
): CommandProgressView {
  const quietMs = frame.progress?.quietMs;
  const etaSeconds = frame.progress?.etaSeconds;
  const lastOutputAt = quietMs === undefined ? undefined : receivedAt - quietMs;
  return {
    progress: frame.progress,
    lastOutputAt,
    // The server measures from the latest output, so a resubscribe after a quiet stretch keeps counting.
    etaAt: etaSeconds === undefined ? undefined : (lastOutputAt ?? receivedAt) + etaSeconds * 1000,
  };
}
