import { useSyncExternalStore } from "react";

import type { ThemeColorRole, ThemeColors } from "./sharedThemes";

export type Theme = "light" | "dark" | "system";

/** The script in index.html reads the same key, and paints the same colors, before this loads. */
const STORAGE_KEY = "cabricode:admin:theme";
const DARK_QUERY = "(prefers-color-scheme: dark)";

/** The tokens of index.css and the theme colors that `apps/web` gives them. */
const TOKENS: Readonly<Record<string, ThemeColorRole>> = {
  "--background": "canvas",
  "--foreground": "text",
  "--card": "surface",
  "--popover": "surfaceOverlay",
  "--primary": "messageAction",
  "--primary-foreground": "messageActionForeground",
  "--secondary": "secondary",
  "--secondary-foreground": "secondaryForeground",
  "--muted": "muted",
  "--muted-foreground": "mutedForeground",
  "--accent": "accentSurface",
  "--accent-foreground": "accentSurfaceForeground",
  "--border": "border",
  "--input": "input",
  "--ring": "focus",
  "--sidebar": "sidebar",
  "--sidebar-border": "sidebarBorder",
  "--sidebar-row-hover": "sidebarRowHover",
  "--sidebar-row-active": "sidebarRowActive",
  "--sidebar-row-selected": "sidebarRowSelected",
};

export type OrgColors = Readonly<Partial<Record<"light" | "dark", ThemeColors>>>;

const listeners = new Set<() => void>();
let theme: Theme = "system";
let orgColors: OrgColors | null = null;

const storedTheme = (): Theme => {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return stored === "light" || stored === "dark" ? stored : "system";
  } catch {
    return "system";
  }
};

const paint = () => {
  const dark = theme === "dark" || (theme === "system" && window.matchMedia(DARK_QUERY).matches);
  const colors = orgColors?.[dark ? "dark" : "light"];
  const background = colors?.canvas ?? (dark ? "#000000" : "#fcfcfc");
  const root = document.documentElement;
  root.classList.add("no-transitions");
  root.classList.toggle("dark", dark);
  root.style.colorScheme = dark ? "dark" : "light";
  root.style.backgroundColor = background;
  // Through the CSSOM, which the Content-Security-Policy leaves alone.
  for (const [token, role] of Object.entries(TOKENS)) {
    if (colors) root.style.setProperty(token, colors[role]);
    else root.style.removeProperty(token);
  }
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", background);
  // Reading the layout applies the class before the next frame takes it away.
  void root.offsetHeight;
  requestAnimationFrame(() => root.classList.remove("no-transitions"));
};

const show = (next: Theme) => {
  theme = next;
  paint();
  for (const listener of listeners) listener();
};

/** Paints the dashboard in an org's colors, or in its own for null and for a missing appearance. */
export const setOrgColors = (next: OrgColors | null) => {
  if (next === orgColors) return;
  orgColors = next;
  paint();
};

export const setTheme = (next: Theme) => {
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // A browser that stores nothing still gets the theme until the page closes.
  }
  show(next);
};

/** Follows the choice made in another tab, and the system while nothing else is chosen. */
export const startTheme = () => {
  show(storedTheme());
  window.matchMedia(DARK_QUERY).addEventListener("change", paint);
  window.addEventListener("storage", (event) => {
    // The key is null when the whole storage was cleared.
    if (event.key === STORAGE_KEY || event.key === null) show(storedTheme());
  });
};

export const getTheme = () => theme;

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export const useTheme = () => useSyncExternalStore(subscribe, getTheme, getTheme);
