import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { describe, expect, it } from "vite-plus/test";

import { computeSharedProjectCoverage } from "./LoadBalancingSettings.logic";

const ENV_A = "env-a" as EnvironmentId;
const ENV_B = "env-b" as EnvironmentId;
const ENV_C = "env-c" as EnvironmentId;

const groupingSettings = {
  sidebarProjectGroupingMode: "repository" as const,
  sidebarProjectGroupingOverrides: {},
};

function makeEnv(environmentId: EnvironmentId, scratchRoot: string) {
  return {
    environmentId,
    connection: { phase: "connected" as const, error: null, traceId: null },
    serverConfig: { scratchWorkspaceRoot: scratchRoot } as never,
  };
}

function makeProject(
  id: string,
  environmentId: EnvironmentId,
  workspaceRoot: string,
  canonicalKey: string | null,
  options?: { isScratch?: true; archivedAt?: string | null },
) {
  return {
    id: id as ProjectId,
    environmentId,
    workspaceRoot,
    repositoryIdentity: canonicalKey
      ? {
          canonicalKey,
          locator: {
            source: "git-remote" as const,
            remoteName: "origin",
            remoteUrl: `https://${canonicalKey}.git`,
          },
          displayName: canonicalKey,
          provider: SourceControlProviderKind.make("github"),
          owner: canonicalKey.split("/")[1] ?? "",
          name: canonicalKey.split("/")[2] ?? "",
          rootPath: workspaceRoot,
        }
      : null,
    ...(options?.isScratch ? { isScratch: true as const } : {}),
    archivedAt: options?.archivedAt ?? null,
  };
}

describe("computeSharedProjectCoverage", () => {
  it("counts shared projects per environment while excluding local-only, scratch, and archived projects", () => {
    const environments = [
      makeEnv(ENV_A, "/Users/a/.t3/scratch"),
      makeEnv(ENV_B, "/Users/b/.t3/scratch"),
      makeEnv(ENV_C, "/home/c/.t3/scratch"),
    ];
    const projects = [
      // Shared across all 3
      makeProject("p1", ENV_A, "/Users/a/code/osc", "github.com/u/osc"),
      makeProject("p2", ENV_B, "/Users/b/code/osc", "github.com/u/osc"),
      makeProject("p3", ENV_C, "/home/c/code/osc", "github.com/u/osc"),
      // Shared across A and B only (missing on C)
      makeProject("p4", ENV_A, "/Users/a/code/llmail", "github.com/u/llmail"),
      makeProject("p5", ENV_B, "/Users/b/code/llmail", "github.com/u/llmail"),
      // Duplicate registration of same repo on A counts once
      makeProject("p6", ENV_A, "/Users/a/code/llmail-copy", "github.com/u/llmail"),
      // Local-only on A (not shared)
      makeProject("p7", ENV_A, "/Users/a/code/local-only", "github.com/u/local-only"),
      // Scratch projects on A and B (excluded)
      makeProject("p8", ENV_A, "/Users/a/.t3/scratch", null, { isScratch: true }),
      makeProject("p9", ENV_B, "/Users/b/.t3/scratch", null, { isScratch: true }),
      // Archived on B so repo is only active on A (not shared)
      makeProject("p10", ENV_A, "/Users/a/code/archived", "github.com/u/archived"),
      makeProject("p11", ENV_B, "/Users/b/code/archived", "github.com/u/archived", {
        archivedAt: "2027-01-01T00:00:00.000Z",
      }),
    ];

    const result = computeSharedProjectCoverage(projects, environments, groupingSettings);

    expect(result.totalSharedProjects).toBe(2);
    expect(result.hostedByEnvironment.get(ENV_A)).toBe(2);
    expect(result.hostedByEnvironment.get(ENV_B)).toBe(2);
    expect(result.hostedByEnvironment.get(ENV_C)).toBe(1);
  });

  it("returns zero when no projects are shared across environments", () => {
    const environments = [
      makeEnv(ENV_A, "/Users/a/.t3/scratch"),
      makeEnv(ENV_B, "/Users/b/.t3/scratch"),
    ];
    const projects = [
      makeProject("p1", ENV_A, "/Users/a/code/only-a", "github.com/u/only-a"),
      makeProject("p2", ENV_B, "/Users/b/code/only-b", "github.com/u/only-b"),
    ];

    const result = computeSharedProjectCoverage(projects, environments, groupingSettings);

    expect(result.totalSharedProjects).toBe(0);
    expect(result.hostedByEnvironment.get(ENV_A)).toBe(0);
    expect(result.hostedByEnvironment.get(ENV_B)).toBe(0);
  });
});
