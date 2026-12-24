import type { EnvironmentSpeechModel, EnvironmentSpeechStatus } from "@t3tools/contracts/speech";
import { foldSearchText } from "@t3tools/shared/path";
import { effectiveSpeechLanguage } from "@t3tools/shared/speech";
import { type M, msg } from "gt-i18n";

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

export function compareLanguageLabels(left: string, right: string, locale: string): number {
  return speechLanguageLabel(left, locale).localeCompare(
    speechLanguageLabel(right, locale),
    locale,
  );
}

/** The languages a model can be told to expect, and what the preference comes down to with it. */
export function speechLanguageChoice(
  input: {
    readonly model: Pick<
      Extract<EnvironmentSpeechStatus, { supported: true }>,
      "languages" | "supportsLanguageDetection"
    > | null;
    readonly preference: string;
    readonly locale: string;
    readonly automaticLabel?: string | undefined;
  },
  resolve: M,
) {
  const { model, preference, locale } = input;
  const languages = model?.languages ?? [];
  const resolved = model
    ? effectiveSpeechLanguage(
        { languages, supportsLanguageDetection: model.supportsLanguageDetection ?? false },
        preference,
      )
    : preference;
  const language =
    resolved === "auto"
      ? (input.automaticLabel ?? resolve(msg("Auto-detect")))
      : speechLanguageLabel(resolved, locale);
  const unavailable =
    preference !== "auto" && preference !== resolved
      ? resolve(msg`${{ language: speechLanguageLabel(preference, locale) }} unavailable`)
      : null;
  return {
    label: unavailable
      ? resolve(msg`${{ language }} (${{ unavailable }})`)
      : preference === "auto" && resolved !== "auto"
        ? resolve(msg`Auto (${{ language }})`)
        : language,
    /** The preferred language, when this model can't transcribe it. */
    unavailable,
    languages: [...languages].sort((left, right) => compareLanguageLabels(left, right, locale)),
  };
}
