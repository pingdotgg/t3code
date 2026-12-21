import { brandText } from "@t3tools/shared/installIdentity";
import { initializeGT } from "gt-react-native";

import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

// Committed catalogs, so forks and offline installs never reach GT's CDN. English is the source.
// Required on demand: Metro runs every statically imported module at startup, and only one
// locale's catalog is ever used.
const CATALOGS: Readonly<Record<string, () => unknown>> = {
  es: () => require("./translations/es.json"),
  zh: () => require("./translations/zh.json"),
  "pt-BR": () => require("./translations/pt-BR.json"),
  fr: () => require("./translations/fr.json"),
  de: () => require("./translations/de.json"),
  ja: () => require("./translations/ja.json"),
  ko: () => require("./translations/ko.json"),
  pl: () => require("./translations/pl.json"),
  ru: () => require("./translations/ru.json"),
  sv: () => require("./translations/sv.json"),
};

// Translations name upstream's product like their English source, which the build renames.
function brandCatalog(catalog: unknown): unknown {
  if (typeof catalog === "string") return brandText(catalog);
  if (Array.isArray(catalog)) return catalog.map(brandCatalog);
  if (catalog !== null && typeof catalog === "object") {
    return Object.fromEntries(
      Object.entries(catalog).map(([key, entry]) => [key, brandCatalog(entry)]),
    );
  }
  return catalog;
}

initializeGT({
  defaultLocale: DEFAULT_LOCALE,
  locales: [...SUPPORTED_LOCALES],
  loadTranslations: async (locale: string) => brandCatalog(CATALOGS[locale]?.() ?? {}) as object,
});
