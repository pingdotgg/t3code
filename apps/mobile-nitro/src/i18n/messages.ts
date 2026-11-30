import { resolveLocaleSelection } from "@t3tools/client-runtime/locales";
import { decodeOptions, gtFallback } from "gt-i18n";
import { hashMessage } from "gt-i18n/internal";
import type { MFunctionType } from "gt-i18n/types";
import { useSyncExternalStore } from "react";

import gtConfig from "../../../mobile/gt.config.json" with { type: "json" };

type Catalog = Readonly<Record<string, unknown>>;
export type MessageResolver = MFunctionType;

export const DEFAULT_LOCALE = gtConfig.defaultLocale;
export const SUPPORTED_LOCALES: ReadonlyArray<string> = [DEFAULT_LOCALE, ...gtConfig.locales];

// apps/mobile's committed catalogs: apps/mobile's gt.config.json scans this app too, so one
// `vp run i18n:generate` there keeps both apps' keys. English is the source and loads nothing.
const CATALOGS: Readonly<Record<string, () => Promise<{ readonly default: Catalog }>>> = {
  es: () => import("../../../mobile/src/i18n/translations/es.json", { with: { type: "json" } }),
  zh: () => import("../../../mobile/src/i18n/translations/zh.json", { with: { type: "json" } }),
  "pt-BR": () =>
    import("../../../mobile/src/i18n/translations/pt-BR.json", { with: { type: "json" } }),
  fr: () => import("../../../mobile/src/i18n/translations/fr.json", { with: { type: "json" } }),
  de: () => import("../../../mobile/src/i18n/translations/de.json", { with: { type: "json" } }),
  ja: () => import("../../../mobile/src/i18n/translations/ja.json", { with: { type: "json" } }),
  ko: () => import("../../../mobile/src/i18n/translations/ko.json", { with: { type: "json" } }),
  pl: () => import("../../../mobile/src/i18n/translations/pl.json", { with: { type: "json" } }),
  ru: () => import("../../../mobile/src/i18n/translations/ru.json", { with: { type: "json" } }),
  sv: () => import("../../../mobile/src/i18n/translations/sv.json", { with: { type: "json" } }),
};

const loadedCatalogs = new Map<string, Catalog>([[DEFAULT_LOCALE, {}]]);
const listeners = new Set<() => void>();
let activeLocale = DEFAULT_LOCALE;
let formattingLocale = DEFAULT_LOCALE;
let requestedLocale = DEFAULT_LOCALE;

const hasIcuSyntax = (text: string) =>
  text.includes("{") || text.includes("'") || text.includes("<");

function resolve(locale: string, catalog: Catalog, message: string, variables = {}): string {
  const decoded = decodeOptions(message);
  const source = typeof decoded?.$_source === "string" ? decoded.$_source : message;
  const options = typeof decoded?.$_source === "string" ? decoded : variables;
  const target =
    locale === DEFAULT_LOCALE
      ? undefined
      : catalog[hashMessage(source, { ...options, $format: "ICU" })];
  if (typeof target === "string") {
    if (!hasIcuSyntax(target)) return target;
    return gtFallback(target, { ...options, $locale: locale, $_fallback: source });
  }
  if (!hasIcuSyntax(source)) return source;
  // Untranslated text is English, so it takes English plural rules.
  return gtFallback(source, { ...options, $locale: DEFAULT_LOCALE });
}

const makeResolver = (locale: string, catalog: Catalog) =>
  ((message, variables) =>
    typeof message === "string"
      ? resolve(locale, catalog, message, variables)
      : message) as MessageResolver;

let activeResolver = makeResolver(DEFAULT_LOCALE, {});

/**
 * Resolves a `msg()` string in the current UI language, at call time. For code outside React
 * (alerts, stores, notifications). Components use `useMessages()` so they re-render on a switch.
 */
export const m: MessageResolver = ((message, variables) =>
  activeResolver(message, variables)) as MessageResolver;

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** `m` for render: the component re-renders, with a new resolver, when the language changes. */
export function useMessages(): MessageResolver {
  return useSyncExternalStore(subscribe, () => activeResolver);
}

/** The catalog locale in use, such as "de". */
export function useLocale(): string {
  useSyncExternalStore(subscribe, () => activeResolver);
  return activeLocale;
}

/** The device tag the chosen language matched (such as "de-AT"), for dates and numbers. */
export function useFormattingLocale(): string {
  useSyncExternalStore(subscribe, () => activeResolver);
  return formattingLocale;
}

/** Activates the saved `language` setting; "system" follows `systemLocales`, the device's order. */
export async function applyLanguage(
  language: string,
  systemLocales: ReadonlyArray<string>,
): Promise<void> {
  const selection = resolveLocaleSelection(
    language,
    systemLocales,
    SUPPORTED_LOCALES,
    DEFAULT_LOCALE,
  );
  const locale = selection.catalogLocale;
  requestedLocale = locale;
  let catalog = loadedCatalogs.get(locale);
  if (catalog === undefined) {
    const load = CATALOGS[locale];
    catalog = load ? (await load()).default : {};
    loadedCatalogs.set(locale, catalog);
  }
  // A later call may have asked for another language while this catalog loaded.
  if (requestedLocale !== locale) return;
  if (locale === activeLocale && selection.formattingLocale === formattingLocale) return;
  activeLocale = locale;
  formattingLocale = selection.formattingLocale;
  activeResolver = makeResolver(locale, catalog);
  for (const listener of listeners) listener();
}
