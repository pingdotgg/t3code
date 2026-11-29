// Hermes has no Intl.Locale, Intl.DisplayNames or Intl.PluralRules; without them gt-i18n can't
// pick plural branches and shared work-log summaries render as raw ICU ("{count, plural, ...}").
// Same polyfills as apps/mobile's i18n/intl-polyfills.ts, English only like the rest of this app.
import "@formatjs/intl-getcanonicallocales/polyfill";
import "@formatjs/intl-locale/polyfill";
import "@formatjs/intl-displaynames/polyfill";
import "@formatjs/intl-displaynames/locale-data/en";
import "@formatjs/intl-pluralrules/polyfill";
import "@formatjs/intl-pluralrules/locale-data/en";
