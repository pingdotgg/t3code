import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import {
  isVsCodeThemeFile,
  parseThemeImport,
  parseVsCodeThemeFile,
} from "@t3tools/shared/vscodeThemeImport";

import { CoreThemeDefinition, parseThemeFile } from "./CoreThemes.ts";

// Kept apart from CoreThemes so the import parsers (jsonc-parser) load with Settings, not the app.
// The shared importers resolve their errors as they throw; this keeps them marked so the dialog
// translates them in the viewer's language, as it does this module's own errors.
const KEEP_MARKED = ((text: string) => text) as MFunctionType;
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
