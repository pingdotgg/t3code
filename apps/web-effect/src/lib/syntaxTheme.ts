import type { ThemeAppearance, ThemeDefinition, ThemeSyntax } from "@t3tools/shared/themePalettes";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

type Diffs = typeof import("@pierre/diffs");

// apps/web's applied-syntax store (themePalette.ts): the painted theme's code colors.
const listeners = new Set<() => void>();
let appliedSyntax: ThemeDefinition["syntax"];

export function getAppliedThemeSyntax(appearance: ThemeAppearance): ThemeSyntax | undefined {
  return appliedSyntax?.[appearance];
}

function notifyThemeSyntaxListeners(): void {
  for (const listener of listeners) listener();
}

export function setAppliedThemeSyntax(syntax: ThemeDefinition["syntax"]): void {
  if (appliedSyntax === syntax) return;
  appliedSyntax = syntax;
  notifyThemeSyntaxListeners();
}

/** Each change of the applied syntax colors, and each syntax palette that finishes loading. */
export const themeSyntaxChanges: Stream.Stream<void> = Stream.callback<void>((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const listener = () => Queue.offerUnsafe(queue, undefined);
      listeners.add(listener);
      return listener;
    }),
    (listener) => Effect.sync(() => listeners.delete(listener)),
  ),
);

const syntaxThemeNames = new WeakMap<ThemeSyntax, string>();
const registeredSyntaxThemes = new Set<string>();
const loadingSyntaxThemes = new Set<string>();

function hashText(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

// Highlights caches a palette by name, and a re-imported theme keeps its id, so the name follows
// the colors.
function syntaxThemeName(appearance: ThemeAppearance, syntax: ThemeSyntax): string {
  const known = syntaxThemeNames.get(syntax);
  if (known) return known;
  const name = `t3-syntax-${appearance}-${hashText(JSON.stringify(syntax))}`;
  syntaxThemeNames.set(syntax, name);
  return name;
}

/** The palette name the applied syntax colors get, loaded or not. */
export function appliedSyntaxThemeName(appearance: ThemeAppearance): string | undefined {
  const syntax = getAppliedThemeSyntax(appearance);
  return syntax ? syntaxThemeName(appearance, syntax) : undefined;
}

/**
 * apps/web's resolveDiffThemeName: the applied syntax colors as a Highlights palette once it
 * resolves; until then, and for themes without syntax colors, `fallback`.
 */
export function resolveSyntaxThemeName(
  diffs: Diffs,
  appearance: ThemeAppearance,
  fallback: string,
): string {
  const syntax = getAppliedThemeSyntax(appearance);
  if (!syntax) return fallback;
  const name = syntaxThemeName(appearance, syntax);
  if (diffs.hasResolvedThemes([name], "highlights")) return name;
  if (!registeredSyntaxThemes.has(name)) {
    registeredSyntaxThemes.add(name);
    // The syntax replaces the base's, so pierre-light serves as well as the readable t3-light.
    const baseName = appearance === "dark" ? "pierre-dark" : "pierre-light";
    diffs.registerCustomTheme(
      name,
      async () => {
        const base = await diffs.getResolvedOrResolveTheme(baseName, "highlights");
        if (!base.zed) throw new Error(`${baseName} has no Highlights palette`);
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
  if (!loadingSyntaxThemes.has(name)) {
    loadingSyntaxThemes.add(name);
    // A failed load is forgotten, so the next read tries again, as Pierre's own loaders do.
    void Promise.resolve(diffs.resolveTheme(name, "highlights"))
      .then(notifyThemeSyntaxListeners, (cause: unknown) =>
        console.error(`Could not load the ${name} code theme.`, cause),
      )
      .finally(() => loadingSyntaxThemes.delete(name));
  }
  return fallback;
}
