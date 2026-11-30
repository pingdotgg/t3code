import * as NodeModule from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({ Platform: { OS: "android" } }));

const native = {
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

describe("intl-polyfills", () => {
  beforeAll(async () => {
    Reflect.deleteProperty(Intl, "PluralRules");
    await import("./intl-polyfills");
  });
  afterAll(() => {
    String.prototype.localeCompare = native.localeCompare;
    Date.prototype.toLocaleString = native.toLocaleString;
    Date.prototype.toLocaleDateString = native.toLocaleDateString;
    Date.prototype.toLocaleTimeString = native.toLocaleTimeString;
    restoreIntlProperty("DisplayNames", native.displayNames);
    restoreIntlProperty("PluralRules", native.pluralRules);
    if (timeZone === undefined) delete process.env.TZ;
    else process.env.TZ = timeZone;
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
    expect(new Intl.PluralRules("pl").select(2)).toBe("few");
  });

  it("registers Turkish plural rules when Intl.PluralRules is missing", () => {
    expect(Intl.PluralRules.supportedLocalesOf(["tr"])).toEqual(["tr"]);
    const rules = new Intl.PluralRules("tr");
    expect([0, 1, 2].map((count) => rules.select(count))).toEqual(["other", "one", "other"]);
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
