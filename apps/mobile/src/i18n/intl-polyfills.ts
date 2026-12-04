// GT validates every locale with Intl.Locale and English Intl.DisplayNames, and selects every plural
// branch with Intl.PluralRules; Hermes on iOS lacks them, while Android API 36 has native ICU.
// Install missing polyfills lazily where safe so FormatJS tables stay off the cold-start path.
import { Platform } from "react-native";

if (typeof Intl.getCanonicalLocales !== "function") {
  let canonicalLocalesLoaded = false;
  Object.defineProperty(Intl, "getCanonicalLocales", {
    configurable: true,
    enumerable: false,
    get() {
      if (!canonicalLocalesLoaded) {
        canonicalLocalesLoaded = true;
        require("@formatjs/intl-getcanonicallocales/polyfill-force");
      }
      return Intl.getCanonicalLocales;
    },
    set(value: typeof Intl.getCanonicalLocales) {
      canonicalLocalesLoaded = true;
      Object.defineProperty(Intl, "getCanonicalLocales", {
        configurable: true,
        enumerable: false,
        writable: true,
        value,
      });
    },
  });
}
if (typeof Intl.Locale !== "function") {
  let localeLoaded = false;
  Object.defineProperty(Intl, "Locale", {
    configurable: true,
    enumerable: false,
    get() {
      if (!localeLoaded) {
        localeLoaded = true;
        require("@formatjs/intl-locale/polyfill-force");
      }
      return Intl.Locale;
    },
    set(value: typeof Intl.Locale) {
      localeLoaded = true;
      Object.defineProperty(Intl, "Locale", {
        configurable: true,
        enumerable: false,
        writable: true,
        value,
      });
    },
  });
}

let displayNamesPolyfillLoaded = false;
Object.defineProperty(Intl, "DisplayNames", {
  configurable: true,
  enumerable: false,
  get() {
    if (!displayNamesPolyfillLoaded) {
      displayNamesPolyfillLoaded = true;
      require("@formatjs/intl-displaynames/polyfill-force");
      require("@formatjs/intl-displaynames/locale-data/en");
    }
    return Intl.DisplayNames;
  },
  set(value: typeof Intl.DisplayNames) {
    displayNamesPolyfillLoaded = true;
    Object.defineProperty(Intl, "DisplayNames", {
      configurable: true,
      enumerable: false,
      writable: true,
      value,
    });
  },
});

const PLURAL_RULE_LOCALE_LOADERS: Readonly<Record<string, () => void>> = {
  de: () => {
    require("@formatjs/intl-pluralrules/locale-data/de");
  },
  es: () => {
    require("@formatjs/intl-pluralrules/locale-data/es");
  },
  fr: () => {
    require("@formatjs/intl-pluralrules/locale-data/fr");
  },
  ja: () => {
    require("@formatjs/intl-pluralrules/locale-data/ja");
  },
  ko: () => {
    require("@formatjs/intl-pluralrules/locale-data/ko");
  },
  pl: () => {
    require("@formatjs/intl-pluralrules/locale-data/pl");
  },
  pt: () => {
    require("@formatjs/intl-pluralrules/locale-data/pt");
  },
  ru: () => {
    require("@formatjs/intl-pluralrules/locale-data/ru");
  },
  sv: () => {
    require("@formatjs/intl-pluralrules/locale-data/sv");
  },
  zh: () => {
    require("@formatjs/intl-pluralrules/locale-data/zh");
  },
};

const loadedPluralRuleLanguages = new Set<string>(["en"]);
let pluralRulesPolyfillLoaded = false;

function installPluralRulesPolyfill(): typeof Intl.PluralRules {
  if (!pluralRulesPolyfillLoaded) {
    pluralRulesPolyfillLoaded = true;
    require("@formatjs/intl-pluralrules/polyfill-force");
    require("@formatjs/intl-pluralrules/locale-data/en");
    // The polyfilled select runs decimal arithmetic on every call, and each Markdown view asks for
    // 0 to 100 when it mounts: about 30 ms on a cold open of a thread. A category depends only on
    // the resolved options and the number, so small counts are kept per set of options. With
    // fraction or significant digits, unresolved options like trailingZeroDisplay matter too.
    const selectPlural = Intl.PluralRules.prototype.select;
    const pluralOptionKeys = new WeakMap<Intl.PluralRules, string | null>();
    const pluralCategories = new Map<string, Array<Intl.LDMLPluralRule | undefined>>();
    Intl.PluralRules.prototype.select = function (this: Intl.PluralRules, n: number) {
      if (!Number.isInteger(n) || n < 0 || n > 100) return selectPlural.call(this, n);
      let key = pluralOptionKeys.get(this);
      if (key === undefined) {
        const options = this.resolvedOptions();
        key =
          options.minimumFractionDigits === 0 && options.minimumSignificantDigits === undefined
            ? JSON.stringify(options)
            : null;
        pluralOptionKeys.set(this, key);
      }
      if (key === null) return selectPlural.call(this, n);
      let categories = pluralCategories.get(key);
      if (!categories) pluralCategories.set(key, (categories = []));
      return (categories[n] ??= selectPlural.call(this, n));
    };
  }
  return Intl.PluralRules;
}

Object.defineProperty(Intl, "PluralRules", {
  configurable: true,
  enumerable: false,
  get() {
    return installPluralRulesPolyfill();
  },
  set(value: typeof Intl.PluralRules) {
    pluralRulesPolyfillLoaded = true;
    Object.defineProperty(Intl, "PluralRules", {
      configurable: true,
      enumerable: false,
      writable: true,
      value,
    });
  },
});

/** Loads the FormatJS Intl.PluralRules locale data for a non-English locale on demand. */
export function ensurePluralRulesLocaleData(locale: string): void {
  const language = locale.split(/[-_]/)[0]?.toLowerCase();
  if (!language || loadedPluralRuleLanguages.has(language)) return;
  const load = PLURAL_RULE_LOCALE_LOADERS[language];
  if (!load) return;
  installPluralRulesPolyfill();
  load();
  loadedPluralRuleLanguages.add(language);
}

// Hermes on Android builds a fresh collator across JNI for every localeCompare, so sorting a few
// hundred labels took a quarter second; one lazily constructed shared collator compares ~17x faster.
if (Platform.OS === "android") {
  let collator: Intl.Collator | undefined;
  const localeCompare = String.prototype.localeCompare;
  String.prototype.localeCompare = function (
    this: string,
    that: string,
    locales?: Intl.LocalesArgument,
    options?: Intl.CollatorOptions,
  ) {
    return locales === undefined && options === undefined
      ? (collator ??= new Intl.Collator()).compare(this, that)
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
        Number.isNaN(this.getTime())
      )
        return native.call(this, locales, options);
      // Intl.Locale objects stringify to their tags; JSON would collapse them all to {}. Without an
      // explicit zone the key carries the local offset, a cheap native read, so a device zone change
      // gets a new formatter; reading the zone's name would mean building a formatter per call.
      const key = JSON.stringify([
        required,
        defaults,
        typeof locales === "object" ? [locales].flat().map(String) : locales,
        options,
        options?.timeZone === undefined ? this.getTimezoneOffset() : null,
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
          ...(needsDefaults && defaults !== "time"
            ? { year: "numeric", month: "numeric", day: "numeric" }
            : {}),
          ...(needsDefaults && defaults !== "date"
            ? { hour: "numeric", minute: "numeric", second: "numeric" }
            : {}),
        });
        formatters.set(key, formatter);
      }
      return formatter.format(this);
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
