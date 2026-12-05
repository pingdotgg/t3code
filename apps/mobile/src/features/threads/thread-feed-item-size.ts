import { THREAD_WORK_ROW_MIN_HEIGHT } from "../../lib/layout";
import type {
  ThreadFeedEntry,
  ThreadFeedMessage,
} from "@t3tools/client-runtime/work-log/thread-feed";
import { MOBILE_CODE_SURFACE } from "../../lib/typography";
import type { ThreadFeedRow } from "./pending-thread-feed";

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
  /** Width the message text wraps in (already derived from split contentWidth). */
  readonly textWidth: number;
  readonly fontSize: number;
  readonly lineHeight: number;
}

export interface FeedEntrySizeMetrics {
  readonly contentWidth: number;
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly userBubbleHorizontalPadding: number;
  readonly assistantRowHorizontalPadding: number;
  readonly workRowHeight?: number;
}

// Average glyph advance of the body font, as a share of its size.
const CHAR_WIDTH_RATIO = 0.5;
const CODE_BLOCK_CHROME = 44;
const ATTACHMENT_HEIGHT = 200;
const EMBEDDED_IMAGE_HEIGHT = 216;
const USER_ROW_CHROME = 20 + 8 + 28;
const ASSISTANT_ROW_CHROME = 4 + 44;
const PARAGRAPH_MARGIN_BOTTOM = 8;
const HEADING_MARGIN_VERTICAL = 16;
const THEMATIC_BREAK_HEIGHT = 17;
const TABLE_BLOCK_MARGIN = 16;
const TABLE_CELL_PADDING_VERTICAL = 14;
const LIST_INDENT_PX = 28;
const LIST_ITEM_GAP = 4;
const BLOCKQUOTE_INDENT_PX = 16;
const LINK_PILL_EXTRA_WIDTH_PX = 22;
const LINK_PILL_LINE_HEIGHT_BUMP = 3;
const GAP_CONTROL_HEIGHT = 56;
// Mirrors CollapsibleUserMessageBody: bodies twice the folded height fold to it.
const USER_FOLDED_HEIGHT = 176;
const USER_FOLD_TOGGLE_HEIGHT = 30;

const FENCE_MARKER = /^\s*(?:`{3,}|~{3,})/;
const HEADING_LINE = /^#{1,6}\s/;
const LIST_ITEM_LINE = /^\s*(?:[-*+]|\d+[.)])\s+/;
const BLOCKQUOTE_LINE = /^\s*>/;
const THEMATIC_BREAK_LINE = /^\s*(?:([-*_])\s*){3,}$/;
const TABLE_SEPARATOR_LINE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/;
const IMAGE_ONLY_LINE = /^\s*!\[[^\]]*\]\([^)]+\)\s*$/;
const MARKDOWN_LINK = /(!?)\[([^\]\r\n]+)\]\((?:<[^>\r\n]+>|[^)\r\n]+)\)/g;
const INLINE_CODE_PATH = /`([^`\r\n]{3,})`/g;

function estimateVisibleLineMetrics(line: string): {
  readonly visibleChars: number;
  readonly pillCount: number;
} {
  let pillCount = 0;
  // Markdown links render only their label, not their destination URL, and file/thread/model
  // links render as pills with horizontal padding.
  let visible = line.replace(MARKDOWN_LINK, (_match, bang: string, label: string) => {
    if (bang) return "";
    pillCount += 1;
    return label;
  });
  // Inline code paths rewritten into file pills add pill chrome too.
  visible = visible.replace(INLINE_CODE_PATH, (_match, code: string) => {
    if (/[\\/.]/.test(code) && !/\s/.test(code)) pillCount += 1;
    return code;
  });
  return { visibleChars: visible.length, pillCount };
}

function isTableRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  return trimmed.startsWith("|") || trimmed.endsWith("|") || trimmed.split("|").length >= 3;
}

/**
 * Estimates a message row's height from its Markdown text and actual split content width so
 * LegendList mounts the right tail rows on pass 1 before native measurement returns.
 */
export function estimateThreadFeedMessageSize(
  message: Pick<ThreadFeedMessage, "role" | "text" | "attachments">,
  metrics: MessageSizeMetrics,
): number {
  const textWidth = Math.max(120, metrics.textWidth);
  const charWidth = Math.max(4, metrics.fontSize * CHAR_WIDTH_RATIO);
  const baseCharsPerLine = Math.max(8, Math.floor(textWidth / charWidth));
  const listCharsPerLine = Math.max(8, Math.floor((textWidth - LIST_INDENT_PX) / charWidth));
  const quoteCharsPerLine = Math.max(8, Math.floor((textWidth - BLOCKQUOTE_INDENT_PX) / charWidth));
  const codeCharWidth = Math.max(4, metrics.fontSize * 0.9 * 0.58);
  const codeCharsPerLine = Math.max(12, Math.floor((textWidth - 24) / codeCharWidth));

  let height = 0;
  let inCode = false;
  let inTable = false;
  let previousBlank = true;
  const lines = message.text.split("\n");

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trimEnd();
    if (FENCE_MARKER.test(line)) {
      if (inTable) {
        height += TABLE_BLOCK_MARGIN;
        inTable = false;
      }
      if (!inCode) height += CODE_BLOCK_CHROME;
      inCode = !inCode;
      previousBlank = false;
      continue;
    }
    if (inCode) {
      const wrappedCodeLines = Math.max(1, Math.ceil(Math.max(1, line.length) / codeCharsPerLine));
      height += wrappedCodeLines * MOBILE_CODE_SURFACE.rowHeight;
      continue;
    }
    if (line.length === 0) {
      if (inTable) {
        height += TABLE_BLOCK_MARGIN;
        inTable = false;
      } else if (!previousBlank) {
        height += PARAGRAPH_MARGIN_BOTTOM;
      }
      previousBlank = true;
      continue;
    }

    // GFM tables: header + separator + body rows with cell vertical padding.
    if (
      !inTable &&
      isTableRow(line) &&
      index + 1 < lines.length &&
      TABLE_SEPARATOR_LINE.test(lines[index + 1]!)
    ) {
      inTable = true;
      previousBlank = false;
      const cells = line.replace(/^\s*\||\|\s*$/g, "").split("|");
      const cellChars = Math.max(
        6,
        Math.floor((textWidth - cells.length * 20) / Math.max(1, cells.length) / charWidth),
      );
      let maxCellLines = 1;
      for (const cell of cells) {
        const { visibleChars } = estimateVisibleLineMetrics(cell.trim());
        maxCellLines = Math.max(maxCellLines, Math.ceil(visibleChars / cellChars));
      }
      height += maxCellLines * metrics.lineHeight + TABLE_CELL_PADDING_VERTICAL;
      index += 1; // Skip separator row; it renders as a hairline border, not a text row.
      continue;
    }
    if (inTable) {
      if (isTableRow(line)) {
        const cells = line.replace(/^\s*\||\|\s*$/g, "").split("|");
        const cellChars = Math.max(
          6,
          Math.floor((textWidth - cells.length * 20) / Math.max(1, cells.length) / charWidth),
        );
        let maxCellLines = 1;
        for (const cell of cells) {
          const { visibleChars } = estimateVisibleLineMetrics(cell.trim());
          maxCellLines = Math.max(maxCellLines, Math.ceil(visibleChars / cellChars));
        }
        height += maxCellLines * metrics.lineHeight + TABLE_CELL_PADDING_VERTICAL;
        continue;
      }
      height += TABLE_BLOCK_MARGIN;
      inTable = false;
    }

    previousBlank = false;

    if (THEMATIC_BREAK_LINE.test(line)) {
      height += THEMATIC_BREAK_HEIGHT;
      continue;
    }
    if (IMAGE_ONLY_LINE.test(line)) {
      height += EMBEDDED_IMAGE_HEIGHT;
      continue;
    }

    if (HEADING_LINE.test(line)) {
      const level = line.match(/^#{1,6}/)?.[0].length ?? 2;
      const headingScale = Math.max(1.05, 1.6 - level * 0.1);
      const headingChars = Math.max(6, Math.floor(baseCharsPerLine / headingScale));
      const { visibleChars } = estimateVisibleLineMetrics(line.replace(HEADING_LINE, ""));
      const wrapped = Math.max(1, Math.ceil(visibleChars / headingChars));
      height += wrapped * metrics.lineHeight * headingScale + HEADING_MARGIN_VERTICAL;
      continue;
    }

    const isList = LIST_ITEM_LINE.test(line);
    const isQuote = !isList && BLOCKQUOTE_LINE.test(line);
    const stripped = isList
      ? line.replace(LIST_ITEM_LINE, "")
      : isQuote
        ? line.replace(/^\s*>+\s?/, "")
        : line;
    const { visibleChars, pillCount } = estimateVisibleLineMetrics(stripped);
    const effectiveChars =
      visibleChars + Math.round((pillCount * LINK_PILL_EXTRA_WIDTH_PX) / charWidth);
    const lineCapacity = isList ? listCharsPerLine : isQuote ? quoteCharsPerLine : baseCharsPerLine;
    const wrapped = Math.max(1, Math.ceil(Math.max(1, effectiveChars) / lineCapacity));
    const lineHeight = metrics.lineHeight + (pillCount > 0 ? LINK_PILL_LINE_HEIGHT_BUMP : 0);
    height += wrapped * lineHeight + (isList ? LIST_ITEM_GAP : 0);
  }
  if (inTable) height += TABLE_BLOCK_MARGIN;

  height += message.attachments.length * ATTACHMENT_HEIGHT;
  if (message.role === "user") {
    if (height >= USER_FOLDED_HEIGHT * 2) height = USER_FOLDED_HEIGHT + USER_FOLD_TOGGLE_HEIGHT;
    return Math.round(height + USER_ROW_CHROME);
  }
  return Math.round(height + ASSISTANT_ROW_CHROME);
}

/**
 * Estimates any thread feed row's height (messages and non-message entries) using actual split
 * `contentWidth`. Returns undefined only for entries whose height is fully dynamic/unknown.
 */
export function estimateThreadFeedEntrySize(
  entry: ThreadFeedRow,
  metrics: FeedEntrySizeMetrics,
  options?: { readonly hasGapControl?: boolean },
): number | undefined {
  const gapExtra = options?.hasGapControl ? GAP_CONTROL_HEIGHT : 0;
  const workRowHeight = metrics.workRowHeight ?? THREAD_WORK_ROW_MIN_HEIGHT;
  switch (entry.type) {
    case "message": {
      const textWidth =
        entry.message.role === "user"
          ? metrics.contentWidth * 0.85 - metrics.userBubbleHorizontalPadding * 2
          : metrics.contentWidth - metrics.assistantRowHorizontalPadding * 2 - 8;
      return (
        estimateThreadFeedMessageSize(entry.message, {
          textWidth,
          fontSize: metrics.fontSize,
          lineHeight: metrics.lineHeight,
        }) + gapExtra
      );
    }
    case "guest-pending":
      return (
        estimateThreadFeedMessageSize(
          { role: "user", text: entry.message.text, attachments: [] },
          {
            textWidth: metrics.contentWidth * 0.85 - metrics.userBubbleHorizontalPadding * 2,
            fontSize: metrics.fontSize,
            lineHeight: metrics.lineHeight,
          },
        ) +
        36 +
        gapExtra
      );
    case "run-fold":
    case "pending-fold":
      return TURN_FOLD_HEIGHT + gapExtra;
    case "thinking":
      return workRowHeight + gapExtra;
    case "work-toggle":
      return (
        (entry.thought ? Math.round(workRowHeight + metrics.lineHeight * 1.5) : workRowHeight) +
        gapExtra
      );
    case "activity-group": {
      let total = 0;
      for (const activity of entry.activities) {
        if (activity.projectedItem.item.type === "subagent") {
          total += 84;
        } else if (activity.prominent) {
          total += 96;
        } else {
          total += workRowHeight;
        }
      }
      return Math.max(workRowHeight, total + 8) + gapExtra;
    }
    case "sent-message":
      return 64 + gapExtra;
    case "mcp-app":
      return 240 + gapExtra;
    case "html-render":
      return undefined;
  }
}
