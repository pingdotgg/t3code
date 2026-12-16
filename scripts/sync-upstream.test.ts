import { describe, expect, it } from "vite-plus/test";

import {
  classifyConflicts,
  parseMergeTreePaths,
  planTests,
  restoreTranslations,
} from "./sync-upstream.ts";

describe("classifyConflicts", () => {
  it("auto-resolves only generated catalogs", () => {
    expect(
      classifyConflicts([
        "apps/web/src/i18n/translations/de.json",
        "apps/desktop/src/i18n/translations/en.json",
        "apps/web/src/i18n/messages.ts",
        "apps/web/src/i18n/translations/nested/x.json",
      ]),
    ).toEqual({
      auto: [
        "apps/web/src/i18n/translations/de.json",
        "apps/desktop/src/i18n/translations/en.json",
      ],
      manual: ["apps/web/src/i18n/messages.ts", "apps/web/src/i18n/translations/nested/x.json"],
    });
  });
});

describe("parseMergeTreePaths", () => {
  it("reads paths between the tree id and the first blank line", () => {
    expect(parseMergeTreePaths("abc123\na.ts\nb.ts\n\nAuto-merging a.ts\n")).toEqual([
      "a.ts",
      "b.ts",
    ]);
  });
});

describe("restoreTranslations", () => {
  const headEn = { a: "A", b: "B", c: "C", d: "D" };
  it("restores fork translations that upstream lacks", () => {
    const restored = restoreTranslations({
      head: { a: "a-fork", b: "B", c: "c-fork", gone: "x" },
      upstream: { c: "c-up" },
      headEn,
      generated: { a: "A", b: "B", c: "c-up", d: "D" },
    });
    // a: fork-translated, missing upstream -> restored. b: untranslated -> kept generated.
    // c: upstream has it -> upstream wins. gone: no longer in source -> not re-added.
    expect(restored).toEqual({ a: "a-fork", b: "B", c: "c-up", d: "D" });
  });
});

describe("planTests", () => {
  it("runs each test from its package and splits browser tests", () => {
    expect(
      planTests([
        "apps/web/src/a.test.ts",
        "apps/web/src/b.browser.test.tsx",
        "scripts/release-fork.test.ts",
        "apps/web/src/readme.md",
      ]),
    ).toEqual([
      { cwd: "apps/web", args: ["test", "run", "src/a.test.ts"] },
      { cwd: "apps/web", args: ["test", "run", "--project", "browser", "src/b.browser.test.tsx"] },
      { cwd: ".", args: ["test", "run", "scripts/release-fork.test.ts"] },
    ]);
  });
});
