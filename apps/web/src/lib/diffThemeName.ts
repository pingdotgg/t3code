import type { ThemeSyntax } from "@t3tools/shared/themePalettes";
import { useSyncExternalStore } from "react";

import {
  getAppliedThemeSyntax,
  notifyThemeSyntaxListeners,
  subscribeToThemeSyntax,
} from "../themePalette";

/** pierre-light with every syntax color darkened until it reads on every light code surface. */
export const READABLE_LIGHT_THEME_NAME = "t3-light";

// Light mode uses a darker pierre-light so syntax stays readable on every code surface.
export const DIFF_THEME_NAMES = {
  light: READABLE_LIGHT_THEME_NAME,
  dark: "pierre-dark",
} as const;

export type DiffThemeName = string;

export const FNV_OFFSET_BASIS_32 = 0x811c9dc5;
export const FNV_PRIME_32 = 0x01000193;

export function fnv1a32(
  input: string,
  seed = FNV_OFFSET_BASIS_32,
  multiplier = FNV_PRIME_32,
): number {
  let hash = seed >>> 0;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, multiplier) >>> 0;
  }
  return hash >>> 0;
}

const syntaxThemeNames = new WeakMap<ThemeSyntax, string>();
const registeredSyntaxThemes = new Set<string>();
const loadingSyntaxThemes = new Set<string>();
let loadedPierre: typeof import("@pierre/diffs") | null = null;

// Highlights caches a palette by name, and a re-imported theme keeps its id, so the name follows
// the colors.
function syntaxThemeName(theme: "light" | "dark", syntax: ThemeSyntax): string {
  const known = syntaxThemeNames.get(syntax);
  if (known) return known;
  const name = `t3-syntax-${theme}-${fnv1a32(JSON.stringify(syntax)).toString(36)}`;
  syntaxThemeNames.set(syntax, name);
  return name;
}

// Imported syntax colors become a Highlights palette once it resolves; until then code keeps Pierre.
export function resolveDiffThemeName(theme: "light" | "dark"): DiffThemeName {
  const syntax = getAppliedThemeSyntax(theme);
  if (!syntax) return DIFF_THEME_NAMES[theme];
  const name = syntaxThemeName(theme, syntax);
  if (loadedPierre?.hasResolvedThemes([name], "highlights")) return name;
  if (!loadingSyntaxThemes.has(name)) {
    loadingSyntaxThemes.add(name);
    // Lazily load @pierre/diffs only when a custom syntax palette needs registration,
    // keeping @pierre/diffs out of the empty draft hero bundle.
    void Promise.all([import("@pierre/diffs"), import("./readableSyntaxTheme")])
      .then(async ([pierre]) => {
        loadedPierre = pierre;
        if (pierre.hasResolvedThemes([name], "highlights")) {
          notifyThemeSyntaxListeners();
          return;
        }
        if (!registeredSyntaxThemes.has(name)) {
          registeredSyntaxThemes.add(name);
          pierre.registerCustomTheme(
            name,
            async () => {
              const base = await pierre.getResolvedOrResolveTheme(
                DIFF_THEME_NAMES[theme],
                "highlights",
              );
              if (!base.zed) {
                throw new Error(`${DIFF_THEME_NAMES[theme]} has no Highlights palette`);
              }
              const foreground = syntax.foreground?.color;
              return {
                ...base.zed,
                name,
                style: {
                  ...base.zed.style,
                  ...(foreground ? { "editor.foreground": foreground } : {}),
                  syntax,
                },
              };
            },
            "zed",
          );
        }
        await pierre.resolveTheme(name, "highlights");
        notifyThemeSyntaxListeners();
      })
      .catch((cause: unknown) => {
        console.error(`Could not load the ${name} code theme.`, cause);
      })
      .finally(() => {
        loadingSyntaxThemes.delete(name);
      });
  }
  return DIFF_THEME_NAMES[theme];
}

export function useDiffThemeName(theme: "light" | "dark"): DiffThemeName {
  return useSyncExternalStore(subscribeToThemeSyntax, () => resolveDiffThemeName(theme));
}
