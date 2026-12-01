import { THREAD_WORK_ROW_MIN_HEIGHT } from "../../lib/layout";
import type { ThreadFeedEntry, ThreadFeedMessage } from "../../lib/threadActivity";
import { MOBILE_CODE_SURFACE } from "../../lib/typography";

// Content-driven rows must be measured by LegendList: returning a fixed size
// makes the list skip native measurement entirely.
const TURN_FOLD_HEIGHT = 42;
const WORK_GROUP_TOGGLE_HEIGHT = THREAD_WORK_ROW_MIN_HEIGHT;

export function resolveThreadFeedFixedItemSize(
  entryType: ThreadFeedEntry["type"],
): number | undefined {
  switch (entryType) {
    case "run-fold":
      return TURN_FOLD_HEIGHT;
    case "work-toggle":
      return WORK_GROUP_TOGGLE_HEIGHT;
    case "activity-group":
    case "message":
      return undefined;
  }
}

export interface MessageSizeMetrics {
  /** Width the message text wraps in. */
  readonly textWidth: number;
  readonly fontSize: number;
  readonly lineHeight: number;
}

// Average glyph advance of the body font, as a share of its size.
const CHAR_WIDTH_RATIO = 0.5;
const CODE_BLOCK_CHROME = 40;
const ATTACHMENT_HEIGHT = 200;
const USER_ROW_CHROME = 20 + 8 + 28;
const ASSISTANT_ROW_CHROME = 4 + 44;
// Mirrors CollapsibleUserMessageBody: bodies twice the folded height fold to it.
const USER_FOLDED_HEIGHT = 176;
const USER_FOLD_TOGGLE_HEIGHT = 30;

/**
 * A rough height for a message row from its text, so the list mounts about the right rows before
 * native text measurement returns. Measurement always replaces it.
 */
export function estimateThreadFeedMessageSize(
  message: Pick<ThreadFeedMessage, "role" | "text" | "attachments">,
  metrics: MessageSizeMetrics,
): number {
  const charsPerLine = Math.max(
    8,
    Math.floor(metrics.textWidth / (metrics.fontSize * CHAR_WIDTH_RATIO)),
  );
  let height = 0;
  let inCode = false;
  let previousBlank = true;
  for (const rawLine of message.text.split("\n")) {
    const line = rawLine.trimEnd();
    if (line.trimStart().startsWith("```")) {
      if (!inCode) height += CODE_BLOCK_CHROME;
      inCode = !inCode;
      previousBlank = false;
      continue;
    }
    if (inCode) {
      height += MOBILE_CODE_SURFACE.rowHeight;
      continue;
    }
    if (line.length === 0) {
      if (!previousBlank) height += metrics.lineHeight * 0.5;
      previousBlank = true;
      continue;
    }
    previousBlank = false;
    const heading = /^#{1,6}\s/.test(line);
    const wrapped = Math.max(1, Math.ceil(line.length / charsPerLine));
    height += wrapped * metrics.lineHeight * (heading ? 1.3 : 1);
  }
  height += message.attachments.length * ATTACHMENT_HEIGHT;
  if (message.role === "user") {
    if (height >= USER_FOLDED_HEIGHT * 2) height = USER_FOLDED_HEIGHT + USER_FOLD_TOGGLE_HEIGHT;
    return Math.round(height + USER_ROW_CHROME);
  }
  return Math.round(height + ASSISTANT_ROW_CHROME);
}
