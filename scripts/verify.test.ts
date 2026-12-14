import { describe, expect, it } from "vite-plus/test";

import {
  CORE_TYPECHECK_PACKAGES,
  formatVerifySummary,
  resolveVerifyPackages,
  resolveVpBinary,
  selectVerifyTests,
} from "./verify.ts";

describe("selectVerifyTests", () => {
  it("includes core regressions, *.fork.test files, and sibling tests while skipping browser tests by default", () => {
    const existing = new Set([
      "packages/shared/src/preview.test.ts",
      "apps/server/src/promptSuggestions.fork.test.ts",
      "apps/web/src/components/Chat.ts",
      "apps/web/src/components/Chat.test.ts",
      "apps/web/src/components/Chat.browser.test.tsx",
    ]);

    const result = selectVerifyTests({
      changedCodeFiles: ["apps/web/src/components/Chat.ts"],
      allTrackedAndUntrackedFiles: [
        "apps/server/src/promptSuggestions.fork.test.ts",
        ".repos/ignored/foo.fork.test.ts",
      ],
      coreRegressionTests: ["packages/shared/src/preview.test.ts", "missing.test.ts"],
      existsSync: (file) => existing.has(file),
      readdirSync: (dir) =>
        dir === "apps/web/src/components"
          ? ["Chat.ts", "Chat.test.ts", "Chat.browser.test.tsx"]
          : [],
    });

    expect(result.tests).toEqual([
      "apps/server/src/promptSuggestions.fork.test.ts",
      "apps/web/src/components/Chat.test.ts",
      "packages/shared/src/preview.test.ts",
    ]);
    expect(result.skippedBrowserTests).toEqual(["apps/web/src/components/Chat.browser.test.tsx"]);
  });

  it("includes browser tests when includeBrowserTests is enabled", () => {
    const result = selectVerifyTests({
      changedCodeFiles: ["apps/web/src/components/Chat.browser.test.tsx"],
      allTrackedAndUntrackedFiles: [],
      coreRegressionTests: [],
      includeBrowserTests: true,
      existsSync: () => true,
      readdirSync: () => [],
    });

    expect(result.tests).toEqual(["apps/web/src/components/Chat.browser.test.tsx"]);
    expect(result.skippedBrowserTests).toEqual([]);
  });
});

describe("resolveVerifyPackages", () => {
  const workspace = [
    "@t3tools/contracts",
    "@t3tools/shared",
    "@t3tools/scripts",
    "@t3tools/web",
    "t3",
  ];

  it("keeps typecheck focused on core packages when only root package.json and scripts changed", () => {
    expect(
      resolveVerifyPackages({
        changedFiles: ["package.json", "scripts/verify.ts", "AGENTS.md"],
        affectedPackages: workspace,
        workspacePackageNames: workspace,
      }),
    ).toEqual([...CORE_TYPECHECK_PACKAGES].toSorted());
  });

  it("uses affected packages for normal source changes", () => {
    expect(
      resolveVerifyPackages({
        changedFiles: ["apps/web/src/App.tsx"],
        affectedPackages: ["@t3tools/web", "t3"],
        workspacePackageNames: workspace,
      }),
    ).toEqual(["@t3tools/web", "t3"]);
  });

  it("falls back to core packages when nothing is affected", () => {
    expect(
      resolveVerifyPackages({
        changedFiles: [],
        affectedPackages: [],
        workspacePackageNames: workspace,
      }),
    ).toEqual([...CORE_TYPECHECK_PACKAGES].toSorted());
  });
});

describe("formatVerifySummary", () => {
  it("formats step statuses, timings, notes, and total time", () => {
    const summary = formatVerifySummary(
      [
        { name: "lint (2 files)", ok: true, durationMs: 420 },
        { name: "bench (speed smoke)", ok: false, durationMs: 1_250 },
      ],
      1_670,
      ["1 browser test skipped"],
    );

    expect(summary).toContain("pass  lint (2 files)");
    expect(summary).toContain("0.42s");
    expect(summary).toContain("FAIL  bench (speed smoke)");
    expect(summary).toContain("note  1 browser test skipped");
    expect(summary).toContain("total 1.67s");
  });
});

describe("resolveVpBinary", () => {
  it("falls back to vp when no local binary exists", () => {
    expect(resolveVpBinary("/nonexistent-t3-repo-path")).toBe("vp");
  });
});
