// GT validates every locale with Intl.Locale and English Intl.DisplayNames, and selects every plural
// branch with Intl.PluralRules; Hermes has none of them, so plural messages would render as raw ICU.
// gt-react-native's Babel plugin would inject these; plain requires keep the Metro and Babel config unchanged.
import { shouldPolyfill as shouldPolyfillCanonicalLocales } from "@formatjs/intl-getcanonicallocales/should-polyfill";
import { shouldPolyfill as shouldPolyfillLocale } from "@formatjs/intl-locale/should-polyfill";
import { Platform } from "react-native";

// Required in order, since imports would hoist above the checks: DisplayNames' locale data builds an
// Intl.Locale. The `polyfill` entry points load their implementation, CLDR likely-subtag and alias
// tables included, before asking whether the platform needs it, so the checks come first here.
if (shouldPolyfillCanonicalLocales()) require("@formatjs/intl-getcanonicallocales/polyfill-force");
if (shouldPolyfillLocale()) require("@formatjs/intl-locale/polyfill-force");
// Skip shouldPolyfill(): when native Intl.DisplayNames/PluralRules are missing, FormatJS runs
// intl-localematcher across the full generated locale lists on every Hermes cold start.
require("@formatjs/intl-displaynames/polyfill-force");
require("@formatjs/intl-displaynames/locale-data/en");
require("@formatjs/intl-pluralrules/polyfill-force");
require("@formatjs/intl-pluralrules/locale-data/en");

// English plural rules load with the app; a translated catalog's language loads with its catalog.
const PLURAL_RULES_LOCALE_DATA: Readonly<Record<string, () => unknown>> = {
  de: () => require("@formatjs/intl-pluralrules/locale-data/de"),
  es: () => require("@formatjs/intl-pluralrules/locale-data/es"),
  fr: () => require("@formatjs/intl-pluralrules/locale-data/fr"),
  ja: () => require("@formatjs/intl-pluralrules/locale-data/ja"),
  ko: () => require("@formatjs/intl-pluralrules/locale-data/ko"),
  pl: () => require("@formatjs/intl-pluralrules/locale-data/pl"),
  pt: () => require("@formatjs/intl-pluralrules/locale-data/pt"),
  ru: () => require("@formatjs/intl-pluralrules/locale-data/ru"),
  sv: () => require("@formatjs/intl-pluralrules/locale-data/sv"),
  zh: () => require("@formatjs/intl-pluralrules/locale-data/zh"),
};

/** Adds plural rules for a catalog locale such as `pt-BR` before its messages are formatted. */
export function loadPluralRulesLocaleData(locale: string): void {
  PLURAL_RULES_LOCALE_DATA[locale.split("-")[0] ?? ""]?.();
}

// The plural polyfill runs decimal arithmetic on every select: the markdown view asks for 101
// counts per message it mounts (~100 ms opening a long thread) and plural messages ask per render.
// A category depends only on the rules' resolved options and the number.
const selectPlural = Intl.PluralRules.prototype.select;
const rulesKeys = new WeakMap<Intl.PluralRules, string>();
const categoriesByRules = new Map<string, Map<number, Intl.LDMLPluralRule>>();
Intl.PluralRules.prototype.select = function (this: Intl.PluralRules, value: number) {
  if (typeof value !== "number") return selectPlural.call(this, value);
  let key = rulesKeys.get(this);
  if (key === undefined) {
    key = JSON.stringify(this.resolvedOptions());
    rulesKeys.set(this, key);
  }
  let categories = categoriesByRules.get(key);
  if (!categories || categories.size > 1000) {
    categories = new Map();
    categoriesByRules.set(key, categories);
  }
  const cached = categories.get(value);
  if (cached !== undefined) return cached;
  const category = selectPlural.call(this, value);
  categories.set(value, category);
  return category;
};

// Hermes on Android builds a fresh collator across JNI for every localeCompare, so sorting a few
// hundred labels took a quarter second; one shared collator compares the same way ~17x faster.
if (Platform.OS === "android") {
  const collator = new Intl.Collator();
  const localeCompare = String.prototype.localeCompare;
  String.prototype.localeCompare = function (
    this: string,
    that: string,
    locales?: Intl.LocalesArgument,
    options?: Intl.CollatorOptions,
  ) {
    return locales === undefined && options === undefined
      ? collator.compare(this, that)
      : localeCompare.call(this, that, locales, options);
  };

  // Date's locale methods pay the same per-call cost (~25x a shared formatter), so they reuse one
  // formatter per locale and options. Defaults follow ECMA-402 ToDateTimeOptions.
  const dateFields = ["weekday", "year", "month", "day"] as const;
  const timeFields = ["dayPeriod", "hour", "minute", "second", "fractionalSecondDigits"] as const;
  const formatters = new Map<string, Intl.DateTimeFormat>();
  const cachedDateMethod = (
    native: (locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) => string,
    required: "any" | "date" | "time",
    defaults: "all" | "date" | "time",
  ) =>
    function (this: Date, locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) {
      // Native keeps the spec's TypeError for a time style on a date-only method (and the
      // reverse), its own text for an invalid date, and inherited options the spread would drop.
      if (
        (options != null && Object.getPrototypeOf(options) !== Object.prototype) ||
        (required === "date" && options?.timeStyle !== undefined) ||
        (required === "time" && options?.dateStyle !== undefined) ||
        (options?.timeZone === undefined &&
          (options?.timeZoneName !== undefined ||
            options?.timeStyle === "full" ||
            options?.timeStyle === "long")) ||
        Number.isNaN(this.getTime())
      )
        return native.call(this, locales, options);
      // Intl.Locale objects stringify to their tags; JSON would collapse them all to {}. Without an
      // explicit zone, a UTC formatter shows the wall time shifted by the date's native local offset,
      // which follows device zone changes; a formatter bound to the device zone would keep its old
      // zone, and naming the current zone would mean building a formatter per call.
      const local = options?.timeZone === undefined;
      const key = JSON.stringify([
        required,
        defaults,
        typeof locales === "object" ? [locales].flat().map(String) : locales,
        options,
      ]);
      let formatter = formatters.get(key);
      if (!formatter) {
        const has = (fields: ReadonlyArray<keyof Intl.DateTimeFormatOptions>) =>
          fields.some((field) => options?.[field] !== undefined);
        const needsDefaults =
          options?.dateStyle === undefined &&
          options?.timeStyle === undefined &&
          !(required !== "time" && has(dateFields)) &&
          !(required !== "date" && has(timeFields));
        formatter = new Intl.DateTimeFormat(locales, {
          ...options,
          ...(local ? { timeZone: "UTC" } : {}),
          ...(needsDefaults && defaults !== "time"
            ? { year: "numeric", month: "numeric", day: "numeric" }
            : {}),
          ...(needsDefaults && defaults !== "date"
            ? { hour: "numeric", minute: "numeric", second: "numeric" }
            : {}),
        });
        formatters.set(key, formatter);
      }
      return formatter.format(
        local ? new Date(this.getTime() - this.getTimezoneOffset() * 60_000) : this,
      );
    };
  Date.prototype.toLocaleString = cachedDateMethod(Date.prototype.toLocaleString, "any", "all");
  Date.prototype.toLocaleDateString = cachedDateMethod(
    Date.prototype.toLocaleDateString,
    "date",
    "date",
  );
  Date.prototype.toLocaleTimeString = cachedDateMethod(
    Date.prototype.toLocaleTimeString,
    "time",
    "time",
  );
}
