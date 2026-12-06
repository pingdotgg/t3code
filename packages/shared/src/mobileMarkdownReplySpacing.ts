import {
  ChatLineSpacing,
  ChatParagraphSpacing,
  DEFAULT_CHAT_LINE_SPACING,
  DEFAULT_CHAT_PARAGRAPH_SPACING,
} from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";

const isChatLineSpacing = Schema.is(ChatLineSpacing);
const isChatParagraphSpacing = Schema.is(ChatParagraphSpacing);

export function normalizeChatLineSpacing(
  value: ChatLineSpacing | null | undefined,
): ChatLineSpacing {
  return isChatLineSpacing(value) ? value : DEFAULT_CHAT_LINE_SPACING;
}

export function normalizeChatParagraphSpacing(
  value: ChatParagraphSpacing | null | undefined,
): ChatParagraphSpacing {
  return isChatParagraphSpacing(value) ? value : DEFAULT_CHAT_PARAGRAPH_SPACING;
}

export interface MobileMarkdownReplySpacing {
  readonly lineHeight: number;
  readonly paragraphSpacing: number;
  readonly listItemSpacing: number | undefined;
  readonly headingMarginTop: number;
  readonly headingMarginBottom: number;
  readonly blockMarginBottom: number;
}

export function resolveMobileMarkdownReplySpacing(input: {
  readonly bodyFontSize: number;
  readonly bodyLineHeight: number;
  readonly lineSpacing?: ChatLineSpacing | null | undefined;
  readonly paragraphSpacing?: ChatParagraphSpacing | null | undefined;
}): MobileMarkdownReplySpacing {
  const lineSpacing = normalizeChatLineSpacing(input.lineSpacing);
  const paragraphSpacing = normalizeChatParagraphSpacing(input.paragraphSpacing);
  const lineHeight =
    lineSpacing === "spacious"
      ? Math.round(input.bodyFontSize * 2)
      : lineSpacing === "relaxed"
        ? Math.round(input.bodyFontSize * 1.75)
        : input.bodyLineHeight;
  const resolvedParagraphSpacing =
    paragraphSpacing === "spacious"
      ? Math.round(input.bodyFontSize * 1.75)
      : paragraphSpacing === "relaxed"
        ? Math.round(input.bodyFontSize * 1.15)
        : 8;
  const listItemSpacing =
    paragraphSpacing === "spacious"
      ? Math.round(input.bodyFontSize * 0.65)
      : paragraphSpacing === "relaxed"
        ? Math.round(input.bodyFontSize * 0.4)
        : undefined;
  // Native markdown renderers add adjacent margins instead of collapsing them and insert
  // marginTop above a leading heading, so keep headingMarginTop modest while keeping
  // headingMarginBottom tighter than paragraphSpacing.
  const headingMarginTop =
    paragraphSpacing === "spacious"
      ? Math.round(input.bodyFontSize * 0.75)
      : paragraphSpacing === "relaxed"
        ? Math.round(input.bodyFontSize * 0.65)
        : 8;
  const headingMarginBottom =
    paragraphSpacing === "spacious"
      ? Math.round(input.bodyFontSize * 0.85)
      : paragraphSpacing === "relaxed"
        ? Math.round(input.bodyFontSize * 0.65)
        : 8;
  const blockMarginBottom =
    paragraphSpacing === "spacious"
      ? Math.round(input.bodyFontSize * 1.75)
      : paragraphSpacing === "relaxed"
        ? Math.round(input.bodyFontSize * 1.15)
        : 12;

  return {
    lineHeight,
    paragraphSpacing: resolvedParagraphSpacing,
    listItemSpacing,
    headingMarginTop,
    headingMarginBottom,
    blockMarginBottom,
  };
}
