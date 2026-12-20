import {
  readAloudSourceAtShown,
  readAloudTapAtShown,
  type ReadAloudShownOptions,
} from "@t3tools/shared/read-aloud";
import type { RenderedTextChangeEvent, TextPressEvent } from "react-native-enriched-markdown";

// iOS shows a link pill as one attachment character, and a link icon as one before a word joiner,
// but reports tapped and selected text with pills written out and icons left out.
const ATTACHMENT = /(\uFFFC\u2060?)/;

/**
 * Where `index` of `written`, a block's text with its attachments written out, sits in `shown`,
 * the block's text as the view shows it; null when `written` is not that block. A place inside
 * a written-out pill is the pill.
 */
function shownIndex(shown: string, written: string, index: number) {
  const parts = shown.split(ATTACHMENT);
  let from = 0;
  let at = 0;
  let found: number | null = null;
  for (let part = 0; part < parts.length; part += 2) {
    const text = parts[part]!;
    const last = part === parts.length - 1;
    const start =
      part === 0 ? 0 : last ? written.length - text.length : written.indexOf(text, from);
    if (start < from || !written.startsWith(text, start)) return null;
    if (found === null && index < start) found = at - parts[part - 1]!.length;
    if (found === null && index < start + text.length) found = at + index - start;
    from = start + text.length;
    at += text.length + (parts[part + 1]?.length ?? 0);
  }
  return from === written.length ? (found ?? at) : null;
}

/**
 * Where `text`, at `index` of one of the view's blocks, sits in the whole text the view shows.
 * Taps and selections report places in the block they are in, which is found first.
 */
function shownOffset(shown: RenderedTextChangeEvent, text: string, index: number) {
  for (const block of shown.blocks) {
    const at = shownIndex(shown.text.slice(block.start, block.end), text, index);
    if (at !== null) return block.start + at;
  }
  const start = shown.text.indexOf(text);
  return start === -1 ? null : start + index;
}

/** Whether `shown` begins with `written`, comparing only the text before the first attachment. */
function startsWithWritten(shown: string, written: string) {
  const plain = shown.split(ATTACHMENT, 1)[0]!;
  return written.length <= plain.length ? plain.startsWith(written) : written.startsWith(plain);
}

/**
 * Where a tap on a reply reads from: the tapped word, or the block of a line whose tapped part
 * matches no word, such as a formula. Null when nothing on the line is read.
 */
export function readAloudTapSource(
  markdown: string,
  shown: RenderedTextChangeEvent,
  tap: TextPressEvent,
  options: ReadAloudShownOptions = {},
) {
  if (!tap.text) return null;
  const at = shownOffset(shown, tap.text, tap.index);
  return at === null ? null : readAloudTapAtShown(markdown, shown.text, at, options);
}

/** The markdown offset a selection reads from: the first word at or after its start, or null. */
export function readAloudSelectionSource(
  markdown: string,
  shown: RenderedTextChangeEvent,
  selection: { readonly text: string; readonly start: number },
  options: ReadAloudShownOptions = {},
) {
  if (!selection.text) return null;
  // The selection is reported within its block, so the block it is in is the one holding it there.
  const block = shown.blocks.find(
    (entry) =>
      startsWithWritten(shown.text.slice(entry.start + selection.start), selection.text) &&
      entry.start + selection.start < entry.end,
  );
  const at = block ? block.start + selection.start : shown.text.indexOf(selection.text);
  return at === -1 ? null : readAloudSourceAtShown(markdown, shown.text, at, options);
}
