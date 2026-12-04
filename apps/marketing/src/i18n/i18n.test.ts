import { expect, it } from "vite-plus/test";

import { en } from "./en";
import { messagesFor } from "./index";
import { LOCALES, templateParts } from "./locales";

function catalogShape(value: unknown): unknown {
  if (typeof value === "string" && value.trim()) {
    return {
      placeholders: templateParts(value)
        .flatMap((part) => (typeof part === "string" ? [] : [part.key]))
        .sort(),
    };
  }
  if (Array.isArray(value)) return value.map(catalogShape);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, catalogShape(child)]),
    );
  }
  return value;
}

it.each(LOCALES.map((l) => l.code))("%s has every field and placeholder of English", (locale) => {
  expect(catalogShape(messagesFor(locale))).toEqual(catalogShape(en));
});
