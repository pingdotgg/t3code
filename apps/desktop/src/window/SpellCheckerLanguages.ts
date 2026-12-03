/** The only Chromium locale packaged builds ship, so Electron seeds the spellchecker with it. */
const PACKAGED_DEFAULT_LANGUAGE = "en-US";

const normalizeLanguageTag = (tag: string): string =>
  tag.split(/[.@]/)[0]!.replace(/_/g, "-").toLowerCase();

const baseLanguage = (tag: string): string => tag.toLowerCase().split("-")[0]!;

const findExactLanguage = (tag: string, available: ReadonlyArray<string>): string | undefined =>
  available.find((language) => language.toLowerCase() === tag);

const findBaseLanguage = (base: string, available: ReadonlyArray<string>): string | undefined =>
  available.find((language) => language.toLowerCase() === base) ??
  available.find((language) => language.toLowerCase().startsWith(`${base}-`));

/**
 * The dictionaries for the OS languages, or undefined when the session already has them. T3 Code
 * offers no dictionary picker, so the list is recomputed on each launch and follows OS changes.
 * English is the app's source language and always stays covered, as the packaged default did.
 */
export const resolveSpellCheckerLanguages = (
  current: ReadonlyArray<string>,
  preferredSystemLanguages: ReadonlyArray<string>,
  available: ReadonlyArray<string>,
): string[] | undefined => {
  const tags = preferredSystemLanguages.map(normalizeLanguageTag);
  // GLib follows en_GB with a generated "en", and Chromium's "en" is the en-US dictionary, so a tag
  // without a region is only a fallback and must not add another dictionary for its language.
  const exactMatches = tags.map((tag) =>
    tag.includes("-") ? findExactLanguage(tag, available) : undefined,
  );
  const coveredBases = new Set(
    exactMatches.flatMap((match) => (match ? [baseLanguage(match)] : [])),
  );
  const languages: string[] = [];
  tags.forEach((tag, index) => {
    let match = exactMatches[index];
    if (!match) {
      const base = baseLanguage(tag);
      if (coveredBases.has(base)) return;
      match = findBaseLanguage(base, available);
      if (match) coveredBases.add(base);
    }
    if (match && !languages.includes(match)) languages.push(match);
  });
  if (!coveredBases.has("en")) languages.push(PACKAGED_DEFAULT_LANGUAGE);
  const applied = current.length > 0 ? current : [PACKAGED_DEFAULT_LANGUAGE];
  if (
    languages.length === applied.length &&
    languages.every((language, index) => language === applied[index])
  )
    return undefined;
  return languages;
};
