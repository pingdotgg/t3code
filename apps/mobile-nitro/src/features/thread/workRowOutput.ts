import { turnItemOutputText } from "@t3tools/client-runtime/work-log/item-detail";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import {
  normalizeTerminalOutput,
  TERMINAL_OUTPUT_TAIL_CHARS,
  terminalOutputPlainText,
} from "@t3tools/shared/terminalOutput";

// Saved command output keeps raw terminal bytes; show what the terminal left on screen.
export function workRowOutputText(item: OrchestrationV2TurnItem): string | null {
  const text = turnItemOutputText(item);
  if (text === null || item.type !== "command_execution") return text;
  const maxChars = Math.max(TERMINAL_OUTPUT_TAIL_CHARS, text.length);
  return terminalOutputPlainText(normalizeTerminalOutput(text, maxChars).text) || null;
}
