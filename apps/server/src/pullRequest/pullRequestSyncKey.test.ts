import { ProjectId, SourceControlProviderKind, type RepositoryIdentity } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { ownPullRequestRepositories, pullRequestSyncKey } from "./pullRequestSyncKey.ts";

describe("pullRequestSyncKey", () => {
  const reference = { projectId: ProjectId.make("project"), repository: "web", number: 7 };
  it("normalizes complete hosted aliases without requiring a checkout", () => {
    expect(
      pullRequestSyncKey({
        ...reference,
        host: "org.visualstudio.com",
        repository: "project/_git/web",
      }),
    ).toEqual({ host: "dev.azure.com", repository: "org/project/_git/web", number: 7 });
    expect(
      pullRequestSyncKey({ ...reference, host: "github.com", repository: "acme/web" }),
    ).toEqual({ host: "github.com", repository: "acme/web", number: 7 });
    expect(pullRequestSyncKey(reference)).toBeNull();
  });

  it("resolves bare Azure DevOps repositories across cloud host aliases within the same org", () => {
    const identity = (canonicalKey: string): RepositoryIdentity => ({
      canonicalKey,
      locator: { source: "git-remote", remoteName: "origin", remoteUrl: `https://${canonicalKey}` },
      displayName: canonicalKey,
      provider: SourceControlProviderKind.make("azure-devops"),
      owner: "acme",
      name: "web",
    });
    const legacy = identity("acme.visualstudio.com/proj/_git/web");
    const modern = identity("dev.azure.com/acme/proj/_git/web");
    const expected = { host: "dev.azure.com", repository: "acme/proj/_git/web", number: 7 };

    expect(pullRequestSyncKey({ ...reference, host: "dev.azure.com" }, legacy)).toEqual(expected);
    expect(pullRequestSyncKey({ ...reference, host: "acme.visualstudio.com" }, modern)).toEqual(
      expected,
    );
    expect(
      pullRequestSyncKey({ ...reference, host: "otherorg.visualstudio.com" }, modern),
    ).toBeNull();
  });
});

describe("ownPullRequestRepositories", () => {
  const azureIdentity = (canonicalKey: string, originCanonicalKey: string): RepositoryIdentity => ({
    canonicalKey,
    locator: { source: "git-remote", remoteName: "upstream", remoteUrl: `https://${canonicalKey}` },
    displayName: canonicalKey.split("/").slice(1).join("/"),
    provider: SourceControlProviderKind.make("azure-devops"),
    origin: { canonicalKey: originCanonicalKey, remoteUrl: `https://${originCanonicalKey}` },
  });
  const keysOf = (identity: RepositoryIdentity) =>
    ownPullRequestRepositories(identity).map(
      ({ key, locator }) => `${locator.remoteName} ${key.host}/${key.repository}`,
    );

  it("matches an Azure DevOps origin fork across the two cloud hosts", () => {
    const own = [
      "upstream dev.azure.com/acme/proj/_git/web",
      "origin dev.azure.com/acme/proj/_git/fork",
    ];
    expect(
      keysOf(
        azureIdentity("dev.azure.com/acme/proj/_git/web", "acme.visualstudio.com/proj/_git/fork"),
      ),
    ).toEqual(own);
    expect(
      keysOf(
        azureIdentity("acme.visualstudio.com/proj/_git/web", "dev.azure.com/acme/proj/_git/fork"),
      ),
    ).toEqual(own);
    // One repository spelled on both hosts is not its own fork.
    expect(
      keysOf(
        azureIdentity("dev.azure.com/acme/proj/_git/web", "acme.visualstudio.com/proj/_git/web"),
      ),
    ).toEqual([own[0]]);
  });
});
