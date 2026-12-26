import type * as Html from "effect/ui/html/Html";
import {
  hasRightToLeftLetter,
  POP_DIRECTIONAL_ISOLATE,
  textDirection,
  textDirectionIsolate,
} from "@t3tools/shared/textDirection";

/**
 * `text` in a Unicode bidi isolate, for a native `title` tooltip: the browser lays it out in the
 * element's direction, so a right-to-left name would otherwise lose its opening words' order.
 */
export const bidiTitle = (text: string) =>
  `${textDirectionIsolate(text)}${text}${POP_DIRECTIONAL_ISOLATE}`;

/** `label` with the `name` it contains isolated in its own text direction, as apps/web's `<bdi>`. */
export const withIsolatedName = <M>(h: Html.H<M>, label: string, name: string) => {
  const start = name === "" ? -1 : label.indexOf(name);
  if (start < 0) return [label];
  return [
    label.slice(0, start),
    h.bdi.attr("dir", textDirection(name)).children(name),
    label.slice(start + name.length),
  ];
};

/** `text` isolated only when it holds a right-to-left letter, for a name joined into a line. */
export const isolateRightToLeft = (text: string) =>
  hasRightToLeftLetter(text) ? bidiTitle(text) : text;
