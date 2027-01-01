import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

let conjunction: { locale: string; formatter: Intl.ListFormat } | undefined;

/**
 * "A, B, and C" in the language of `locale`, whose region would drop the last comma.
 * Hermes ships without Intl.ListFormat, so it joins with `resolve`.
 */
export function formatConjunctionList(
  items: ReadonlyArray<string>,
  locale: string,
  resolve: M = mSource,
): string {
  if (typeof Intl.ListFormat === "function") {
    if (conjunction?.locale !== locale)
      conjunction = {
        locale,
        formatter: new Intl.ListFormat(locale.split("-")[0], { type: "conjunction" }),
      };
    return conjunction.formatter.format(items);
  }
  if (items.length <= 1) return items[0] ?? "";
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
