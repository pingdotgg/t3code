import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { describe, expect, it } from "vite-plus/test";

import { pullRequestSyncKey } from "./pullRequestSyncKey.ts";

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

  // regression: #50540 a pull request linked by number got a second link under the proxy's host
  it("keys a proxied repository's own pull requests under the public host", () => {
    const identity = (webUrl?: string): RepositoryIdentity => ({
      canonicalKey: "github.proxy.example/acme/web",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.proxy.example/acme/web.git",
      },
      displayName: "acme/web",
      provider: SourceControlProviderKind.make("github"),
      owner: "acme",
      name: "web",
      ...(webUrl === undefined ? {} : { webUrl }),
    });
    const own = { ...reference, repository: "acme/web" };
    const proxied = identity("https://github.com/acme/web");

    expect(pullRequestSyncKey(own, proxied)?.host).toBe("github.com");
    expect(pullRequestSyncKey({ ...own, host: "github.proxy.example" }, proxied)?.host).toBe(
      "github.com",
    );
    expect(pullRequestSyncKey({ ...own, repository: "acme/api" }, proxied)?.host).toBe(
      "github.proxy.example",
    );
    expect(pullRequestSyncKey(own, identity())?.host).toBe("github.proxy.example");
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
