import { DEFAULT_MOBILE_THEME_ID, getMobileThemeVariables } from "@t3tools/shared/mobileTheme";
import { BUILT_IN_THEMES, type MobileThemeId } from "@t3tools/shared/themePalettes";
import { describe, expect, it } from "vite-plus/test";

import {
  BOT_EMOTION_DOT_TONE,
  BOT_EMOTION_TEXT_TONE,
  resolveBotBubbleCssVariables,
} from "./botBubbleColors.ts";

describe("resolveBotBubbleCssVariables", () => {
  it("matches mobile theme bubble variables for stock and every built-in theme in light and dark", () => {
    const themeIds: ReadonlyArray<readonly [string | null, MobileThemeId]> = [
      [null, DEFAULT_MOBILE_THEME_ID],
      [DEFAULT_MOBILE_THEME_ID, DEFAULT_MOBILE_THEME_ID],
      ...BUILT_IN_THEMES.map((theme) => [theme.id, theme.id as MobileThemeId] as const),
    ];

    for (const [inputThemeId, mobileThemeId] of themeIds) {
      for (const appearance of ["light", "dark"] as const) {
        const mobile = getMobileThemeVariables(mobileThemeId, appearance);
        expect(resolveBotBubbleCssVariables({ themeId: inputThemeId, appearance })).toEqual({
          "--bot-bubble-user-bg": mobile["--color-primary"],
          "--bot-bubble-user-fg": mobile["--color-primary-foreground"],
          "--bot-bubble-reply-bg": mobile["--color-grouped-card"],
          "--bot-bubble-failure-bg": mobile["--color-danger"],
          "--bot-bubble-failure-fg": mobile["--color-danger-foreground"],
          "--bot-bubble-limit-bg": mobile["--color-warning"],
          "--bot-bubble-limit-fg": mobile["--color-warning-foreground"],
        });
      }
    }
  });

  it("maps custom and preview themes to the matching CSS variables", () => {
    for (const themeId of ["custom-sunrise", "__preview"]) {
      expect(resolveBotBubbleCssVariables({ themeId, appearance: "dark" })).toEqual({
        "--bot-bubble-user-bg": "var(--primary)",
        "--bot-bubble-user-fg": "var(--primary-foreground)",
        "--bot-bubble-reply-bg": "var(--muted)",
        "--bot-bubble-failure-bg": "var(--error-surface)",
        "--bot-bubble-failure-fg": "var(--error-foreground)",
        "--bot-bubble-limit-bg": "var(--warning-surface)",
        "--bot-bubble-limit-fg": "var(--warning-foreground)",
      });
    }
  });

  it("covers every emotion label consistently between dot and text tones", () => {
    expect(Object.keys(BOT_EMOTION_DOT_TONE).toSorted()).toEqual(
      Object.keys(BOT_EMOTION_TEXT_TONE).toSorted(),
    );
    expect(BOT_EMOTION_DOT_TONE.thinking).toBe("sky");
    expect(BOT_EMOTION_DOT_TONE.sad).toBe("secondary");
    expect(BOT_EMOTION_DOT_TONE.concerned).toBe("warning");
    expect(BOT_EMOTION_TEXT_TONE.concerned).toBe("amber");
  });
});
