import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({ Platform: { OS: "android" } }));

const native = {
  selectPlural: Intl.PluralRules.prototype.select,
  localeCompare: String.prototype.localeCompare,
  toLocaleString: Date.prototype.toLocaleString,
  toLocaleDateString: Date.prototype.toLocaleDateString,
  toLocaleTimeString: Date.prototype.toLocaleTimeString,
};
const timeZone = process.env.TZ;

describe("Intl polyfill caches", () => {
  beforeAll(async () => {
    await import("./intl-polyfills");
  });
  afterAll(() => {
    Intl.PluralRules.prototype.select = native.selectPlural;
    String.prototype.localeCompare = native.localeCompare;
    Date.prototype.toLocaleString = native.toLocaleString;
    Date.prototype.toLocaleDateString = native.toLocaleDateString;
    Date.prototype.toLocaleTimeString = native.toLocaleTimeString;
    if (timeZone === undefined) delete process.env.TZ;
    else process.env.TZ = timeZone;
  });

  it("selects the plural category each set of options gives", () => {
    const rules = [
      new Intl.PluralRules("en"),
      new Intl.PluralRules("en", { type: "ordinal" }),
      // English "1.0" is `other`; the count 1 alone would say `one`.
      new Intl.PluralRules("en", { minimumFractionDigits: 1 }),
      new Intl.PluralRules("ru"),
      new Intl.PluralRules("pl"),
    ];
    for (const rule of rules) {
      for (const n of [0, 1, 2, 3, 5, 11, 21, 22, 100, 101, 1.5, -1, Number.NaN]) {
        // Twice, so the second answer comes from the cache.
        expect(rule.select(n)).toBe(native.selectPlural.call(rule, n));
        expect(rule.select(n)).toBe(native.selectPlural.call(rule, n));
      }
    }
  });

  it("keeps different Intl.Locale objects apart", () => {
    const date = new Date(Date.UTC(2026, 0, 31, 12));
    const options = { month: "long", timeZone: "UTC" } as const;
    expect(date.toLocaleDateString(new Intl.Locale("en-US"), options)).toBe("January");
    expect(date.toLocaleDateString(new Intl.Locale("de-DE"), options)).toBe("Januar");
  });

  it("reads inherited options", () => {
    const date = new Date(Date.UTC(2026, 0, 31, 9));
    const options = Object.create({ hour: "2-digit", timeZone: "UTC" });
    expect(date.toLocaleString("en-US", options)).toBe("09 AM");
  });

  it("follows a device time zone change", () => {
    const date = new Date(Date.UTC(2026, 0, 31, 12));
    process.env.TZ = "UTC";
    const utc = date.toLocaleTimeString("en-US");
    process.env.TZ = "Asia/Kolkata";
    expect(date.toLocaleTimeString("en-US")).not.toBe(utc);
    expect(date.toLocaleTimeString("en-US")).toBe(native.toLocaleTimeString.call(date, "en-US"));
  });
});
