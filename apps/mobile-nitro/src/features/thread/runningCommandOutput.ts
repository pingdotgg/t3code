import { terminalOutputPlainText } from "@t3tools/shared/terminalOutput";

/**
 * A running command's output from its live stream. The stream keeps a shorter tail than the
 * stored row, so once it has dropped text the stored output wins while it still ends the same
 * way; otherwise the cut is marked.
 */
export function runningCommandOutput(
  live: { readonly text: string; readonly truncated: boolean },
  stored: string | null,
): string | null {
  const text = terminalOutputPlainText(live.text);
  if (!live.truncated) return text.trim() ? text : null;
  return stored?.endsWith(text) ? stored : `…\n${text}`;
}
