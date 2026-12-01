/** The spoken language follows the device's language. */
export const AUTO_SPEECH_LANGUAGE = "auto";

const LANGUAGE_TAG = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

/**
 * Canonicalizes a spoken language: a BCP-47 tag or "auto". Underscores are accepted because
 * people paste tags such as `en_US`; Unicode and private-use extensions tune formatting, not
 * the spoken language, so they are dropped. Malformed values return null.
 */
export function normalizeSpeechLanguage(value: unknown): string | null {
  if (value === AUTO_SPEECH_LANGUAGE) return AUTO_SPEECH_LANGUAGE;
  if (typeof value !== "string") return null;
  try {
    const [canonical] = Intl.getCanonicalLocales(value.replaceAll("_", "-"));
    if (!canonical) return null;
    const language = canonical.replace(/-u-.*$/i, "").replace(/-x-.*$/i, "");
    return LANGUAGE_TAG.test(language) ? language : null;
  } catch {
    return null;
  }
}
