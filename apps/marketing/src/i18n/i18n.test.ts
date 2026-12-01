import { expect, it } from "vite-plus/test";

import { en } from "./en";
import { messagesFor } from "./index";
import {
  fillTemplate,
  localeInfo,
  localeStaticPaths,
  localizedHref,
  templateParts,
} from "./locales";
import { tr } from "./tr";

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

it("offers Türkçe and generates its localized marketing routes", () => {
  expect(localeInfo("tr")).toEqual({ code: "tr", path: "tr", name: "Türkçe" });
  expect(localeStaticPaths()).toContainEqual({ params: { locale: "tr" }, props: { locale: "tr" } });
  expect(localizedHref("tr", "/")).toBe("/tr");
  expect(localizedHref("tr", "/download")).toBe("/tr/download");
});

it("loads the Turkish catalog with matching fields and placeholders", () => {
  const messages = messagesFor("tr");

  expect(messages).toBe(tr);
  expect(catalogShape(messages)).toEqual(catalogShape(en));
});

it("places the star count inside the Turkish navigation and accessibility labels", () => {
  const messages = messagesFor("tr");

  expect(templateParts(messages.layout.githubStars)).toEqual([
    "GitHub'da ",
    { key: "stars" },
    " yıldız",
  ]);
  expect(fillTemplate(messages.layout.starsLabel, { stars: "42.567" })).toBe(
    "GitHub'da T3 Code'a yıldız verin. Şu anda 42.567 yıldızı var.",
  );
});
