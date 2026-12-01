// The `polyfill` entries of these packages decide by matching "en" against some 700 locales:
// 540 ms of every cold start on an iPhone 17 Pro simulator. Hermes has neither class, so their
// absence decides. A module of its own, so the locale data imports after it find the classes.
if (!("DisplayNames" in Intl)) require("@formatjs/intl-displaynames/polyfill-force");
if (!("PluralRules" in Intl)) require("@formatjs/intl-pluralrules/polyfill-force");
