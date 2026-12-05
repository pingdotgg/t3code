import * as NodeModule from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

const native = {
  displayNames: Object.getOwnPropertyDescriptor(Intl, "DisplayNames"),
  pluralRules: Object.getOwnPropertyDescriptor(Intl, "PluralRules"),
};

function restoreIntlProperty(
  key: "DisplayNames" | "PluralRules",
  descriptor: PropertyDescriptor | undefined,
) {
  if (descriptor) Object.defineProperty(Intl, key, descriptor);
  else delete (Intl as Partial<typeof Intl>)[key];
}

describe("intl-polyfills", () => {
  beforeAll(async () => {
    await import("./intl-polyfills");
  });

  afterAll(() => {
    restoreIntlProperty("DisplayNames", native.displayNames);
    restoreIntlProperty("PluralRules", native.pluralRules);
  });

  it("installs DisplayNames and PluralRules directly via polyfill-force with locale data", () => {
    const require = NodeModule.createRequire(import.meta.url);
    expect(
      Boolean(require.cache[require.resolve("@formatjs/intl-displaynames/should-polyfill")]),
    ).toBe(false);
    expect(
      Boolean(require.cache[require.resolve("@formatjs/intl-pluralrules/should-polyfill")]),
    ).toBe(false);
    expect((Intl.DisplayNames as { polyfilled?: boolean }).polyfilled).toBe(true);
    expect((Intl.PluralRules as { polyfilled?: boolean }).polyfilled).toBe(true);
    expect(new Intl.DisplayNames(["en"], { type: "language" }).of("fr")).toBe("French");
    expect(new Intl.PluralRules("ru").select(2)).toBe("few");
  });

  it("keeps plural answers apart for rules that differ", () => {
    const counts = [0, 1, 2, 5, 21];
    const ask = (rules: Intl.PluralRules) => counts.map((count) => rules.select(count));
    expect(ask(new Intl.PluralRules("en"))).toEqual(["other", "one", "other", "other", "other"]);
    expect(ask(new Intl.PluralRules("en", { type: "ordinal" }))).toEqual([
      "other",
      "one",
      "two",
      "other",
      "one",
    ]);
    expect(ask(new Intl.PluralRules("ru"))).toEqual(["many", "one", "few", "many", "one"]);
    expect(new Intl.PluralRules("en", { minimumFractionDigits: 1 }).select(1)).toBe("other");
    expect(new Intl.PluralRules("en").select(1)).toBe("one");
  });
});
