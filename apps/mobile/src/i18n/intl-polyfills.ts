// GT validates every locale with Intl.Locale and English Intl.DisplayNames, and selects every plural
// branch with Intl.PluralRules; Hermes has none of them, so plural messages would render as raw ICU.
// gt-react-native's Babel plugin would inject these; plain imports keep the Metro and Babel config unchanged.
import "@formatjs/intl-getcanonicallocales/polyfill";
import "@formatjs/intl-locale/polyfill";
// Skip shouldPolyfill(): when native Intl.DisplayNames/PluralRules are missing, FormatJS runs
// intl-localematcher across the full generated locale lists on every Hermes cold start.
import "@formatjs/intl-displaynames/polyfill-force";
import "@formatjs/intl-displaynames/locale-data/en";
import "@formatjs/intl-pluralrules/polyfill-force";
import "@formatjs/intl-pluralrules/locale-data/en";
import "@formatjs/intl-pluralrules/locale-data/de";
import "@formatjs/intl-pluralrules/locale-data/es";
import "@formatjs/intl-pluralrules/locale-data/fr";
import "@formatjs/intl-pluralrules/locale-data/ja";
import "@formatjs/intl-pluralrules/locale-data/ko";
import "@formatjs/intl-pluralrules/locale-data/pt";
import "@formatjs/intl-pluralrules/locale-data/ru";
import "@formatjs/intl-pluralrules/locale-data/sv";
import "@formatjs/intl-pluralrules/locale-data/zh";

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
