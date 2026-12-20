import { describe, expect, it } from "@effect/vitest";

import {
  classifyCommit,
  isTrackedProviderPath,
  parseGitLog,
  type UpstreamProviderSyncRules,
} from "./upstream-sync.ts";

const rules: UpstreamProviderSyncRules = {
  upstreamRemote: "upstream",
  upstreamBranch: "main",
  localBase: "main",
  providerPaths: [
    "packages/provider-core/",
    "packages/provider-cursor/",
    "packages/provider-opencode/",
    "packages/provider-pi/",
    "apps/server/src/provider/",
    "apps/server/src/orchestration-v2/Adapters/",
    "packages/contracts/src/model.ts",
  ],
  ignoredPaths: [
    "packages/provider-kiro/",
    "packages/provider-fx/",
    "packages/provider-muse/",
    "apps/server/src/orchestration-v2/Adapters/KiroAdapter",
    "apps/server/src/provider/KiroProvider",
  ],
  skipCommits: {
    deadbeef00: "已人工评估无需移植",
  },
};

describe("upstream provider-only sync classification", () => {
  it("matches tracked provider paths and excludes retired providers", () => {
    expect(isTrackedProviderPath("packages/provider-cursor/src/server/driver.ts", rules)).toBe(
      true,
    );
    expect(
      isTrackedProviderPath("apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts", rules),
    ).toBe(true);
    expect(isTrackedProviderPath("packages/contracts/src/model.ts", rules)).toBe(true);
    expect(isTrackedProviderPath("packages/provider-kiro/src/server/driver.ts", rules)).toBe(false);
    expect(
      isTrackedProviderPath("apps/server/src/orchestration-v2/Adapters/KiroAdapter.test.ts", rules),
    ).toBe(false);
    expect(
      isTrackedProviderPath(
        "apps/server/src/orchestration-v2/Adapters/KiroAdapterSupport.ts",
        rules,
      ),
    ).toBe(false);
    expect(isTrackedProviderPath("apps/web/src/components/ChatView.tsx", rules)).toBe(false);
  });

  it("parses batched git log output into commits with file lists", () => {
    const raw = [
      "\u001eaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\u0000fix(provider): handle timeout",
      "",
      "packages/provider-pi/src/server/driver.ts",
      "packages/provider-pi/src/server/driver.test.ts",
      "\u001ebbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\u0000chore: empty commit",
      "",
      "\u001ecccccccccccccccccccccccccccccccccccccccc\u0000feat(codex): add option",
      "apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts",
    ].join("\n");

    expect(parseGitLog(raw)).toEqual([
      {
        hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        subject: "fix(provider): handle timeout",
        files: [
          "packages/provider-pi/src/server/driver.ts",
          "packages/provider-pi/src/server/driver.test.ts",
        ],
      },
      {
        hash: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        subject: "chore: empty commit",
        files: [],
      },
      {
        hash: "cccccccccccccccccccccccccccccccccccccccc",
        subject: "feat(codex): add option",
        files: ["apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts"],
      },
    ]);
  });

  it("classifies pure provider commits as provider", () => {
    const result = classifyCommit(
      "11111111",
      [
        "packages/provider-opencode/src/server/driver.ts",
        "apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts",
      ],
      rules,
    );
    expect(result.kind).toBe("provider");
    expect(result.providerFiles).toHaveLength(2);
    expect(result.otherFiles).toEqual([]);
  });

  it("classifies mixed commits and isolates providerFiles", () => {
    const result = classifyCommit(
      "22222222",
      [
        "apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts",
        "apps/web/src/components/ChatView.tsx",
        "packages/provider-muse/src/server/driver.ts",
      ],
      rules,
    );
    expect(result.kind).toBe("mixed");
    expect(result.providerFiles).toEqual([
      "apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts",
    ]);
    expect(result.otherFiles).toEqual([
      "apps/web/src/components/ChatView.tsx",
      "packages/provider-muse/src/server/driver.ts",
    ]);
  });

  it("ignores non-provider commits and retired-provider commits", () => {
    expect(classifyCommit("33333333", ["apps/web/src/App.tsx"], rules).kind).toBe("ignore");
    expect(
      classifyCommit(
        "44444444",
        [
          "packages/provider-kiro/src/server/driver.ts",
          "apps/server/src/provider/KiroProvider.test.ts",
        ],
        rules,
      ).kind,
    ).toBe("ignore");
  });

  it("honors explicit skipCommits overrides", () => {
    const result = classifyCommit(
      "deadbeef001234",
      ["packages/provider-pi/src/server/driver.ts"],
      rules,
    );
    expect(result.kind).toBe("ignore");
    expect(result.reason).toBe("已人工评估无需移植");
  });
});
