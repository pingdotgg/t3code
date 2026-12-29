import { registerCustomTheme } from "@pierre/diffs";
import { useSyncExternalStore, type CSSProperties } from "react";
import { useRenderedAppearance } from "~/hooks/useTheme";
import { useDiffThemeName } from "~/lib/diffRendering";

const storageKey = "pipeline:code-theme";

function palette(
  id: string,
  label: string,
  highlight: string,
  isDark: boolean,
  bg: string,
  fg: string,
) {
  return {
    id,
    label,
    highlight,
    isDark,
    bg,
    fg,
    gutterBg: bg,
    gutterBorder: `color-mix(in srgb, ${fg} 12%, ${bg})`,
    activeLine: `color-mix(in srgb, ${fg} 7%, ${bg})`,
    popupBg: `color-mix(in srgb, ${fg} 5%, ${bg})`,
  };
}

function intellij(isDark: boolean) {
  const id = isDark ? "intellij-dark" : "intellij-light";
  const colors = isDark
    ? {
        bg: "#1e1f22",
        fg: "#bcbec4",
        gutterBg: "#1e1f22",
        gutterBorder: "#2b2d30",
        activeLine: "#26282e",
        popupBg: "#2b2d30",
      }
    : {
        bg: "#ffffff",
        fg: "#080808",
        gutterBg: "#f7f8fa",
        gutterBorder: "#ebecf0",
        activeLine: "#f5f8fe",
        popupBg: "#f7f8fa",
      };
  const syntax = isDark
    ? {
        keyword: "#cf8e6d",
        function: "#56a8f5",
        string: "#6aab73",
        comment: "#7a7e85",
        type: "#56a8f5",
        number: "#2aacb8",
        property: "#c77dbb",
      }
    : {
        keyword: "#0033b3",
        function: "#00627a",
        string: "#067d17",
        comment: "#8c8c8c",
        type: "#0033b3",
        number: "#1750eb",
        property: "#871094",
      };
  registerCustomTheme(
    id,
    async () => ({
      name: id,
      appearance: isDark ? "dark" : "light",
      style: {
        "editor.background": colors.bg,
        "editor.foreground": colors.fg,
        "editor.active_line.background": colors.activeLine,
        syntax: {
          ...syntax,
          boolean: syntax.keyword,
          "variable.member": syntax.property,
          "function.method": syntax.function,
          "type.builtin": syntax.type,
        },
      },
    }),
    "zed",
  );
  const label = isDark ? "IntelliJ Dark" : "IntelliJ Light";
  return { id, label, highlight: id, isDark, ...colors };
}

export const codeThemes = [
  intellij(true),
  intellij(false),
  palette("vs-dark", "VS Code Dark", "dark-plus", true, "#1e1e1e", "#d4d4d4"),
  palette("vs-light", "VS Code Light", "light-plus", false, "#ffffff", "#000000"),
  palette("github-dark", "GitHub Dark", "github-dark-default", true, "#0d1117", "#e6edf3"),
  palette("github-light", "GitHub Light", "github-light-default", false, "#ffffff", "#1f2328"),
  palette("one-dark", "One Dark", "one-dark-pro", true, "#282c34", "#abb2bf"),
  palette("dracula", "Dracula", "dracula", true, "#282a36", "#f8f8f2"),
  palette("tokyo-night", "Tokyo Night", "tokyo-night", true, "#1a1b26", "#a9b1d6"),
];

function subscribe(change: () => void) {
  window.addEventListener(storageKey, change);
  window.addEventListener("storage", change);
  return () => {
    window.removeEventListener(storageKey, change);
    window.removeEventListener("storage", change);
  };
}
function readTheme() {
  return localStorage.getItem(storageKey);
}
export function selectCodeTheme(id: string) {
  localStorage.setItem(storageKey, id);
  window.dispatchEvent(new CustomEvent(storageKey));
}

export function useCodeTheme() {
  const appearance = useRenderedAppearance();
  const system = useDiffThemeName(appearance);
  const id = useSyncExternalStore(subscribe, readTheme, () => null);
  const theme = codeThemes.find((entry) => entry.id === id);
  const isDark = theme?.isDark ?? appearance === "dark";
  const style: CSSProperties = {
    colorScheme: isDark ? "dark" : "light",
    ...(theme && {
      "--background": theme.bg,
      "--contrast-foreground": theme.fg,
      "--contrast-muted-foreground": `color-mix(in srgb, ${theme.fg} 67%, ${theme.bg})`,
      "--contrast-border": theme.gutterBorder,
      "--muted": theme.popupBg,
      "--primary": isDark ? "#79a7ff" : "#3574f0",
    }),
    "--code-gutter": theme?.gutterBg ?? "var(--background)",
    "--code-guide": theme?.gutterBorder ?? "var(--contrast-border)",
    "--code-active":
      theme?.activeLine ?? "color-mix(in srgb, var(--primary) 7%, var(--background))",
    "--popover": theme?.popupBg ?? (isDark ? "#2b2d30" : "#f7f8fa"),
    "--contrast-popover-foreground": theme?.fg ?? (isDark ? "#dfe1e5" : "#1f2328"),
    "--code-selection": isDark ? "#2e436e" : "#d4e2ff",
  } as CSSProperties;
  return { id: theme?.id ?? "system", highlight: theme?.highlight ?? system, isDark, style };
}
