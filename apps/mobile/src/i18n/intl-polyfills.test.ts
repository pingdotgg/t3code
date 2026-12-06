import * as NodeModule from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

const platform = vi.hoisted(() => ({ OS: "android" }));
vi.mock("react-native", () => ({ Platform: platform }));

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

  it("preserves explicit collation options on Android", () => {
    expect("z".localeCompare("a")).toBe(new Intl.Collator().compare("z", "a"));
    expect("ä".localeCompare("a", "de", { sensitivity: "base" })).toBe(0);
    expect("ä".localeCompare("a", "sv", { sensitivity: "base" })).toBeGreaterThan(0);
  });

  it("preserves native date and time defaults, styles, and explicit fields", () => {
    const date = new Date(Date.UTC(2026, 0, 31, 9, 23, 17));
    const locale = "en-US";
    const options = { timeZone: "UTC" } as const;
    const dateStyle = { ...options, dateStyle: "long" } as const;
    const timeStyle = { ...options, timeStyle: "short" } as const;
    const fields = { ...options, hour: "2-digit" } as const;

    expect(date.toLocaleDateString(locale, options)).toBe(
      native.toLocaleDateString.call(date, locale, options),
    );
    expect(date.toLocaleTimeString(locale, options)).toBe(
      native.toLocaleTimeString.call(date, locale, options),
    );
    expect(date.toLocaleDateString(locale, dateStyle)).toBe(
      native.toLocaleDateString.call(date, locale, dateStyle),
    );
    expect(date.toLocaleTimeString(locale, timeStyle)).toBe(
      native.toLocaleTimeString.call(date, locale, timeStyle),
    );
    const laterDate = new Date(Date.UTC(2026, 0, 31, 10, 23, 17));
    expect(laterDate.toLocaleTimeString(locale, fields)).toBe(
      native.toLocaleTimeString.call(laterDate, locale, fields),
    );
    expect(date.toLocaleTimeString(locale, fields)).toBe(
      native.toLocaleTimeString.call(date, locale, fields),
    );

    expect(() => date.toLocaleDateString(locale, timeStyle)).toThrow(TypeError);
    expect(() => date.toLocaleTimeString(locale, dateStyle)).toThrow(TypeError);
    const invalidDate = new Date(NaN);
    expect(invalidDate.toLocaleString(locale, options)).toBe(
      native.toLocaleString.call(invalidDate, locale, options),
    );
  });

  it("follows a device time zone change", () => {
    const date = new Date(Date.UTC(2026, 0, 31, 12));
    process.env.TZ = "UTC";
    const utc = date.toLocaleTimeString("en-US");
    process.env.TZ = "Asia/Kolkata";
    expect(date.toLocaleTimeString("en-US")).not.toBe(utc);
    expect(date.toLocaleTimeString("en-US")).toBe(native.toLocaleTimeString.call(date, "en-US"));

    const options = { hour: "numeric", minute: "2-digit" } as const;
    process.env.TZ = "America/New_York";
    new Date(Date.UTC(2026, 6, 31, 12)).toLocaleTimeString([], options);
    process.env.TZ = "America/Santo_Domingo";
    expect(date.toLocaleTimeString([], options)).toBe(
      native.toLocaleTimeString.call(date, [], options),
    );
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

it("leaves native collation and date formatting methods in place on iOS", async () => {
  platform.OS = "ios";
  vi.resetModules();
  try {
    await import("./intl-polyfills");
    expect(String.prototype.localeCompare).toBe(native.localeCompare);
    expect(Date.prototype.toLocaleString).toBe(native.toLocaleString);
    expect(Date.prototype.toLocaleDateString).toBe(native.toLocaleDateString);
    expect(Date.prototype.toLocaleTimeString).toBe(native.toLocaleTimeString);
  } finally {
    platform.OS = "android";
    restoreIntlProperty("DisplayNames", native.displayNames);
    restoreIntlProperty("PluralRules", native.pluralRules);
    vi.resetModules();
  }
});
