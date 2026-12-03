import {
  USAGE_CONTRACT_VERSION,
  USAGE_MERGE_COMPATIBLE_SINCE,
  type EnvironmentId,
  type ProjectId,
  type UsageBucket,
  type UsageDay,
  type UsageProviderKind,
  UsageSummary,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { isModelCostUnknown, mergeUsage, type EnvironmentUsage } from "./usageMerge.ts";

const decodeSummary = Schema.decodeUnknownSync(UsageSummary);

function bucket(overrides: Partial<UsageBucket> = {}): UsageBucket {
  return {
    day: "2026-08-07" as UsageDay,
    provider: "claude",
    model: "claude-fable-5",
    totals: {
      uncachedInputTokens: 100,
      cachedInputTokens: 1000,
      cacheCreationTokens: 10,
      outputTokens: 50,
      reasoningTokens: 0,
    },
    costUsd: 10,
    cacheSavingsUsd: 2,
    costSource: "modelPriced",
    records: 5,
    unpricedRecords: 0,
    sessions: 1,
    ...overrides,
  };
}

function summary(
  buckets: readonly UsageBucket[],
  sources: readonly {
    provider: UsageProviderKind;
    hostId: string;
    homePath: string;
    volumeId?: string;
    physicalSourceId?: string;
    distinctSessions?: number;
  }[],
  contractVersion: number = USAGE_CONTRACT_VERSION,
): UsageSummary {
  return {
    contractVersion,
    readAt: "2026-08-07T00:00:00.000Z",
    timeZone: "UTC",
    sinceDay: "2026-08-01" as UsageDay,
    untilDay: "2026-08-31" as UsageDay,
    buckets,
    sources: sources.map((source) => ({
      fingerprint: {
        hostId: source.hostId,
        provider: source.provider,
        resolvedHomePath: source.homePath,
        volumeId: source.volumeId ?? `vol-${source.hostId}`,
        ...(source.physicalSourceId === undefined
          ? {}
          : { physicalSourceId: source.physicalSourceId }),
      },
      status: "ok" as const,
      scannedFiles: 1,
      skippedFiles: 0,
      malformedRecords: 0,
      distinctSessions: source.distinctSessions ?? 1,
      message: null,
    })),
    pricing: { status: "fresh", source: "litellm", fetchedAt: null, knownModels: 10 },
    scanDurationMs: 1,
  };
}

function environment(id: string, usageSummary: UsageSummary, label = id): EnvironmentUsage {
  return { environmentId: id as EnvironmentId, label, summary: usageSummary };
}

describe("mergeUsage", () => {
  it("counts a Cursor account once across servers while retaining each server's other providers", () => {
    const account = {
      provider: "cursor" as const,
      hostId: "cursor.com",
      homePath: "cursor-account:account-hash",
      volumeId: "account-hash",
    };
    const merged = mergeUsage(
      [
        environment(
          "mac",
          summary([bucket({ provider: "cursor", sourcePath: account.homePath })], [account]),
        ),
        environment(
          "linux",
          summary(
            [
              bucket({ provider: "cursor", sourcePath: account.homePath }),
              bucket({ provider: "opencode", sourcePath: "/opencode" }),
            ],
            [account, { provider: "opencode", hostId: "linux", homePath: "/opencode" }],
          ),
        ),
      ],
      USAGE_CONTRACT_VERSION,
    );
    expect(
      merged.providers.map((provider) => [provider.provider, provider.costUsd]).sort(),
    ).toEqual([
      ["cursor", 10],
      ["opencode", 10],
    ]);
    expect(merged.duplicateSources).toHaveLength(1);
  });

  it("counts a shared transcript directory once", () => {
    const shared = { provider: "claude" as const, hostId: "mac", homePath: "/home/theo/.claude" };
    const merged = mergeUsage(
      [
        environment("env-a", summary([bucket()], [shared])),
        environment("env-b", summary([bucket()], [shared])),
      ],
      USAGE_CONTRACT_VERSION,
    );

    expect(merged.costUsd).toBe(10);
    expect(merged.records).toBe(5);
    expect(merged.sessions).toBe(1);
    expect(merged.duplicateSources).toHaveLength(1);
    expect(merged.contributingEnvironments).toEqual(["env-a"]);
  });

  it("totals projects per environment from owned sources only", () => {
    const shared = { provider: "claude" as const, hostId: "mac", homePath: "/claude" };
    const codex = { provider: "codex" as const, hostId: "mac", homePath: "/codex" };
    const halfTotals = {
      uncachedInputTokens: 50,
      cachedInputTokens: 500,
      cacheCreationTokens: 5,
      outputTokens: 25,
      reasoningTokens: 0,
    };
    const projectRow = (
      provider: UsageProviderKind,
      sourcePath: string,
      costUsd: number,
      projectId?: string,
      totals = halfTotals,
    ) => ({
      ...(projectId === undefined ? {} : { projectId: projectId as ProjectId }),
      provider,
      sourcePath,
      totals,
      costUsd,
      records: 1,
      unpricedRecords: 0,
    });
    const withProjects = (
      usageSummary: UsageSummary,
      projectTotals: UsageSummary["projectTotals"],
      projects: UsageSummary["projects"] = [{ projectId: "p1" as ProjectId, title: "App" }],
    ): UsageSummary => ({
      ...usageSummary,
      projectTotals,
      projects,
    });
    const merged = mergeUsage(
      [
        environment(
          "env-a",
          withProjects(summary([bucket({ sourcePath: "/claude", costUsd: 10 })], [shared]), [
            projectRow("claude", "/claude", 6, "p1"),
            projectRow("claude", "/claude", 4),
          ]),
          "MacBook",
        ),
        // Its shared Claude copy is env-a's; only its own Codex usage counts here.
        environment(
          "env-b",
          withProjects(
            summary(
              [
                bucket({ sourcePath: "/claude", costUsd: 10 }),
                bucket({ provider: "codex", sourcePath: "/codex", costUsd: 5 }),
              ],
              [shared, codex],
            ),
            [
              projectRow("claude", "/claude", 10, "p1", bucket().totals),
              projectRow("codex", "/codex", 3, "p1"),
              projectRow("codex", "/codex", 2, "p2"),
            ],
            [
              { projectId: "p1" as ProjectId, title: "App" },
              { projectId: "p2" as ProjectId, title: "App" },
            ],
          ),
          "MacBook",
        ),
        // Older servers without projectTotals land in No project so totals still reconcile.
        environment(
          "env-legacy",
          summary(
            [bucket({ provider: "grok", sourcePath: "/grok", costUsd: 7 })],
            [{ provider: "grok" as const, hostId: "legacy", homePath: "/grok" }],
          ),
          "Linux",
        ),
      ],
      USAGE_CONTRACT_VERSION,
    );

    expect(merged.costUsd).toBe(22);
    expect(merged.projects.reduce((sum, project) => sum + project.costUsd, 0)).toBe(merged.costUsd);
    expect(merged.projects.reduce((sum, project) => sum + project.totalTokens, 0)).toBe(
      merged.totalTokens,
    );
    expect(
      merged.projects.map((project) =>
        project.kind === "none"
          ? ["none", project.costUsd]
          : [project.environmentLabel, project.title, project.duplicateTitleId, project.costUsd],
      ),
    ).toEqual([
      ["none", 11],
      ["MacBook · env-a", "App", null, 6],
      ["MacBook · env-b", "App", "p1", 3],
      ["MacBook · env-b", "App", "p2", 2],
    ]);
  });

  it("puts supplemental buckets from a newer partial scan into No project", () => {
    const shared = { provider: "claude" as const, hostId: "mac", homePath: "/claude" };
    const day1 = bucket({ day: "2026-08-06" as UsageDay, sourcePath: "/claude", costUsd: 10 });
    const day2 = bucket({ day: "2026-08-07" as UsageDay, sourcePath: "/claude", costUsd: 5 });
    const partialBase = summary([day1, day2], [shared]);
    const merged = mergeUsage(
      [
        environment("env-a", {
          ...summary([day1], [shared]),
          readAt: "2026-08-07T00:00:00.000Z",
          projectTotals: [
            {
              projectId: "p1" as ProjectId,
              provider: "claude",
              sourcePath: "/claude",
              totals: day1.totals,
              costUsd: 10,
              records: day1.records,
              unpricedRecords: 0,
            },
          ],
          projects: [{ projectId: "p1" as ProjectId, title: "App" }],
        }),
        environment("env-b", {
          ...partialBase,
          readAt: "2026-08-07T01:00:00.000Z",
          sources: partialBase.sources.map((source) => ({ ...source, status: "partial" as const })),
          projectTotals: [
            {
              projectId: "p2" as ProjectId,
              provider: "claude",
              sourcePath: "/claude",
              totals: day2.totals,
              costUsd: 5,
              records: day2.records,
              unpricedRecords: 0,
            },
          ],
          projects: [{ projectId: "p2" as ProjectId, title: "Other" }],
        }),
      ],
      USAGE_CONTRACT_VERSION,
    );

    expect(merged.costUsd).toBe(15);
    expect(merged.projects.map((p) => [p.kind === "none" ? "none" : p.title, p.costUsd])).toEqual([
      ["App", 10],
      ["none", 5],
    ]);
  });

  it("drops only the duplicated provider, keeping the environment's other one", () => {
    const sharedClaude = {
      provider: "claude" as const,
      hostId: "mac",
      homePath: "/home/theo/.claude",
    };
    const merged = mergeUsage(
      [
        environment("env-a", summary([bucket()], [sharedClaude])),
        environment(
          "env-b",
          summary(
            [bucket(), bucket({ provider: "codex", model: "gpt-5.6-sol", costUsd: 4 })],
            [sharedClaude, { provider: "codex", hostId: "mac", homePath: "/home/theo/.codex" }],
          ),
        ),
      ],
      USAGE_CONTRACT_VERSION,
    );

    expect(merged.costUsd).toBe(14);
    expect(merged.providers.map((provider) => provider.provider).sort()).toEqual([
      "claude",
      "codex",
    ]);
    expect(merged.sessions).toBe(2);
    expect(
      Object.fromEntries(
        merged.providers.map((provider) => [provider.provider, provider.sessions]),
      ),
    ).toEqual({ claude: 1, codex: 1 });
  });

  it("counts overlapping provider roots once while keeping each environment's unique root", () => {
    const source = (homePath: string) => ({
      provider: "opencode" as const,
      hostId: "host",
      homePath,
    });
    const usage = (sourcePath: string, costUsd: number) =>
      bucket({ provider: "opencode", sourcePath, costUsd });
    const merged = mergeUsage(
      [
        environment(
          "env-a",
          summary([usage("/shared", 10), usage("/a", 2)], [source("/shared"), source("/a")]),
        ),
        environment(
          "env-b",
          summary([usage("/shared", 10), usage("/b", 3)], [source("/shared"), source("/b")]),
        ),
      ],
      USAGE_CONTRACT_VERSION,
    );
    expect(merged.costUsd).toBe(15);
    expect(merged.sessions).toBe(3);
  });

  it("keeps transcript directories that differ by a trailing space distinct after a wire round trip", () => {
    const shared = {
      provider: "pi" as const,
      hostId: "host",
      homePath: "/sessions",
      volumeId: "1:10",
    };
    const unique = { ...shared, homePath: "/sessions ", volumeId: "1:11" };
    const usage = (sourcePath: string, uncachedInputTokens: number) =>
      bucket({
        provider: "pi",
        model: "gpt-5.4",
        sourcePath,
        totals: {
          uncachedInputTokens,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
      });
    const sharedBucket = usage(shared.homePath, 10);
    const encodeSummary = Schema.encodeSync(UsageSummary);
    const roundTrip = (value: UsageSummary) => decodeSummary(encodeSummary(value));
    const withProjects = (
      buckets: readonly UsageBucket[],
      sources: Parameters<typeof summary>[1],
    ) => ({
      ...summary(buckets, sources),
      projectTotals: buckets.map((entry) => ({
        ...entry,
        projectId: "pi-project" as ProjectId,
      })),
      projects: [{ projectId: "pi-project" as ProjectId, title: "Pi project" }],
    });
    const second = roundTrip(
      withProjects([sharedBucket, usage(unique.homePath, 50)], [shared, unique]),
    );
    const merged = mergeUsage(
      [
        environment("a", roundTrip(withProjects([sharedBucket], [shared]))),
        environment("b", second),
      ],
      USAGE_CONTRACT_VERSION,
    );

    expect(merged.totalTokens).toBe(60);
    expect(merged.projects.reduce((total, project) => total + project.totalTokens, 0)).toBe(60);
    expect(second.projectTotals?.map((entry) => entry.sourcePath)).toEqual([
      shared.homePath,
      unique.homePath,
    ]);
    expect(second.buckets.map((entry) => entry.sourcePath)).toEqual([
      shared.homePath,
      unique.homePath,
    ]);
    expect(second.sources.map((entry) => entry.fingerprint.resolvedHomePath)).toEqual([
      shared.homePath,
      unique.homePath,
    ]);
  });

  it("uses the newest scan when environments share the same transcript directory", () => {
    const source = { provider: "claude" as const, hostId: "mac", homePath: "/home/theo/.claude" };
    const environments = [
      environment("env-a", summary([bucket({ costUsd: 4, records: 2 })], [source])),
      environment("env-b", {
        ...summary([bucket()], [source]),
        readAt: "2026-08-07T01:00:00.000Z",
      }),
    ];

    for (const ordered of [environments, environments.toReversed()]) {
      const merged = mergeUsage(ordered, USAGE_CONTRACT_VERSION);
      expect(merged.costUsd).toBe(10);
      expect(merged.records).toBe(5);
      expect(merged.sessions).toBe(1);
      expect(merged.contributingEnvironments).toEqual(["env-b"]);
      expect(merged.duplicateSources).toEqual(["env-a: /home/theo/.claude"]);
    }
  });

  it("prefers a complete scan over a newer partial scan of the same directory", () => {
    const source = { provider: "claude" as const, hostId: "mac", homePath: "/home/theo/.claude" };
    const incomplete = summary([bucket({ costUsd: 4, records: 2 })], [source]);
    const partial = environment("new", {
      ...incomplete,
      readAt: "2026-08-07T01:00:00.000Z",
      sources: incomplete.sources.map((entry) => ({ ...entry, status: "partial" as const })),
    });
    const complete = environment("old", summary([bucket()], [source]));

    for (const ordered of [
      [partial, complete],
      [complete, partial],
    ]) {
      const merged = mergeUsage(ordered, USAGE_CONTRACT_VERSION);
      expect(merged.costUsd).toBe(10);
      expect(merged.contributingEnvironments).toEqual(["old"]);
      expect(merged.duplicateSources).toEqual(["new: /home/theo/.claude"]);
    }
    expect(mergeUsage([partial], USAGE_CONTRACT_VERSION).costUsd).toBe(4);
  });

  it("keeps new cells from a later partial scan without recounting older cells", () => {
    const source = { provider: "claude" as const, hostId: "mac", homePath: "/home/theo/.claude" };
    const complete = environment(
      "old",
      summary([bucket()], [source], USAGE_MERGE_COMPATIBLE_SINCE),
    );
    const partialSummary = summary(
      [
        bucket({ sourcePath: source.homePath, costUsd: 4, records: 2 }),
        bucket({
          day: "2026-08-08" as UsageDay,
          sourcePath: source.homePath,
          costUsd: 3,
          records: 1,
        }),
      ],
      [{ ...source, distinctSessions: 2 }],
    );
    const partial = environment("new", {
      ...partialSummary,
      readAt: "2026-08-08T01:00:00.000Z",
      sources: partialSummary.sources.map((entry) => ({ ...entry, status: "partial" as const })),
    });

    for (const ordered of [
      [complete, partial],
      [partial, complete],
    ]) {
      const merged = mergeUsage(ordered, USAGE_CONTRACT_VERSION);
      expect(merged.costUsd).toBe(13);
      expect(merged.records).toBe(6);
      expect(merged.sessions).toBe(2);
      expect(merged.daily.map(({ day, costUsd }) => [day, costUsd])).toEqual([
        ["2026-08-07", 10],
        ["2026-08-08", 3],
      ]);
      expect(merged.contributingEnvironments).toEqual(
        ordered.map(({ environmentId }) => environmentId),
      );
      expect(merged.duplicateSources).toEqual(["new: /home/theo/.claude"]);
    }

    const filtered = environment("new", {
      ...partial.summary,
      modelFilter: { exclude: [{ model: "claude-fable-5" }] },
    });
    const merged = mergeUsage([complete, filtered], USAGE_CONTRACT_VERSION);
    expect(merged.costUsd).toBe(10);
    expect(merged.sessions).toBe(1);
  });

  it("retains a complete cell when a larger partial cell may have skipped old records", () => {
    const source = { provider: "claude" as const, hostId: "mac", homePath: "/home/theo/.claude" };
    const complete = environment("old", summary([bucket()], [source]));
    const partialSummary = summary(
      [
        bucket({
          costUsd: 4,
          records: 6,
          totals: {
            uncachedInputTokens: 80,
            cachedInputTokens: 500,
            cacheCreationTokens: 10,
            outputTokens: 30,
            reasoningTokens: 0,
          },
        }),
      ],
      [{ ...source, distinctSessions: 2 }],
    );
    const partial = environment("new", {
      ...partialSummary,
      readAt: "2026-08-07T01:00:00.000Z",
      sources: partialSummary.sources.map((entry) => ({ ...entry, status: "partial" as const })),
    });

    const merged = mergeUsage([complete, partial], USAGE_CONTRACT_VERSION);
    expect(merged.costUsd).toBe(10);
    expect(merged.totalTokens).toBe(1160);
    expect(merged.records).toBe(5);
    expect(merged.sessions).toBe(1);
    expect(merged.contributingEnvironments).toEqual(["old"]);
  });

  it("identifies an environment reporting an older contract version", () => {
    const merged = mergeUsage(
      [
        environment(
          "env-a",
          summary([bucket()], [{ provider: "claude", hostId: "mac", homePath: "/a" }]),
        ),
        environment(
          "env-b",
          summary(
            [bucket()],
            [{ provider: "claude", hostId: "linux", homePath: "/b" }],
            USAGE_MERGE_COMPATIBLE_SINCE - 1,
          ),
        ),
      ],
      USAGE_CONTRACT_VERSION,
    );

    expect(merged.costUsd).toBe(10);
    expect(merged.contractMismatches).toEqual([
      {
        environmentId: "env-b",
        direction: "serverBehind",
        contractVersion: USAGE_MERGE_COMPATIBLE_SINCE - 1,
      },
    ]);
  });

  it("identifies an environment reporting a newer contract version", () => {
    const merged = mergeUsage(
      [
        environment(
          "env-a",
          summary(
            [bucket()],
            [{ provider: "claude", hostId: "mac", homePath: "/a" }],
            USAGE_CONTRACT_VERSION + 1,
          ),
        ),
      ],
      USAGE_CONTRACT_VERSION,
    );

    expect(merged.costUsd).toBe(0);
    expect(merged.contractMismatches).toEqual([
      {
        environmentId: "env-a",
        direction: "clientBehind",
        contractVersion: USAGE_CONTRACT_VERSION + 1,
      },
    ]);
  });

  it("keeps the previous compatible contract version so additive provider expansions still merge", () => {
    const merged = mergeUsage(
      [
        environment(
          "env-a",
          summary(
            [bucket({ costUsd: 10 })],
            [{ provider: "claude", hostId: "mac", homePath: "/a" }],
          ),
        ),
        environment(
          "env-b",
          summary(
            [bucket({ costUsd: 4, provider: "codex", model: "gpt-5.6-sol" })],
            [{ provider: "codex", hostId: "linux", homePath: "/b" }],
            USAGE_CONTRACT_VERSION - 1,
          ),
        ),
      ],
      USAGE_CONTRACT_VERSION,
    );

    expect(merged.costUsd).toBe(14);
    expect(merged.contractMismatches).toEqual([]);
  });

  it("keeps known usage when newer providers and bucket variants cannot be decoded", () => {
    const known = summary([bucket()], [{ provider: "claude", hostId: "mac", homePath: "/a" }]);
    const decoded = decodeSummary({
      ...known,
      buckets: [
        ...known.buckets,
        { ...bucket(), provider: "future-provider", costUsd: 100 },
        { ...bucket(), costSource: "future-pricing", costUsd: 200 },
      ],
      sources: [
        ...known.sources,
        {
          ...known.sources[0],
          fingerprint: {
            ...known.sources[0]?.fingerprint,
            provider: "future-provider",
          },
        },
      ],
    });
    expect(decoded).toEqual(known);
    const merged = mergeUsage([environment("env-a", decoded)], USAGE_CONTRACT_VERSION);
    expect(merged.costUsd).toBe(10);
    expect(merged.totalTokens).toBe(1160);
    expect(merged.contractMismatches).toEqual([]);
  });

  it("normalizes model names during decoding before grouping usage", () => {
    const decoded = decodeSummary(
      summary(
        [
          bucket({ provider: "codex", model: " gpt-5 " }),
          bucket({ provider: "codex", model: "gpt-5" }),
        ],
        [{ provider: "codex", hostId: "mac", homePath: "/a" }],
      ),
    );

    expect(decoded.buckets.map((entry) => entry.model)).toEqual(["gpt-5", "gpt-5"]);
    const merged = mergeUsage([environment("env-a", decoded)], USAGE_CONTRACT_VERSION);
    expect(merged.models).toHaveLength(1);
    expect(merged.models[0]).toMatchObject({ model: "gpt-5", costUsd: 20, totalTokens: 2320 });
  });

  it("marks a model with no known rates as unpriced rather than free", () => {
    const merged = mergeUsage(
      [
        environment(
          "env-a",
          summary(
            [
              bucket({ costUsd: 75 }),
              bucket({
                provider: "codex",
                model: "unknown-model",
                costUsd: 0,
                costSource: "unpriced",
                unpricedRecords: 5,
              }),
            ],
            [
              { provider: "claude", hostId: "mac", homePath: "/a/.claude" },
              { provider: "codex", hostId: "mac", homePath: "/a/.codex" },
            ],
          ),
        ),
      ],
      USAGE_CONTRACT_VERSION,
    );

    expect(merged.models.find((model) => model.model === "unknown-model")?.unpricedRecords).toBe(5);
    expect(merged.models.filter(isModelCostUnknown).map((model) => model.model)).toEqual([
      "unknown-model",
    ]);
  });

  it("splits cost by category and speed, counting older servers as unsplit standard cost", () => {
    const merged = mergeUsage(
      [
        environment(
          "env-a",
          summary(
            [
              bucket({
                costUsd: 10,
                categoryCostUsd: { input: 1, cacheRead: 2, cacheWrite: 3, output: 4 },
                fastCostUsd: 6,
                speedPremiumUsd: 3,
              }),
              bucket({
                provider: "codex",
                model: "unknown-model",
                costUsd: 0,
                costSource: "unpriced",
                unpricedRecords: 5,
              }),
              bucket({
                provider: "codex",
                model: "partly-reported",
                costUsd: 0,
                unpricedRecords: 4,
              }),
            ],
            [
              { provider: "claude", hostId: "mac", homePath: "/a/.claude" },
              { provider: "codex", hostId: "mac", homePath: "/a/.codex" },
            ],
          ),
        ),
        environment(
          "env-b",
          summary(
            [bucket({ costUsd: 5 })],
            [{ provider: "claude", hostId: "linux", homePath: "/b/.claude" }],
            USAGE_MERGE_COMPATIBLE_SINCE,
          ),
        ),
      ],
      USAGE_CONTRACT_VERSION,
    );

    expect(merged.categoryCost).toEqual({
      input: 1,
      cacheRead: 2,
      cacheWrite: 3,
      output: 4,
      unsplit: 5,
    });
    expect(merged.speedCost).toEqual({ standard: 9, fast: 6, ultrafast: 0, premium: 3 });
    expect(merged.models.map(({ model, unpricedTokens }) => [model, unpricedTokens])).toEqual([
      ["claude-fable-5", 0],
      ["unknown-model", 1160],
      ["partly-reported", 928],
    ]);
  });

  it("keeps two machines apart when hostname and home path collide", () => {
    const shape = { provider: "claude" as const, hostId: "mac", homePath: "/Users/theo/.claude" };
    const merged = mergeUsage(
      [
        environment("env-a", summary([bucket()], [{ ...shape, volumeId: "16777220:1234" }])),
        environment("env-b", summary([bucket()], [{ ...shape, volumeId: "16777221:9999" }])),
      ],
      USAGE_CONTRACT_VERSION,
    );

    expect(merged.costUsd).toBe(20);
    expect(merged.duplicateSources).toHaveLength(0);
  });

  describe("one directory seen from both sides of a Windows and WSL boundary", () => {
    // Fingerprints the reporter captured for one NTFS directory, read natively by
    // Windows and through the drvfs mount by WSL. Path and dev:ino both differ.
    const physicalSourceId = "physical-claude-projects";
    const windows = {
      provider: "claude" as const,
      hostId: "MainPC",
      homePath: "C:\\Users\\user\\.claude\\projects",
      volumeId: "1280555009:3659174697951285",
      physicalSourceId,
      distinctSessions: 142,
    };
    const wsl = {
      provider: "claude" as const,
      hostId: "MainPC",
      homePath: "/mnt/c/Users/user/.claude/projects",
      volumeId: "112:3659174697951287",
      physicalSourceId,
      distinctSessions: 142,
    };

    it("counts it once, whichever scan is newer", () => {
      const environments = [
        environment(
          "windows",
          summary([bucket({ sourcePath: windows.homePath, records: 22433 })], [windows]),
        ),
        environment("wsl", {
          ...summary([bucket({ sourcePath: wsl.homePath, records: 22432 })], [wsl]),
          readAt: "2026-08-07T00:05:00.000Z",
        }),
      ];

      for (const ordered of [environments, environments.toReversed()]) {
        const merged = mergeUsage(ordered, USAGE_CONTRACT_VERSION);
        expect(merged.sessions).toBe(142);
        expect(merged.records).toBe(22432);
        expect(merged.costUsd).toBe(10);
        expect(merged.contributingEnvironments).toEqual(["wsl"]);
        expect(merged.duplicateSources).toEqual([`windows: ${windows.homePath}`]);
      }
    });

    it("keeps only new cells from a later partial scan through the other side", () => {
      const complete = environment(
        "windows",
        summary([bucket({ sourcePath: windows.homePath })], [windows]),
      );
      const partialSummary = summary(
        [
          bucket({ sourcePath: wsl.homePath, costUsd: 4, records: 2 }),
          bucket({ day: "2026-08-08" as UsageDay, sourcePath: wsl.homePath, costUsd: 3 }),
        ],
        [{ ...wsl, distinctSessions: 143 }],
      );
      const partial = environment("wsl", {
        ...partialSummary,
        readAt: "2026-08-08T01:00:00.000Z",
        sources: partialSummary.sources.map((entry) => ({ ...entry, status: "partial" as const })),
      });

      const merged = mergeUsage([complete, partial], USAGE_CONTRACT_VERSION);
      expect(merged.costUsd).toBe(13);
      expect(merged.sessions).toBe(143);
      expect(merged.daily.map(({ day, costUsd }) => [day, costUsd])).toEqual([
        ["2026-08-07", 10],
        ["2026-08-08", 3],
      ]);
    });

    it("counts it once when one server reaches it through two mounts", () => {
      const secondMount = { ...wsl, homePath: "/mnt/win/Users/user/.claude/projects" };
      const merged = mergeUsage(
        [
          environment(
            "wsl",
            summary(
              [
                bucket({ sourcePath: wsl.homePath }),
                bucket({
                  day: "2026-08-08" as UsageDay,
                  sourcePath: secondMount.homePath,
                  costUsd: 3,
                }),
              ],
              [wsl, secondMount],
            ),
          ),
        ],
        USAGE_CONTRACT_VERSION,
      );

      expect(merged.costUsd).toBe(10);
      expect(merged.sessions).toBe(142);
      expect(merged.daily.map(({ day }) => day)).toEqual(["2026-08-07"]);
      expect(merged.duplicateSources).toEqual([`wsl: ${secondMount.homePath}`]);
    });

    it("still counts a shared directory once when only one server reports physical identity", () => {
      const { physicalSourceId: _omitted, ...legacy } = windows;
      const merged = mergeUsage(
        [
          environment("desktop", summary([bucket({ sourcePath: windows.homePath })], [windows])),
          environment("standalone", summary([bucket({ sourcePath: legacy.homePath })], [legacy])),
        ],
        USAGE_CONTRACT_VERSION,
      );

      expect(merged.costUsd).toBe(10);
      expect(merged.sessions).toBe(142);
      expect(merged.duplicateSources).toHaveLength(1);
    });

    it("counts it once when two desktop installs with different scopes read it", () => {
      const merged = mergeUsage(
        [
          environment("packaged", summary([bucket({ sourcePath: windows.homePath })], [windows])),
          environment(
            "dev-build",
            summary(
              [bucket({ sourcePath: windows.homePath })],
              [{ ...windows, physicalSourceId: "physical-other-scope" }],
            ),
          ),
        ],
        USAGE_CONTRACT_VERSION,
      );

      expect(merged.costUsd).toBe(10);
      expect(merged.sessions).toBe(142);
      expect(merged.duplicateSources).toHaveLength(1);
    });
  });

  it("totals sessions from per-directory distinct counts, not per-bucket sums", () => {
    const merged = mergeUsage(
      [
        environment(
          "env-a",
          summary(
            [bucket({ day: "2026-08-06" as UsageDay }), bucket({ day: "2026-08-07" as UsageDay })],
            [
              {
                provider: "claude",
                hostId: "mac",
                homePath: "/a/.claude",
                distinctSessions: 1,
              },
            ],
          ),
        ),
      ],
      USAGE_CONTRACT_VERSION,
    );

    expect(merged.sessions).toBe(1);
    expect(merged.providers[0]?.sessions).toBe(1);
  });
});
