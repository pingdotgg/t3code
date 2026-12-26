import {
  COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS,
  type TerminalContextRecord,
} from "@t3tools/contracts/composerContext";
import {
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";

const TRUNCATION_MARKER = "\n… truncated …";

/** apps/web's clampContextText: wire-bounded, never ending on a lone high surrogate. */
const clampText = (value: string, max: number) => {
  if (value.length <= max) return value;
  let end = Math.max(0, max - TRUNCATION_MARKER.length);
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${value.slice(0, end)}${TRUNCATION_MARKER}`;
};

/** apps/web's formatTerminalContextLabel, the untranslated label the prompt reference carries. */
const terminalContextLabel = (selection: {
  readonly terminalLabel: string;
  readonly lineStart: number;
  readonly lineEnd: number;
}) =>
  `${selection.terminalLabel} ${
    selection.lineStart === selection.lineEnd
      ? `line ${selection.lineStart}`
      : `lines ${selection.lineStart}-${selection.lineEnd}`
  }`;

/** apps/web's terminalContextRecord for a selection Add to chat hands the composer. */
export const terminalContextRecord = (selection: {
  readonly id: string;
  readonly terminalId: string;
  readonly terminalLabel: string;
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly text: string;
}): TerminalContextRecord => ({
  version: 1,
  contextId: toKindScopedComposerContextId("terminal", selection.id),
  kind: "terminal",
  label: sanitizeComposerContextLabel(terminalContextLabel(selection), "terminal"),
  terminalId: selection.terminalId,
  terminalLabel: selection.terminalLabel,
  lineStart: selection.lineStart,
  lineEnd: selection.lineEnd,
  text: clampText(
    selection.text.replace(/\r\n/g, "\n").replace(/^\n+|\n+$/g, ""),
    COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS,
  ),
});
