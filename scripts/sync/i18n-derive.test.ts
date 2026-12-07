// @effect-diagnostics nodeBuiltinImport:off
import * as assert from "node:assert/strict";

import { overlayCatalog } from "./i18n-derive.ts";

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

  it("fills seeded and missing keys from the overlay and keeps real translations", () => {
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
    });
    assert.deepEqual(result.locale, {
      kept: "Einstellungen",
      seeded: "L3 Code öffnen",
      missing: ["Hallo ", ["name"]],
      untranslated: "Close",
    });
    assert.equal(result.overlaid, 2);
    assert.equal(result.seeded, 1);
  });

  it("leaves a key seeded when the overlay lacks it or only has the seed", () => {
    const result = overlayCatalog({
      english,
      locale: { kept: "Einstellungen", seeded: "Open L3 Code" },
      overlay: { missing: ["Hello ", ["name"]] },
    });
    assert.equal(Object.hasOwn(result.locale, "missing"), false);
    assert.equal(result.locale.seeded, "Open L3 Code");
    assert.equal(result.overlaid, 0);
    assert.equal(result.seeded, 3);
  });
});
