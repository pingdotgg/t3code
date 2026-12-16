import { describe, expect, it } from "vite-plus/test";

import {
  classifyConflicts,
  newFailures,
  overlap,
  parseFailures,
  parseMergeTreePaths,
  parseUpstreamLog,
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

describe("parseFailures", () => {
  it("lists failed tests and unloadable suites by repo-relative file", () => {
    const report = JSON.stringify({
      testResults: [
        {
          name: "C:\\repo\\apps\\desktop\\a.test.ts",
          status: "failed",
          assertionResults: [
            { fullName: "suite ok", status: "passed" },
            { fullName: "suite bad", status: "failed" },
          ],
        },
        { name: "C:\\repo\\b.test.ts", status: "failed", assertionResults: [] },
      ],
    });
    expect([...parseFailures(report, "C:\\repo")]).toEqual([
      "apps/desktop/a.test.ts::suite bad",
      "b.test.ts::<suite>",
    ]);
  });
});

describe("newFailures", () => {
  it("keeps only failures that were not failing before", () => {
    expect(newFailures(new Set(["a", "b"]), new Set(["b", "c"]))).toEqual(["c"]);
  });
});

describe("overlap", () => {
  it("lists upstream commits per fork-changed file", () => {
    const log = parseUpstreamLog("aaa\tfirst\nsrc/a.ts\nsrc/b.ts\n\nbbb\tsecond\nsrc/a.ts\n");
    expect(overlap(["src/a.ts", "src/z.ts"], log)).toEqual([
      { file: "src/a.ts", commits: ["aaa first", "bbb second"] },
    ]);
  });
});
