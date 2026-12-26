import { resolveLocale } from "@t3tools/client-runtime/locales";
import * as Effect from "effect/Effect";
import {
  getLocale,
  initializeGT,
  isMsg,
  m as currentMessages,
  setLocale,
  type M,
  type Msg,
} from "gt-i18n";
import { createMessages, lookupCachedTranslation } from "gt-i18n/internal";

import gtConfig from "../../gt.config.json";

export const DEFAULT_LOCALE = gtConfig.defaultLocale;
export const SUPPORTED_LOCALES: ReadonlyArray<string> = [DEFAULT_LOCALE, ...gtConfig.locales];

// English is the source text and loads nothing; every other catalog is its own lazy chunk.
const CATALOGS = import.meta.glob<unknown>(["./translations/*.json", "!./translations/en.json"], {
  import: "default",
});

// Sets GT up before it returns its promise, which only waits for English.
void initializeGT({
  defaultLocale: DEFAULT_LOCALE,
  locales: [...SUPPORTED_LOCALES],
  loadTranslations: async (locale) => (await CATALOGS[`./translations/${locale}.json`]?.()) ?? {},
});

const loaded = new Set([DEFAULT_LOCALE]);
const resolvers = new Map<string, M>();

// A message with values is an object, but models, rows and errors keep text: it travels as this
// marker and its JSON, and every resolver here reads it back, so a language switch still
// re-renders it. A plain `msg()` string needs no marker.
const STORED = "\u0001msg:";

/** A `msg()` message as text a model can store; `messagesFor` and `m` resolve it. */
export function asText(message: string | Msg): string {
  return typeof message === "string" ? message : STORED + JSON.stringify(message);
}

/**
 * A resolver that keeps copy unresolved, for helpers that take one: what they return is stored
 * text (see `asText`) that a view resolves later.
 */
export const storedMessages = ((message: string | Msg | null | undefined) =>
  message == null ? message : asText(message)) as M;

function readStored(text: string): string | Msg {
  if (!text.startsWith(STORED)) return text;
  try {
    const value: unknown = JSON.parse(text.slice(STORED.length));
    return isMsg(value) ? value : text;
  } catch {
    return text;
  }
}

// A title with the server's detail after it, as apps/web shows a toast title over its description.
const STORED_DETAIL = "\u0001msg+detail:";

/**
 * Stored text (see `asText`) for a `msg()` title followed by an untranslated detail, such as a
 * server error: the resolvers translate the title and append the detail.
 */
export function withDetail(title: string | Msg, detail: string): string {
  return STORED_DETAIL + JSON.stringify({ title: asText(title), detail });
}

const joinDetail = (title: string, detail: string) =>
  `${title}${/[.!?…]$/.test(title) ? " " : ": "}${detail}`;

const readingStored = (resolve: M): M => {
  const read = ((message: string | Msg | null | undefined, values?: Record<string, unknown>) => {
    if (typeof message === "string" && message.startsWith(STORED_DETAIL)) {
      try {
        const { title, detail } = JSON.parse(message.slice(STORED_DETAIL.length)) as {
          readonly title: string;
          readonly detail: string;
        };
        return joinDetail(read(title), detail);
      } catch {
        return message;
      }
    }
    return resolve(typeof message === "string" ? readStored(message) : message, values);
  }) as M;
  return read;
};

/**
 * Resolves `msg()` messages in `locale`, English when its catalog has not loaded. Views pass
 * `h.reads.i18n.locale`, so a language switch re-renders them; see `I18n.ts`.
 */
export function messagesFor(locale: string | undefined): M {
  const active = locale !== undefined && loaded.has(locale) ? locale : DEFAULT_LOCALE;
  let resolver = resolvers.get(active);
  if (resolver === undefined) {
    resolver = readingStored(
      createMessages({ getLocale: () => active, lookupTranslation: lookupCachedTranslation }),
    );
    resolvers.set(active, resolver);
    resolverLocales.set(resolver, active);
  }
  return resolver;
}

const resolverLocales = new WeakMap<M, string>();

/** The locale a `messagesFor` resolver reads, for formatting numbers alongside its copy. */
export const localeOf = (m: M): string | undefined => resolverLocales.get(m);

/** The locale whose catalog GT last switched to: English until `loadLocale` loads another. */
export const currentLocale = (): string => {
  const locale = getLocale();
  return loaded.has(locale) ? locale : DEFAULT_LOCALE;
};

/** The catalog locale for the `language` client setting; "system" follows the browser order. */
export const resolveUiLocale = (language: string, browserLocales: ReadonlyArray<string>) =>
  resolveLocale(language, browserLocales, SUPPORTED_LOCALES, DEFAULT_LOCALE);

/**
 * Loads `locale`'s catalog once and makes it GT's current locale, which code outside a view
 * (`m` from gt-i18n) reads. A failed load leaves the locale unloaded, so it renders English and
 * the next language change retries.
 */
export const loadLocale = Effect.fn("i18n.loadLocale")(function* (locale: string) {
  if (!SUPPORTED_LOCALES.includes(locale)) return false;
  const switched = yield* Effect.tryPromise({
    try: () => setLocale(locale),
    catch: () => "catalog unavailable",
  }).pipe(Effect.option);
  if (switched._tag === "None") return false;
  loaded.add(locale);
  return true;
});

/**
 * Resolves a `msg()` message in the language on screen, at call time, for text made outside a
 * view. Views resolve with `messagesFor` so they re-render on a switch. Import it from here, not
 * gt-i18n: this module sets GT up.
 */
export const m: M = readingStored(currentMessages);
