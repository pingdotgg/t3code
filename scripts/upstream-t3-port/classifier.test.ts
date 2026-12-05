import { assert, describe, it } from "vite-plus/test";

import { classifyCommit, classifyPaths, formatPortReportMarkdown } from "./classifier.ts";

describe("upstream-t3-port classifier", () => {
  it("classifies supported provider-only changes as low risk with port-pr recommendation", () => {
    const result = classifyPaths([
      "apps/server/src/provider/Drivers/claudeDriver.ts",
      "packages/provider-core/src/server/managedProvider.ts",
      "packages/provider-acp/src/server/AcpSessionRuntime.ts",
    ]);
    assert.equal(result.risk, "low");
    assert.equal(result.recommendedAction, "port-pr");
    assert.equal(result.touchesProvider, true);
  });

  it("skips unsupported upstream provider packages including permission tests", () => {
    const result = classifyPaths([
      "packages/provider-opencode/src/server/adapter.ts",
      "packages/provider-opencode/src/server/OpenCodeRuntime.permissions.test.ts",
      "packages/provider-pi/src/server/PiRuntime.ts",
    ]);
    assert.equal(result.risk, "skip");
    assert.equal(result.recommendedAction, "skip");
    assert.equal(result.touchesProvider, false);
    assert.include(result.matchedRules, "skip:unsupported-provider");
  });

  it("flags unknown upstream provider packages for review instead of silently skipping", () => {
    const result = classifyPaths(["packages/provider-claude/src/server/ClaudeRuntime.ts"]);
    assert.equal(result.risk, "medium");
    assert.equal(result.recommendedAction, "review-pr");
    assert.equal(result.touchesProvider, true);
    assert.include(result.matchedRules, "medium-risk:unknown-provider-package");
  });

  it("promotes generated protocol schema bumps to medium risk review-pr", () => {
    const result = classifyPaths([
      "apps/server/src/provider/acp/AntigravityProtocol.ts",
      "packages/effect-acp/src/_generated/schema-v1.gen.ts",
      "packages/effect-acp/scripts/generate.ts",
    ]);
    assert.equal(result.risk, "medium");
    assert.equal(result.recommendedAction, "review-pr");
    assert.equal(result.touchesProvider, true);
    assert.include(result.matchedRules, "medium-risk:generated-protocol-schema");
  });

  it("surfaces orchestration-v2 provider adapter fixes as high risk review-pr", () => {
    const result = classifyPaths([
      "apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts",
      "apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts",
    ]);
    assert.equal(result.risk, "high");
    assert.equal(result.recommendedAction, "review-pr");
    assert.equal(result.touchesProvider, true);
    assert.include(result.matchedRules, "high-risk:orchestration");
  });

  it("always classifies auth, permissions, orchestration, contracts, and database as high risk review-pr", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["apps/server/src/auth/session.ts", "high-risk:auth"],
      ["packages/provider-acp-registry/src/server/auth.ts", "high-risk:auth"],
      ["apps/server/src/policy/managedProviders.ts", "high-risk:permissions"],
      ["packages/provider-core/src/server/permissions.ts", "high-risk:permissions"],
      ["apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts", "high-risk:orchestration"],
      ["packages/contracts/src/providerRuntime.ts", "high-risk:contracts"],
      ["apps/server/src/persistence/Migrations/020_example.ts", "high-risk:database"],
    ];

    for (const [filePath, expectedRule] of cases) {
      const result = classifyPaths([filePath]);
      assert.equal(result.risk, "high", `Expected high risk for ${filePath}`);
      assert.equal(result.recommendedAction, "review-pr", `Expected review-pr for ${filePath}`);
      assert.include(result.matchedRules, expectedRule);
    }
  });

  it("flags provider + contracts changes as high risk review-pr", () => {
    const result = classifyPaths([
      "apps/server/src/provider/codexUsage.ts",
      "packages/contracts/src/usage.ts",
    ]);
    assert.equal(result.risk, "high");
    assert.equal(result.recommendedAction, "review-pr");
    assert.equal(result.touchesProvider, true);
  });

  it("skips Clerk web auth files independently under skip:ui-design-system", () => {
    for (const filePath of [
      "apps/web/src/components/auth/SignIn.tsx",
      "apps/web/src/components/clerk/ClerkProvider.tsx",
    ]) {
      const result = classifyPaths([filePath]);
      assert.equal(result.risk, "skip");
      assert.equal(result.recommendedAction, "skip");
      assert.include(result.matchedRules, "skip:ui-design-system");
    }
  });

  it("skips web UI screens, UI primitives, Clerk web auth, marketing, and mobile changes", () => {
    const result = classifyPaths([
      "apps/web/src/components/ui/dialog.tsx",
      "apps/web/src/components/auth/SignIn.tsx",
      "apps/web/src/components/clerk/ClerkProvider.tsx",
      "apps/web/src/components/ChatView.tsx",
      "apps/marketing/src/App.tsx",
      "apps/mobile-nitro/src/features/home/HomeScreen.tsx",
    ]);
    assert.equal(result.risk, "skip");
    assert.equal(result.recommendedAction, "skip");
    assert.equal(result.touchesProvider, false);
  });

  it("promotes mixed provider + skipped commits to high risk so nothing is silently skipped", () => {
    const result = classifyPaths([
      "apps/server/src/provider/claudeUsageLimits.ts",
      "apps/web/src/components/usage/UsagePage.tsx",
    ]);
    assert.equal(result.risk, "high");
    assert.equal(result.recommendedAction, "review-pr");
    assert.include(result.matchedRules, "high-risk:mixed-provider-and-skipped");
  });

  it("formats a structured markdown report with truncation and apply tags", () => {
    const report = formatPortReportMarkdown({
      upstreamRepo: "pingdotgg/t3code",
      upstreamBranch: "main",
      baseSha: "b46456401b35251c28be393915d7e0cc2072394c",
      headSha: "1234567890abcdef1234567890abcdef12345678",
      generatedAt: "2026-12-05T13:00:00.000Z",
      totalAvailable: 204,
      truncated: true,
      commits: [
        classifyCommit({
          sha: "1111111111111111111111111111111111111111",
          subject: "fix(provider): handle claude rate limit header",
          files: ["apps/server/src/provider/claudeUsageLimits.ts"],
          cleanApply: true,
        }),
        classifyCommit({
          sha: "2222222222222222222222222222222222222222",
          subject: "feat(web): restyle sidebar badge",
          files: ["apps/web/src/components/Sidebar.tsx"],
        }),
      ],
    });

    assert.include(report, "Low-risk provider port candidates (`port-pr`): **1**");
    assert.include(report, "Skipped (`skip`): **1**");
    assert.include(report, "[clean apply]");
    assert.include(report, "truncated: 204 available");
    assert.include(report, "handle claude rate limit header");
  });
});
