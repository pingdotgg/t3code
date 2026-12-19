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
    displayName: canonicalKey,
    provider: SourceControlProviderKind.make("azure-devops"),
    owner: "acme",
    name: "web",
    origin: {
      canonicalKey: originCanonicalKey,
      remoteUrl: `https://${originCanonicalKey}`,
    },
  });

  it("keeps Azure DevOps origin forks across cloud host aliases", () => {
    const modernPrimary = azureIdentity(
      "dev.azure.com/acme/proj/_git/web",
      "fork.visualstudio.com/proj/_git/web",
    );
    expect(ownPullRequestRepositories(modernPrimary)).toEqual([
      {
        key: { host: "dev.azure.com", repository: "acme/proj/_git/web" },
        locator: modernPrimary.locator,
      },
      {
        key: { host: "dev.azure.com", repository: "fork/proj/_git/web" },
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "https://fork.visualstudio.com/proj/_git/web",
        },
      },
    ]);

    const legacyPrimary = azureIdentity(
      "acme.visualstudio.com/proj/_git/web",
      "dev.azure.com/fork/proj/_git/web",
    );
    expect(ownPullRequestRepositories(legacyPrimary)).toEqual([
      {
        key: { host: "dev.azure.com", repository: "acme/proj/_git/web" },
        locator: legacyPrimary.locator,
      },
      {
        key: { host: "dev.azure.com", repository: "fork/proj/_git/web" },
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "https://dev.azure.com/fork/proj/_git/web",
        },
      },
    ]);
  });

  it("deduplicates the same Azure DevOps repository across cloud host aliases", () => {
    const modernPrimary = azureIdentity(
      "dev.azure.com/acme/proj/_git/web",
      "acme.visualstudio.com/proj/_git/web",
    );
    expect(ownPullRequestRepositories(modernPrimary)).toEqual([
      {
        key: { host: "dev.azure.com", repository: "acme/proj/_git/web" },
        locator: modernPrimary.locator,
      },
    ]);
  });

  it("ignores origin remotes on genuinely different hosts", () => {
    for (const originKey of ["github.com/acme/web", "azure.example.com/acme/proj/_git/web"]) {
      const identity = azureIdentity("dev.azure.com/acme/proj/_git/web", originKey);
      expect(ownPullRequestRepositories(identity)).toEqual([
        {
          key: { host: "dev.azure.com", repository: "acme/proj/_git/web" },
          locator: identity.locator,
        },
      ]);
    }
  });

  it("keeps a same-host GitCafe origin fork, whose selector is an owner/repo path", () => {
    const identity: RepositoryIdentity = {
      canonicalKey: "git.cafe/acme/web",
      locator: {
        source: "git-remote",
        remoteName: "upstream",
        remoteUrl: "https://git.cafe/acme/web",
      },
      displayName: "acme/web",
      provider: SourceControlProviderKind.make("gitcafe"),
      owner: "acme",
      name: "web",
      origin: { canonicalKey: "git.cafe/me/web", remoteUrl: "https://git.cafe/me/web" },
    };
    expect(ownPullRequestRepositories(identity).map(({ key }) => key)).toEqual([
      { host: "git.cafe", repository: "acme/web" },
      { host: "git.cafe", repository: "me/web" },
    ]);
  });
});
