import type * as View from "effect/ui/View";

import type { M, Msg as GtMsg } from "gt-i18n";

const LINK_SLOT = "\u0000";

/**
 * A translated sentence with elements inside it: `message` places each link's slot where the
 * element goes, so translators keep the whole sentence and its word order.
 */
export function InlineLinks<Msg, const K extends string = string>(
  m: M,
  message: (slot: Readonly<Record<K, string>>) => string | GtMsg,
  links: Readonly<Record<K, View.Content<Msg>>>,
): Array<View.Content<Msg> | string> {
  const names = Object.keys(links) as Array<K>;
  const text = m(
    message(
      Object.fromEntries(names.map((name) => [name, `${LINK_SLOT}${name}${LINK_SLOT}`])) as Record<
        K,
        string
      >,
    ),
  );
  return text
    .split(LINK_SLOT)
    .map((part, index) => (index % 2 === 1 ? (links[part as K] ?? part) : part));
}
