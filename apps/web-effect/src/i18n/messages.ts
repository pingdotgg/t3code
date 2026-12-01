import { resolveLocale } from "@t3tools/client-runtime/locales";
import * as Effect from "effect/Effect";
import { decodeOptions, gtFallback } from "gt-i18n";
import { hashMessage } from "gt-i18n/internal";
import type { MFunctionType } from "gt-i18n/types";

import gtConfig from "../../gt.config.json";

type Catalog = Readonly<Record<string, string>>;

export const DEFAULT_LOCALE = gtConfig.defaultLocale;
export const SUPPORTED_LOCALES: ReadonlyArray<string> = [DEFAULT_LOCALE, ...gtConfig.locales];

// English is the source text and loads nothing; every other catalog is its own lazy chunk.
const CATALOGS = import.meta.glob<Catalog>(["./translations/*.json", "!./translations/en.json"], {
  import: "default",
});

const catalogs = new Map<string, Catalog>([[DEFAULT_LOCALE, {}]]);
const resolvers = new Map<string, MFunctionType>();

function resolverFor(locale: string, catalog: Catalog): MFunctionType {
  const resolve = (message: string, variables: Record<string, unknown> = {}) => {
    const decoded = decodeOptions(message);
    const encodedSource = decoded?.$_source;
    const source = typeof encodedSource === "string" ? encodedSource : message;
    const options = typeof encodedSource === "string" && decoded ? decoded : variables;
    const target =
      locale === DEFAULT_LOCALE
        ? undefined
        : catalog[hashMessage(source, { ...options, $format: "ICU" })];
    // Untranslated text is English, so it takes English plural rules.
    return target === undefined
      ? gtFallback(source, { ...options, $locale: DEFAULT_LOCALE })
      : gtFallback(target, { ...options, $locale: locale, $_fallback: source });
  };
  // A message without separate variables carries its options encoded, so its text is fixed:
  // views resolve the same labels on every render, and decoding and ICU formatting add up.
  const resolved = new Map<string, string>();
  const cached = (message: string) => {
    let text = resolved.get(message);
    if (text === undefined) {
      if (resolved.size >= 4096) resolved.clear();
      text = resolve(message);
      resolved.set(message, text);
    }
    return text;
  };
  return ((message, variables) =>
    typeof message !== "string"
      ? message
      : variables === undefined
        ? cached(message)
        : resolve(message, variables)) as MFunctionType;
}

/**
 * Resolves `msg()` strings in `locale`, English when its catalog has not loaded. Views pass
 * `h.reads.i18n.locale`, so a language switch re-renders them; see `I18n.ts`.
 */
export function messagesFor(locale: string | undefined): MFunctionType {
  const active = locale !== undefined && catalogs.has(locale) ? locale : DEFAULT_LOCALE;
  let resolver = resolvers.get(active);
  if (resolver === undefined) {
    resolver = resolverFor(active, catalogs.get(active) ?? {});
    resolvers.set(active, resolver);
  }
  return resolver;
}

/** The catalog locale for the `language` client setting; "system" follows the browser order. */
export const resolveUiLocale = (language: string, browserLocales: ReadonlyArray<string>) =>
  resolveLocale(language, browserLocales, SUPPORTED_LOCALES, DEFAULT_LOCALE);

/**
 * Loads `locale`'s catalog once. Vite's chunk import is a Promise, so it runs in
 * `Effect.tryPromise`; a failed load leaves the locale unloaded, so it renders English and the
 * next language change retries.
 */
export const loadLocale = Effect.fn("i18n.loadLocale")(function* (locale: string) {
  if (catalogs.has(locale)) return true;
  const load = CATALOGS[`./translations/${locale}.json`];
  if (load === undefined) return false;
  const catalog = yield* Effect.tryPromise({ try: load, catch: () => "catalog unavailable" }).pipe(
    Effect.option,
  );
  if (catalog._tag === "None") return false;
  catalogs.set(locale, catalog.value);
  return true;
});
