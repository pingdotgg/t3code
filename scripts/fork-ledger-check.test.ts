import { describe, expect, it } from "vite-plus/test";

import { parseLedger, uncovered } from "./fork-ledger-check.ts";

describe("parseLedger", () => {
  it("reads one entry per area with the globs of its fenced list", () => {
    const md = [
      "# Fork ledger",
      "Intro text.",
      "",
      "## Split view",
      "",
      "Why: panes side by side.",
      "",
      "```",
      "apps/web/src/splitView/**",
      "",
      "packages/shared/src/keybindings.ts",
      "```",
      "",
      "## Telemetry off",
      "Why: unofficial fork.",
      "```text",
      "apps/server/src/telemetry/AnalyticsService.ts",
      "```",
    ].join("\n");
    expect(parseLedger(md)).toEqual([
      {
        area: "Split view",
        globs: ["apps/web/src/splitView/**", "packages/shared/src/keybindings.ts"],
      },
      { area: "Telemetry off", globs: ["apps/server/src/telemetry/AnalyticsService.ts"] },
    ]);
  });
});

describe("uncovered", () => {
  it("accepts files that match a glob", () => {
    expect(
      uncovered(["apps/web/src/splitView/x.ts"], [{ globs: ["apps/web/src/splitView/**"] }]),
    ).toEqual([]);
  });

  it("reports files that match no glob in any area", () => {
    expect(
      uncovered(
        ["apps/web/src/splitView/x.ts", "apps/web/src/other.ts", "scripts/new.ts"],
        [{ globs: ["apps/web/src/splitView/**"] }, { globs: ["scripts/*.ts"] }],
      ),
    ).toEqual(["apps/web/src/other.ts"]);
  });
});
