// @effect-diagnostics nodeBuiltinImport:off
import * as assert from "node:assert/strict";

import { isMissingPath, overlayCatalog } from "./i18n-derive.ts";

// Runs under `node --test` without installed dependencies, and under the repo's vitest run.
const { describe, it } = process.env.VITEST
  ? await import("vite-plus/test")
  : await import("node:test");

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
    assert.deepEqual(result.locale, {
      kept: "Einstellungen",
      seeded: "L3 Code öffnen",
      missing: ["Hallo ", ["name"]],
      untranslated: "Close",
    });
    assert.equal(result.overlaid, 2);
    assert.equal(result.seeded, 1);
    assert.deepEqual(result.conflicts, []);
  });

  it("leaves a key seeded when main lacks it or only has the seed", () => {
    const result = overlayCatalog({
      english,
      locale: { kept: "Einstellungen", seeded: "Open L3 Code" },
      overlay: { missing: ["Hello ", ["name"]] },
      previous: {},
    });
    assert.equal(Object.hasOwn(result.locale, "missing"), false);
    assert.equal(result.locale.seeded, "Open L3 Code");
    assert.equal(result.locale.kept, "Einstellungen");
    assert.equal(result.overlaid, 0);
    assert.equal(result.seeded, 3);
  });

  it("keeps a fork-only correction when upstream left the translation unchanged", () => {
    const result = overlayCatalog({
      english,
      locale: { kept: "Einstelungen" },
      overlay: { kept: "Einstellungen" },
      previous: { kept: "Einstelungen" },
    });
    assert.equal(result.locale.kept, "Einstellungen");
    assert.equal(result.overlaid, 1);
    assert.deepEqual(result.conflicts, []);
  });

  it("takes upstream's change when main still holds the previous translation", () => {
    const result = overlayCatalog({
      english,
      locale: { kept: "Einstellungen" },
      overlay: { kept: "Optionen" },
      previous: { kept: "Optionen" },
    });
    assert.equal(result.locale.kept, "Einstellungen");
    assert.equal(result.overlaid, 0);
    assert.deepEqual(result.conflicts, []);
  });

  it("keeps main and reports a conflict when both sides changed differently", () => {
    const result = overlayCatalog({
      english,
      locale: { kept: "Einstellungen", untranslated: "Schließen" },
      overlay: { kept: "Optionen", untranslated: "Schließen" },
      previous: { kept: "Konfiguration", untranslated: "Zu" },
    });
    assert.equal(result.locale.kept, "Optionen");
    assert.equal(result.locale.untranslated, "Schließen");
    assert.deepEqual(result.conflicts, ["kept"]);
  });

  it("reports a conflict when the key is new on both sides with different translations", () => {
    const result = overlayCatalog({
      english,
      locale: { kept: "Einstellungen" },
      overlay: { kept: "Optionen" },
      previous: {},
    });
    assert.equal(result.locale.kept, "Optionen");
    assert.deepEqual(result.conflicts, ["kept"]);
  });
});

describe("isMissingPath", () => {
  it("treats only an absent path as missing", () => {
    assert.equal(isMissingPath("fatal: path 'a/de.json' does not exist in 'abc123'"), true);
    assert.equal(
      isMissingPath("fatal: path 'a/de.json' exists on disk, but not in 'abc123'"),
      true,
    );
    assert.equal(isMissingPath("fatal: invalid object name 'abc123'."), false);
    assert.equal(isMissingPath(""), false);
  });
});
