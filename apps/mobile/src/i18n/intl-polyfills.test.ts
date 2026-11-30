import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({ Platform: { OS: "android" } }));

const native = {
  pluralRules: Object.getOwnPropertyDescriptor(Intl, "PluralRules"),
  localeCompare: String.prototype.localeCompare,
  toLocaleString: Date.prototype.toLocaleString,
  toLocaleDateString: Date.prototype.toLocaleDateString,
  toLocaleTimeString: Date.prototype.toLocaleTimeString,
};
const timeZone = process.env.TZ;

beforeAll(async () => {
  Reflect.deleteProperty(Intl, "PluralRules");
  await import("./intl-polyfills");
});
afterAll(() => {
  if (native.pluralRules) Object.defineProperty(Intl, "PluralRules", native.pluralRules);
  else Reflect.deleteProperty(Intl, "PluralRules");
  String.prototype.localeCompare = native.localeCompare;
  Date.prototype.toLocaleString = native.toLocaleString;
  Date.prototype.toLocaleDateString = native.toLocaleDateString;
  Date.prototype.toLocaleTimeString = native.toLocaleTimeString;
  if (timeZone === undefined) delete process.env.TZ;
  else process.env.TZ = timeZone;
});

it("registers Turkish plural rules when Intl.PluralRules is missing", () => {
  expect(Intl.PluralRules.supportedLocalesOf(["tr"])).toEqual(["tr"]);
  const rules = new Intl.PluralRules("tr");
  expect([0, 1, 2].map((count) => rules.select(count))).toEqual(["other", "one", "other"]);
});

describe("Android Date locale formatter cache", () => {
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
