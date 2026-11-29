import { assert, describe, it } from "@effect/vitest";

import {
  applyStringReplacements,
  replaceInJsonValue,
  shouldSyncFile,
} from "./sync-mncode-brand.ts";

describe("sync-mncode-brand", () => {
  it("replaces T3 Code and Electron diagnostics copy while leaving unrelated text intact", () => {
    const sample = 'const a = msg("T3 Code will restart"); const b = msg("Electron main");';
    assert.strictEqual(
      applyStringReplacements(sample, [
        ["T3 Code", "mncode"],
        ['msg("Electron main")', 'msg("mncode desktop main")'],
      ]),
      'const a = msg("mncode will restart"); const b = msg("mncode desktop main");',
    );
  });

  it("recursively replaces nested gt-i18n JSON structures", () => {
    const nested = {
      d: { c: ["Open T3 Code on ", { i: 1, t: "var" }] },
    };
    assert.deepStrictEqual(replaceInJsonValue(nested, [["T3 Code", "mncode"]]), {
      d: { c: ["Open mncode on ", { i: 1, t: "var" }] },
    });
  });

  it("skips tests, translations, and legacy DesktopUserData/DesktopCliShim paths", () => {
    assert.isFalse(shouldSyncFile("apps/desktop/src/app/DesktopUserData.ts"));
    assert.isFalse(shouldSyncFile("apps/desktop/src/app/DesktopCliShim.ts"));
    assert.isFalse(shouldSyncFile("apps/web/src/components/ChatView.test.tsx"));
    assert.isFalse(shouldSyncFile("apps/web/src/i18n/translations/pt-BR.json"));
    assert.isTrue(shouldSyncFile("apps/web/src/components/ChatView.tsx"));
  });
});
