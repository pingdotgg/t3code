import * as NodeModule from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({ Platform: { OS: "android" } }));

const native = {
  PluralRules: Intl.PluralRules,
  Collator: Intl.Collator,
  localeCompare: String.prototype.localeCompare,
  toLocaleString: Date.prototype.toLocaleString,
  toLocaleDateString: Date.prototype.toLocaleDateString,
  toLocaleTimeString: Date.prototype.toLocaleTimeString,
  displayNames: Object.getOwnPropertyDescriptor(Intl, "DisplayNames"),
  pluralRules: Object.getOwnPropertyDescriptor(Intl, "PluralRules"),
};
const timeZone = process.env.TZ;

function restoreIntlProperty(
  key: "DisplayNames" | "PluralRules",
  descriptor: PropertyDescriptor | undefined,
) {
  if (descriptor) Object.defineProperty(Intl, key, descriptor);
  else delete (Intl as Partial<typeof Intl>)[key];
}

let collatorConstructs = 0;
let ensurePluralRulesLocaleData: (locale: string) => void;

describe("intl-polyfills", () => {
  beforeAll(async () => {
    Intl.Collator = new Proxy(native.Collator, {
      construct(target, args, newTarget) {
        collatorConstructs += 1;
        return Reflect.construct(target, args, newTarget);
      },
    });
    ({ ensurePluralRulesLocaleData } = await import("./intl-polyfills"));
  });
  afterAll(() => {
    Intl.Collator = native.Collator;
    String.prototype.localeCompare = native.localeCompare;
    Date.prototype.toLocaleString = native.toLocaleString;
    Date.prototype.toLocaleDateString = native.toLocaleDateString;
    Date.prototype.toLocaleTimeString = native.toLocaleTimeString;
    restoreIntlProperty("DisplayNames", native.displayNames);
    restoreIntlProperty("PluralRules", native.pluralRules);
    if (timeZone === undefined) delete process.env.TZ;
    else process.env.TZ = timeZone;
  });

  it("defers Android Intl.Collator construction until the first localeCompare call", () => {
    expect(collatorConstructs).toBe(0);
    expect("a".localeCompare("b")).toBeLessThan(0);
    expect(collatorConstructs).toBe(1);
    expect("b".localeCompare("a")).toBeGreaterThan(0);
    expect(collatorConstructs).toBe(1);
  });

  it("defers DisplayNames and PluralRules until accessed with lazy non-English locale data", () => {
    const require = NodeModule.createRequire(import.meta.url);
    expect(
      Boolean(require.cache[require.resolve("@formatjs/intl-displaynames/should-polyfill")]),
    ).toBe(false);
    expect(
      Boolean(require.cache[require.resolve("@formatjs/intl-displaynames/polyfill-force")]),
    ).toBe(false);
    expect(
      Boolean(require.cache[require.resolve("@formatjs/intl-pluralrules/should-polyfill")]),
    ).toBe(false);
    expect(
      Boolean(require.cache[require.resolve("@formatjs/intl-pluralrules/polyfill-force")]),
    ).toBe(false);
    // First access installs @formatjs/intl-pluralrules/polyfill-force + en locale data lazily.
    expect((Intl.PluralRules as { polyfilled?: boolean }).polyfilled).toBe(true);
    // First access installs @formatjs/intl-displaynames/polyfill-force + en locale data lazily.
    expect((Intl.DisplayNames as { polyfilled?: boolean }).polyfilled).toBe(true);
    expect(new Intl.DisplayNames(["en"], { type: "language" }).of("fr")).toBe("French");

    // Non-English plural rules load lazily via ensurePluralRulesLocaleData.
    expect(
      Boolean(require.cache[require.resolve("@formatjs/intl-pluralrules/locale-data/pl")]),
    ).toBe(false);
    ensurePluralRulesLocaleData("pl");
    expect(new Intl.PluralRules("pl").select(2)).toBe("few");
    ensurePluralRulesLocaleData("pt-BR");
    expect(new Intl.PluralRules("pt-BR").select(1)).toBe("one");
  });

  it("selects the plural category each set of options gives and caches 0..100", () => {
    ensurePluralRulesLocaleData("ru");
    ensurePluralRulesLocaleData("pl");
    // TypeScript's lib does not list trailingZeroDisplay for PluralRules yet.
    type Options = Intl.PluralRulesOptions & { trailingZeroDisplay?: "auto" | "stripIfInteger" };
    const cases: ReadonlyArray<readonly [string, Options?]> = [
      ["en"],
      ["en", { type: "ordinal" }],
      // English "1.0" is `other`; the count 1 alone would say `one`.
      ["en", { minimumFractionDigits: 1 }],
      // Same resolved options as above, but 1 strips to "1" and is `one`.
      ["en", { minimumFractionDigits: 1, trailingZeroDisplay: "stripIfInteger" }],
      ["ru"],
      ["pl"],
    ];
    for (const [locale, options] of cases) {
      const rule = new Intl.PluralRules(locale, options);
      const expected = new native.PluralRules(locale, options);
      for (const n of [0, 1, 2, 3, 5, 11, 21, 22, 100, 101, 1.5, -1, Number.NaN]) {
        // Twice, so the second answer comes from the cache.
        expect(rule.select(n)).toBe(expected.select(n));
        expect(rule.select(n)).toBe(expected.select(n));
      }
    }
  });

  it("follows a device time zone change", () => {
    const date = new Date(Date.UTC(2026, 0, 31, 12));
    process.env.TZ = "UTC";
    const utc = date.toLocaleTimeString("en-US");
    process.env.TZ = "Asia/Kolkata";
    expect(date.toLocaleTimeString("en-US")).not.toBe(utc);
    expect(date.toLocaleTimeString("en-US")).toBe(native.toLocaleTimeString.call(date, "en-US"));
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
