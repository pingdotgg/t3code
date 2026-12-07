import { describe, expect, it } from "vite-plus/test";

import { deriveLocale, overlayCatalog } from "./i18n-derive.ts";

describe("overlayCatalog", () => {
  const english = {
    kept: "Settings",
    seeded: "Open L3 Code",
    missing: ["Hello ", ["name"]],
    untranslated: "Close",
  };

  it("fills seeded and missing keys from main and keeps upstream's unchanged-on-main translations", () => {
    const result = overlayCatalog({
      english,
      locale: { kept: "Einstellungen", seeded: "Open L3 Code", untranslated: "Close" },
      overlay: {
        kept: "Optionen",
        seeded: "L3 Code öffnen",
        missing: ["Hallo ", ["name"]],
        untranslated: "Close",
        stale: "Alt",
      },
      previous: { kept: "Optionen" },
    });
    expect(result.locale).toEqual({
      kept: "Einstellungen",
      seeded: "L3 Code öffnen",
      missing: ["Hallo ", ["name"]],
      untranslated: "Close",
    });
    expect(result.overlaid).toBe(2);
    expect(result.seeded).toBe(1);
    expect(result.conflicts).toEqual([]);
  });

  it("leaves a key seeded when main lacks it or only has the seed", () => {
    const result = overlayCatalog({
      english,
      locale: { kept: "Einstellungen", seeded: "Open L3 Code" },
      overlay: { missing: ["Hello ", ["name"]] },
      previous: {},
    });
    expect(Object.hasOwn(result.locale, "missing")).toBe(false);
    expect(result.locale.seeded).toBe("Open L3 Code");
    expect(result.locale.kept).toBe("Einstellungen");
    expect(result.overlaid).toBe(0);
    expect(result.seeded).toBe(3);
  });

  it("keeps a fork-only correction when upstream left the translation unchanged", () => {
    const result = overlayCatalog({
      english,
      locale: { kept: "Einstelungen" },
      overlay: { kept: "Einstellungen" },
      previous: { kept: "Einstelungen" },
    });
    expect(result.locale.kept).toBe("Einstellungen");
    expect(result.overlaid).toBe(1);
    expect(result.conflicts).toEqual([]);
  });

  it("keeps a deliberate fork edit back to the English seed", () => {
    const result = overlayCatalog({
      english: { terminal: "Terminal" },
      locale: { terminal: "Konsole" },
      overlay: { terminal: "Terminal" },
      previous: { terminal: "Konsole" },
    });
    expect(result.locale.terminal).toBe("Terminal");
    expect(result.overlaid).toBe(1);
    expect(result.conflicts).toEqual([]);
  });

  it("takes upstream's change when main still holds the previous translation", () => {
    const result = overlayCatalog({
      english,
      locale: { kept: "Einstellungen" },
      overlay: { kept: "Optionen" },
      previous: { kept: "Optionen" },
    });
    expect(result.locale.kept).toBe("Einstellungen");
    expect(result.overlaid).toBe(0);
    expect(result.conflicts).toEqual([]);
  });

  it("keeps main and reports a conflict when both sides changed differently", () => {
    const result = overlayCatalog({
      english,
      locale: { kept: "Einstellungen", untranslated: "Schließen" },
      overlay: { kept: "Optionen", untranslated: "Schließen" },
      previous: { kept: "Konfiguration", untranslated: "Zu" },
    });
    expect(result.locale.kept).toBe("Optionen");
    expect(result.locale.untranslated).toBe("Schließen");
    expect(result.conflicts).toEqual(["kept"]);
  });

  it("reports a conflict when the key is new on both sides with different translations", () => {
    const result = overlayCatalog({
      english,
      locale: { kept: "Einstellungen" },
      overlay: { kept: "Optionen" },
      previous: {},
    });
    expect(result.locale.kept).toBe("Optionen");
    expect(result.conflicts).toEqual(["kept"]);
  });
});

describe("deriveLocale", () => {
  it("moves main's correction under an old hash to the new key", () => {
    const old = { english: { h1: "Settings" }, locale: { h1: "Einstelungen" } };
    const result = deriveLocale({
      english: { h2: "Settings" },
      generated: { h2: "Settings" },
      base: old,
      previous: old,
      main: { english: { h1: "Settings" }, locale: { h1: "Einstellungen" } },
      rename: (text) => text,
    });
    expect(result.locale).toEqual({ h2: "Einstellungen" });
    expect(result.carried).toBe(1);
    expect(result.conflicts).toEqual([]);
  });
});
