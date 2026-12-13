import { requireNativeView, requireOptionalNativeModule } from "expo";
import { useMemo } from "react";
import { processColor, type ViewProps } from "react-native";

import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { useScaledTextRole } from "../features/settings/appearance/useScaledTextRole";
import type { HighlightedLines } from "../lib/highlights";

function commandText(lines: HighlightedLines) {
  let text = "";
  const palette = new Map<string, ReturnType<typeof processColor>>();
  const colors: number[] = [];
  for (const [i, line] of lines.entries()) {
    if (i > 0) text += "\n";
    for (const token of line) {
      const start = text.length;
      text += token.content;
      if (!token.color) continue;
      let color = palette.get(token.color);
      if (color === undefined) {
        color = processColor(token.color);
        palette.set(token.color, color);
      }
      if (typeof color === "number") colors.push(start, text.length, color);
    }
  }
  return { text, colors };
}

interface Props extends ViewProps {
  command: ReturnType<typeof commandText> & {
    foreground: number;
    fontSize: number;
    fontFamily: string;
  };
}

const Command = requireOptionalNativeModule("T3CommandText")
  ? requireNativeView<Props>("T3CommandText")
  : null;

export const NativeCommandText = Command
  ? function NativeCommandText({ lines }: { readonly lines: HighlightedLines }) {
      const { monoFontFamily, themeVariables } = useAppearancePreferences();
      const { fontSize } = useScaledTextRole("caption");
      const foreground = processColor(themeVariables["--color-foreground"]);
      const command = useMemo(
        () => ({
          ...commandText(lines),
          foreground: typeof foreground === "number" ? foreground : 0xff808080 | 0,
          fontSize,
          fontFamily: monoFontFamily,
        }),
        [lines, foreground, fontSize, monoFontFamily],
      );
      return <Command style={{ width: "100%", minHeight: fontSize * 1.5 }} command={command} />;
    }
  : null;
