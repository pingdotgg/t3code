import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import type { ThemeDefinition } from "@t3tools/shared/themePalettes";
import {
  isVsCodeThemeFile,
  pairVsCodeThemes,
  parseThemeImport,
  parseVsCodeThemeFile,
  resolveThemeLabelCollisions,
} from "@t3tools/shared/vscodeThemeImport";

import { CoreThemeDefinition, parseThemeFile } from "../../domain/settings/CoreThemes.ts";

// Kept apart from CoreThemes so the import parsers (jsonc-parser) load with Settings, not the app.
// The shared importers resolve their errors as they throw; this keeps them marked so the dialog
// translates them in the viewer's language, as it does this module's own errors.
const KEEP_MARKED = ((text: string) => text) as M;
const toCoreTheme = Schema.decodeUnknownSync(CoreThemeDefinition);

/** T3 Code theme files, one or a list, and VS Code color themes (which may hold comments). */
export function parseThemeFiles(text: string): ReadonlyArray<CoreThemeDefinition> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return [toCoreTheme(parseThemeImport(text, KEEP_MARKED))];
  }
  const themes = (Array.isArray(value) ? value : [value]).map((entry: unknown) =>
    isVsCodeThemeFile(entry)
      ? toCoreTheme(parseVsCodeThemeFile(entry, KEEP_MARKED))
      : parseThemeFile(entry),
  );
  if (themes.length === 0) throw new Error(msg("The file has no themes."));
  return themes;
}

export interface ThemeBatchFailure {
  readonly name: string;
  /** Marked text, translated where it shows. */
  readonly message: string;
}

/**
 * apps/web's batch import: each file is one theme, and the light and dark files of one VS Code
 * theme pair into a single theme that follows the system appearance.
 */
export function parseThemeBatch(
  files: ReadonlyArray<{ readonly name: string; readonly text: string }>,
): {
  readonly themes: ReadonlyArray<CoreThemeDefinition>;
  readonly failures: ReadonlyArray<ThemeBatchFailure>;
} {
  const failures: ThemeBatchFailure[] = [];
  const parsed: Array<{ theme: ThemeDefinition; sourceName: string }> = [];
  for (const file of files) {
    try {
      parsed.push({ sourceName: file.name, theme: parseThemeImport(file.text, KEEP_MARKED) });
    } catch (cause) {
      failures.push({
        name: file.name,
        message: cause instanceof Error ? cause.message : msg("not a theme file"),
      });
    }
  }
  const paired = pairVsCodeThemes(resolveThemeLabelCollisions(parsed));
  const themes = resolveThemeLabelCollisions(paired.map((theme) => ({ theme }))).map((theme) =>
    toCoreTheme(theme),
  );
  return { themes, failures };
}
