import type { EnvironmentSpeechModel } from "@t3tools/contracts/speech";
import { foldSearchText } from "@t3tools/shared/path";

const languageNames = new Map<string, Intl.DisplayNames>();

export function speechLanguageLabel(code: string, locale: string): string {
  // Hermes builds without Intl.DisplayNames fall back to the code.
  if (typeof Intl.DisplayNames !== "function") return code.toUpperCase();
  let names = languageNames.get(locale);
  if (!names) {
    names = new Intl.DisplayNames([locale], { type: "language" });
    languageNames.set(locale, names);
  }
  return names.of(code) ?? code.toUpperCase();
}

export function speechModelMatchesSearch(
  model: Pick<EnvironmentSpeechModel, "name" | "description" | "languages">,
  search: string,
  locale: string,
): boolean {
  const query = foldSearchText(search.trim());
  if (!query) return true;
  return foldSearchText(
    [
      model.name,
      model.description,
      ...model.languages.flatMap((code) => [code, speechLanguageLabel(code, locale)]),
    ].join(" "),
  ).includes(query);
}
