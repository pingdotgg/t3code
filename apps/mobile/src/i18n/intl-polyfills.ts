// GT validates every locale with Intl.Locale and English Intl.DisplayNames, and selects every plural
// branch with Intl.PluralRules; Hermes has none of them, so plural messages would render as raw ICU.
// gt-react-native's Babel plugin would inject these; plain imports keep the Metro and Babel config unchanged.
import "@formatjs/intl-getcanonicallocales/polyfill";
import "@formatjs/intl-locale/polyfill";

// The `/polyfill` entries of these two run formatjs's best-fit locale matcher over every CLDR locale
// to decide, seconds of every cold start on slower phones. Checking for the API is enough.
if (!("DisplayNames" in Intl)) {
  require("@formatjs/intl-displaynames/polyfill-force");
  require("@formatjs/intl-displaynames/locale-data/en");
}
if (!("PluralRules" in Intl)) {
  require("@formatjs/intl-pluralrules/polyfill-force");
  require("@formatjs/intl-pluralrules/locale-data/en");
  require("@formatjs/intl-pluralrules/locale-data/de");
  require("@formatjs/intl-pluralrules/locale-data/es");
  require("@formatjs/intl-pluralrules/locale-data/fr");
  require("@formatjs/intl-pluralrules/locale-data/ja");
  require("@formatjs/intl-pluralrules/locale-data/ko");
  require("@formatjs/intl-pluralrules/locale-data/pt");
  require("@formatjs/intl-pluralrules/locale-data/ru");
  require("@formatjs/intl-pluralrules/locale-data/sv");
  require("@formatjs/intl-pluralrules/locale-data/zh");
}
