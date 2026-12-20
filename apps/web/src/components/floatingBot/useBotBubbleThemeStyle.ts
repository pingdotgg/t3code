import { resolveBotBubbleCssVariables } from "@t3tools/client-runtime/bot-bubble-colors";
import type { ThemeAppearance } from "@t3tools/shared/themePalettes";
import { type CSSProperties, useSyncExternalStore } from "react";

import { useOwnerWindow } from "../../lib/ownerWindow";

const styleCache = new Map<string, CSSProperties>();

function readDocumentThemeKey(doc: Document): string {
  const root = doc.documentElement;
  const appearance: ThemeAppearance = root.classList.contains("dark") ? "dark" : "light";
  const themeId = root.dataset.themeId?.trim() ?? "";
  return `${appearance}\u0000${themeId}`;
}

function botBubbleStyleForKey(key: string): CSSProperties {
  const cached = styleCache.get(key);
  if (cached !== undefined) return cached;
  const separator = key.indexOf("\u0000");
  const appearance: ThemeAppearance = key.slice(0, separator) === "dark" ? "dark" : "light";
  const themeId = key.slice(separator + 1) || null;
  const style = resolveBotBubbleCssVariables({ themeId, appearance }) as CSSProperties;
  styleCache.set(key, style);
  return style;
}

const DEFAULT_THEME_KEY = "light\u0000";

function getServerThemeKey(): string {
  return DEFAULT_THEME_KEY;
}

/**
 * Tracks the owner window's active appearance and theme id so desktop bot bubbles follow the
 * mobile palette rules across light, dark, built-in themes, custom themes, and live previews.
 */
export function useBotBubbleThemeStyle(): CSSProperties {
  const ownerWindow = useOwnerWindow();
  const key = useSyncExternalStore(
    (onStoreChange) => {
      if (typeof MutationObserver === "undefined") return () => {};
      const observer = new MutationObserver(onStoreChange);
      observer.observe(ownerWindow.document.documentElement, {
        attributes: true,
        attributeFilter: ["class", "data-theme-id"],
      });
      return () => observer.disconnect();
    },
    () => readDocumentThemeKey(ownerWindow.document),
    getServerThemeKey,
  );
  return botBubbleStyleForKey(key);
}
