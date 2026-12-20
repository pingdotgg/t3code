import type { BotEmotionLabel } from "@t3tools/contracts";
import { DEFAULT_MOBILE_THEME_ID, getMobileThemeVariables } from "@t3tools/shared/mobileTheme";
import {
  MOBILE_THEME_IDS,
  type MobileThemeId,
  type ThemeAppearance,
} from "@t3tools/shared/themePalettes";

const SHARED_MOBILE_THEME_ID_SET: ReadonlySet<string> = new Set(MOBILE_THEME_IDS);

export type BotEmotionTone =
  | "muted"
  | "secondary"
  | "emerald"
  | "fuchsia"
  | "sky"
  | "violet"
  | "warning"
  | "amber"
  | "rose";

export const BOT_EMOTION_DOT_TONE: Readonly<Record<BotEmotionLabel, BotEmotionTone>> = {
  neutral: "muted",
  happy: "emerald",
  excited: "fuchsia",
  thinking: "sky",
  surprised: "violet",
  concerned: "warning",
  sad: "secondary",
  apologetic: "rose",
};

export const BOT_EMOTION_TEXT_TONE: Readonly<Record<BotEmotionLabel, BotEmotionTone>> = {
  neutral: "muted",
  happy: "emerald",
  excited: "fuchsia",
  thinking: "sky",
  surprised: "violet",
  concerned: "amber",
  sad: "secondary",
  apologetic: "rose",
};

export interface BotBubbleCssVariables {
  readonly "--bot-bubble-user-bg": string;
  readonly "--bot-bubble-user-fg": string;
  readonly "--bot-bubble-reply-bg": string;
  readonly "--bot-bubble-failure-bg": string;
  readonly "--bot-bubble-failure-fg": string;
  readonly "--bot-bubble-limit-bg": string;
  readonly "--bot-bubble-limit-fg": string;
}

/**
 * Resolves the desktop bot chat bubble colors from the same shared theme derivation mobile uses.
 * Stock and built-in themes read directly from `getMobileThemeVariables`; custom and live-preview
 * themes resolve through the matching semantic CSS variables (`messageAction`, `muted`,
 * `errorSurface`, `warningSurface`) so theme switches and live edits stay in sync.
 */
export function resolveBotBubbleCssVariables(input: {
  readonly themeId: string | null | undefined;
  readonly appearance: ThemeAppearance;
}): BotBubbleCssVariables {
  const normalizedThemeId = input.themeId?.trim() || null;
  if (normalizedThemeId === null || SHARED_MOBILE_THEME_ID_SET.has(normalizedThemeId)) {
    const mobileThemeId = (normalizedThemeId ?? DEFAULT_MOBILE_THEME_ID) as MobileThemeId;
    const vars = getMobileThemeVariables(mobileThemeId, input.appearance);
    return {
      "--bot-bubble-user-bg": vars["--color-primary"],
      "--bot-bubble-user-fg": vars["--color-primary-foreground"],
      "--bot-bubble-reply-bg": vars["--color-grouped-card"],
      "--bot-bubble-failure-bg": vars["--color-danger"],
      "--bot-bubble-failure-fg": vars["--color-danger-foreground"],
      "--bot-bubble-limit-bg": vars["--color-warning"],
      "--bot-bubble-limit-fg": vars["--color-warning-foreground"],
    };
  }

  return {
    "--bot-bubble-user-bg": "var(--primary)",
    "--bot-bubble-user-fg": "var(--primary-foreground)",
    "--bot-bubble-reply-bg": "var(--muted)",
    "--bot-bubble-failure-bg": "var(--error-surface)",
    "--bot-bubble-failure-fg": "var(--error-foreground)",
    "--bot-bubble-limit-bg": "var(--warning-surface)",
    "--bot-bubble-limit-fg": "var(--warning-foreground)",
  };
}
