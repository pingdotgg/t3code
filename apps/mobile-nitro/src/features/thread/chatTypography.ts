import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";

import { DEFAULT_BASE_FONT_SIZE, resolveMarkdownFontSizes } from "../../state/preferences.logic.ts";
import { appearanceTypographyAtom } from "../../ui/fonts.ts";
import { type TextRole, textRoleSize } from "../../ui/typography.ts";

const chatTypographyAtom = Atom.make((get) => {
  const { appearance, monoFont } = get(appearanceTypographyAtom);
  const { baseFontSize } = appearance;
  const { body, bodyLineHeight } = resolveMarkdownFontSizes(baseFontSize);
  const scale = baseFontSize / DEFAULT_BASE_FONT_SIZE;
  const role = (name: TextRole, lineHeight: number) => ({
    fontSize: textRoleSize(name, baseFontSize),
    lineHeight: Math.max(10, Math.round(lineHeight * scale)),
  });
  const label = role("label", 17);
  const caption = role("caption", 16);

  return {
    body: { fontSize: body, lineHeight: bodyLineHeight },
    footnote: role("footnote", 19),
    label,
    monoLabel: { ...label, font: monoFont },
    caption,
    micro: role("micro", 14),
    // apps/mobile's tool output is font-mono text-2xs leading-normal, independent of Code & Diffs.
    detail: {
      font: monoFont,
      fontSize: caption.fontSize,
      lineHeight: caption.fontSize * 1.5,
    },
  };
});

export function useChatTypography() {
  return useAtomValue(chatTypographyAtom);
}
