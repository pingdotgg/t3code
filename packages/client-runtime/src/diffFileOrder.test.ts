import { describe, expect, it } from "vite-plus/test";

import { orderDiffFilesForReview } from "./diffFileOrder.ts";

const order = (paths: ReadonlyArray<string>) => orderDiffFilesForReview(paths, (path) => path);

describe("orderDiffFilesForReview", () => {
  it("places source before tests and generated files across path conventions", () => {
    const source = ["src/app.ts", "src/dist.ts", "src/testing.ts"];
    const tests = [
      "src/__tests__/app.ts",
      "src/app_test.go",
      "src/app.spec.tsx",
      "src/app.test.ts",
      "src/test_app.py",
      "test/app.ts",
      "tests/helpers/app.ts",
    ];
    const generated = [
      "apps/web/package-lock.json",
      "dist/app.js",
      "packages/core/vendor/lib.js",
      "pnpm-lock.yaml",
      "public/app.min.js",
      "src/__snapshots__/app.ts",
      "src/api.generated.ts",
      "src/app.test.ts.snap",
    ];
    expect(order([...generated, ...tests, ...source].toReversed())).toEqual([
      ...source,
      ...tests.slice(0, 5),
      // Generated files under src/ stay in src/ so the list matches the tree.
      "src/__snapshots__/app.ts",
      "src/api.generated.ts",
      "src/app.test.ts.snap",
      ...tests.slice(5),
      ...generated.slice(0, 5),
    ]);
  });

  it("pulls a test listed last into its directory", () => {
    expect(
      order([
        "server/device/Host.ts",
        "web/settings.ts",
        "server/ws.ts",
        "server/device/Host.test.ts",
        "web/settings.test.ts",
      ]),
    ).toEqual([
      "server/device/Host.ts",
      "server/device/Host.test.ts",
      "server/ws.ts",
      "web/settings.ts",
      "web/settings.test.ts",
    ]);
  });

  it("places Flutter's app_localizations.dart after source only beside a changed language file", () => {
    expect(
      order([
        "lib/i18n/app_localizations.dart",
        "lib/i18n/z.dart",
        "lib/l10n/app_localizations.dart",
        "lib/l10n/app_localizations_en.dart",
        "lib/l10n/z.dart",
      ]),
    ).toEqual([
      "lib/i18n/app_localizations.dart",
      "lib/i18n/z.dart",
      "lib/l10n/z.dart",
      "lib/l10n/app_localizations_en.dart",
      "lib/l10n/app_localizations.dart",
    ]);
  });
});
