import { ProjectId, SourceControlProviderKind, type DeploymentListEntry } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { deploymentEntryKey, mergeDeploymentListPage } from "./deployments.ts";

function entry(overrides: Partial<DeploymentListEntry> & { id: string }): DeploymentListEntry {
  return {
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    repository: "acme/app",
    environment: "production",
    state: "success",
    sha: "0123456789abcdef0123456789abcdef01234567",
    url: `https://example.com/${overrides.id}`,
    creator: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    projectId: "project-1" as ProjectId,
    projectTitle: "App",
    ...overrides,
  };
}

describe("mergeDeploymentListPage", () => {
  it("keeps rows from repositories the page did not continue and orders by update", () => {
    const held = [
      entry({ id: "1", updatedAt: "2026-10-03T00:00:00.000Z" }),
      entry({ id: "9", repository: "acme/other", updatedAt: "2026-10-02T00:00:00.000Z" }),
    ];
    const page = [entry({ id: "2", updatedAt: "2026-10-04T00:00:00.000Z" })];
    expect(mergeDeploymentListPage(held, page).map((row) => row.id)).toEqual(["2", "1", "9"]);
  });

  it("replaces a repeated row with the page's newer words", () => {
    const held = [entry({ id: "1", state: "in_progress" })];
    const page = [entry({ id: "1", state: "success", environment: "production" })];
    const merged = mergeDeploymentListPage(held, page);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.state).toBe("success");
  });

  it("keys rows case-insensitively by host and repository, exactly by id", () => {
    expect(deploymentEntryKey(entry({ id: "1", host: "GitHub.com", repository: "Acme/App" }))).toBe(
      deploymentEntryKey(entry({ id: "1" })),
    );
    expect(deploymentEntryKey(entry({ id: "ABC" }))).not.toBe(
      deploymentEntryKey(entry({ id: "abc" })),
    );
  });
});
