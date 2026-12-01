import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({ Platform: { OS: "android" } }));

const native = {
  localeCompare: String.prototype.localeCompare,
  toLocaleString: Date.prototype.toLocaleString,
  toLocaleDateString: Date.prototype.toLocaleDateString,
  toLocaleTimeString: Date.prototype.toLocaleTimeString,
  selectPlural: Intl.PluralRules.prototype.select,
};
const timeZone = process.env.TZ;

describe("Android Date locale formatter cache", () => {
  beforeAll(async () => {
    await import("./intl-polyfills");
  });
  afterAll(() => {
    String.prototype.localeCompare = native.localeCompare;
    Date.prototype.toLocaleString = native.toLocaleString;
    Date.prototype.toLocaleDateString = native.toLocaleDateString;
    Date.prototype.toLocaleTimeString = native.toLocaleTimeString;
    Intl.PluralRules.prototype.select = native.selectPlural;
    process.env.TZ = timeZone;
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
