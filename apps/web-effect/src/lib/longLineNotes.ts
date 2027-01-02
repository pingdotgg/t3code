import { msg } from "gt-i18n";

import { messagesFor } from "../i18n/messages.ts";

const SCREEN_READER_MAX_LINE_CHARS = 100_000;

/**
 * apps/web's useLongLineNotes. With an assistive app running, Chromium describes every row of a
 * wrapped line before it paints: a one-line file of 3 MB froze the window for 50 s. Such a line
 * leaves a note on its number instead.
 */
export function markLongLineNotes(container: HTMLElement): void {
  const pre = container.shadowRoot?.querySelector("pre");
  if (!pre) return;
  const wraps = pre.dataset.overflow === "wrap";
  let labels: { note: string; kinds: Readonly<Record<string, string>> } | null = null;
  for (const line of pre.querySelectorAll<HTMLElement>("[data-line]")) {
    const tooLong = wraps && (line.textContent?.length ?? 0) > SCREEN_READER_MAX_LINE_CHARS;
    // Rows are reused, so a line that is short again, or no longer wrapped, is given back.
    if (!tooLong && line.ariaHidden === null) continue;
    const hidden = tooLong ? "true" : null;
    if (line.ariaHidden !== hidden) line.ariaHidden = hidden;
    labels ??= longLineLabels(container.ownerDocument.documentElement.lang || undefined);
    const kind = labels.kinds[line.dataset.lineType ?? ""];
    const label = tooLong ? (kind ? `${kind}. ${labels.note}` : labels.note) : null;
    const number = line.parentElement?.previousElementSibling?.querySelector(
      `[data-line-index="${line.dataset.lineIndex}"]`,
    );
    if (!number || number.ariaLabel === label) continue;
    number.role = tooLong ? "note" : null;
    number.ariaLabel = label;
  }
}

const longLineLabels = (locale: string | undefined) => {
  const m = messagesFor(locale);
  return {
    note: m(msg("This line is too long for screen readers. Disable line wrapping to read it.")),
    kinds: {
      "change-deletion": m(msg({ context: "diff line, read by screen readers" })`Removed`),
      "change-addition": m(msg({ context: "diff line, read by screen readers" })`Added`),
    },
  };
};
