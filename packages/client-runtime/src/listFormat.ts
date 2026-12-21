import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

const conjunctionFormatters = new Map<string, Intl.ListFormat>();

function getConjunctionFormatter(
  locale: string,
  style: Intl.ListFormatStyle,
): Intl.ListFormat | null {
  if (typeof Intl === "undefined" || typeof Intl.ListFormat !== "function") {
    return null;
  }
  const cacheKey = `${locale}\0${style}`;
  let formatter = conjunctionFormatters.get(cacheKey);
  if (formatter === undefined) {
    try {
      formatter = new Intl.ListFormat(locale, { style, type: "conjunction" });
    } catch {
      return null;
    }
    conjunctionFormatters.set(cacheKey, formatter);
  }
  return formatter;
}

/** "A, B, and C" in `locale`. Hermes ships without Intl.ListFormat, so it joins with `resolve`. */
export function formatConjunctionList(
  items: ReadonlyArray<string>,
  locale: string,
  resolve: M = mSource,
  style: Intl.ListFormatStyle = "long",
): string {
  if (items.length <= 1) return items[0] ?? "";
  const effectiveLocale = locale.trim() || "en";
  const formatter = getConjunctionFormatter(effectiveLocale, style);
  if (formatter !== null) {
    return formatter.format(items);
  }
  // Chinese narrow conjunction uses enumeration comma (、) without spaces or awkward "和".
  if (style === "narrow" && /^zh(?:-|$)/i.test(effectiveLocale)) {
    return items.join("、");
  }
  if (items.length === 2) {
    return resolve(
      msg({ context: "list of two" })`${{ first: items[0]! }} and ${{ second: items[1]! }}`,
    );
  }
  let list = resolve(
    msg({
      context: "last two items of a list of three or more",
    })`${{ first: items.at(-2)! }}, and ${{ last: items.at(-1)! }}`,
  );
  for (let index = items.length - 3; index >= 0; index -= 1) {
    list = resolve(
      msg({
        context: "an item followed by the rest of a list",
      })`${{ first: items[index]! }}, ${{ rest: list }}`,
    );
  }
  return list;
}
