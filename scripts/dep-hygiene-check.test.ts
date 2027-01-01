import { assert, describe, it } from "@effect/vitest";

import {
  analyzeDepHygiene,
  collectReachableRuntimePackages,
  formatDepHygieneReport,
  parsePnpmLockfile,
} from "./dep-hygiene-check.ts";

const SAMPLE_LOCKFILE = `---
lockfileVersion: '9.0'

importers:

  .:
    packageManagerDependencies:
      pnpm:
        specifier: 12.26.0
        version: 12.26.0

---
lockfileVersion: '9.0'

importers:

  apps/web:
    dependencies:
      '@dnd-kit/core':
        specifier: ^6.3.1
        version: 6.3.1(react@19.3.0)
      '@t3tools/shared':
        specifier: workspace:*
        version: link:../../packages/shared
      date-fns:
        specifier: ^4.4.0
        version: 4.4.0

  packages/shared:
    dependencies:
      effect:
        specifier: 4.2.2
        version: 4.2.2

snapshots:

  '@dnd-kit/core@6.3.1(react@19.3.0)':
    dependencies:
      '@dnd-kit/utilities': 3.2.2(react@19.3.0)

  '@dnd-kit/utilities@3.2.2(react@19.3.0)': {}

  date-fns@4.4.0: {}

  effect@4.2.2: {}
`;

describe("dep-hygiene-check", () => {
  it("parses multi-document pnpm-lock.yaml and walks workspace links", () => {
    const parsed = parsePnpmLockfile(SAMPLE_LOCKFILE);
    const reachable = collectReachableRuntimePackages(parsed, "apps/web");

    assert.deepStrictEqual(reachable.get("@dnd-kit/core"), ["6.3.1"]);
    assert.deepStrictEqual(reachable.get("@dnd-kit/utilities"), ["3.2.2"]);
    assert.deepStrictEqual(reachable.get("effect"), ["4.2.2"]);
    assert.deepStrictEqual(reachable.get("date-fns"), ["4.4.0"]);
  });

  it("passes cleanly when graph has no duplicate capabilities or banned packages", () => {
    const parsed = parsePnpmLockfile(SAMPLE_LOCKFILE);
    const reachable = collectReachableRuntimePackages(parsed, "apps/web");
    const report = analyzeDepHygiene({
      directDependencies: ["@dnd-kit/core", "date-fns"],
      reachablePackages: reachable,
      directCapabilityAllowlist: {},
      reachableCapabilityAllowlist: {},
      multiVersionAllowlist: {},
    });

    assert.strictEqual(report.violations.length, 0);
    assert.include(formatDepHygieneReport(report), "PASS");
  });

  it("fails when a duplicate capability library is added", () => {
    const reachable = new Map<string, ReadonlyArray<string>>([
      ["@dnd-kit/core", ["6.3.1"]],
      ["react-beautiful-dnd", ["13.1.1"]],
    ]);
    const report = analyzeDepHygiene({
      directDependencies: ["@dnd-kit/core", "react-beautiful-dnd"],
      reachablePackages: reachable,
      directCapabilityAllowlist: {},
      reachableCapabilityAllowlist: {},
      multiVersionAllowlist: {},
    });

    assert.isTrue(
      report.violations.some(
        (v) => v.kind === "duplicate-direct-capability" && v.subject === "dnd",
      ),
    );
    assert.include(formatDepHygieneReport(report), "FAIL");
  });

  it("fails when a banned server-only or mobile-only package is added to apps/web", () => {
    const report = analyzeDepHygiene({
      directDependencies: ["react", "better-sqlite3", "expo-file-system"],
      reachablePackages: new Map([["react", ["19.3.0"]]]),
      directCapabilityAllowlist: {},
      reachableCapabilityAllowlist: {},
      multiVersionAllowlist: {},
    });

    assert.deepStrictEqual(
      report.violations.map((v) => [v.kind, v.subject]),
      [
        ["banned-web-dep", "better-sqlite3"],
        ["banned-web-dep", "expo-file-system"],
      ],
    );
  });

  it("fails when a new multi-version package appears or exceeds baseline cap", () => {
    const reachable = new Map<string, ReadonlyArray<string>>([
      ["zod", ["3.24.0", "4.0.0"]],
      ["diff", ["7.0.0", "8.0.3", "9.0.0"]],
    ]);
    const report = analyzeDepHygiene({
      directDependencies: ["zod"],
      reachablePackages: reachable,
      directCapabilityAllowlist: {},
      reachableCapabilityAllowlist: {},
      multiVersionAllowlist: { diff: 2 },
    });

    assert.deepStrictEqual(
      report.violations.map((v) => [v.kind, v.subject]),
      [
        ["multi-version-package", "diff"],
        ["multi-version-package", "zod"],
      ],
    );
  });
});
