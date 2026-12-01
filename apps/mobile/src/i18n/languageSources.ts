import type { LanguageSources } from "@t3tools/client-runtime/customLanguages";

export function loadLanguageSources(): LanguageSources {
  return {
    messages: require("../../../web/src/i18n/translations/en.json"),
    mobileMessages: require("./translations/en.json"),
    desktopMessages: require("../../../desktop/src/i18n/translations/en.json"),
  };
}
