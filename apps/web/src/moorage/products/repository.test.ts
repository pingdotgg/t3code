import type { RepositoryIdentity } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { isCheckoutOf, listsPullRequestsOf, repositoryKey } from "./repository";

const identity = (canonicalKey: string, origin?: string): RepositoryIdentity => ({
  canonicalKey,
  locator: { source: "git-remote", remoteName: "origin", remoteUrl: `https://${canonicalKey}` },
  ...(origin === undefined
    ? {}
    : {
        origin: {
          canonicalKey: origin,
        },
      }),
});

describe("repositoryKey", () => {
  it("reads every way of writing a repository as one", () => {
    for (const written of [
      "github.com/owner/name",
      " https://github.com/Owner/Name.git/ ",
      "http://github.com/owner/name/",
      "git@github.com:Owner/Name.git",
      "ssh://git@github.com/owner/name.git",
    ])
      expect(repositoryKey(written), written).toBe("github.com/owner/name");
  });

  it("refuses text that names no repository", () => {
    for (const written of ["", "name", "owner/name", "https://github.com/owner", "not a repo"])
      expect(repositoryKey(written), written).toBeNull();
  });
});

describe("isCheckoutOf", () => {
  it("gives a fork's checkout to the fork, and its pull requests to upstream", () => {
    const fork = {
      repositoryIdentity: identity("github.com/upstream/name", "github.com/owner/name"),
    };
    expect(isCheckoutOf("github.com/owner/name", fork)).toBe(true);
    expect(isCheckoutOf("github.com/upstream/name", fork)).toBe(false);
    expect(listsPullRequestsOf("github.com/owner/name", fork)).toBe(false);
  });

  it("matches nothing without a repository on either side", () => {
    expect(isCheckoutOf(null, { repositoryIdentity: null })).toBe(false);
    expect(isCheckoutOf("github.com/owner/name", { repositoryIdentity: null })).toBe(false);
  });
});
