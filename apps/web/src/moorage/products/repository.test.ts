import {
  hiddenRepositories,
  repositoryChoices,
} from "@t3tools/client-runtime/moorage-repositories";
import type { RepositoryIdentity } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { isCheckoutOf, repositoryKey } from "./repository";

const identity = (canonicalKey: string, origin?: string): RepositoryIdentity => ({
  canonicalKey,
  locator: { source: "git-remote", remoteName: "origin", remoteUrl: `https://${canonicalKey}` },
  ...(origin === undefined
    ? {}
    : {
        origin: {
          canonicalKey: origin,
          remoteUrl: `https://${origin}`,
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
  it("gives a fork's checkout to the fork", () => {
    const fork = {
      repositoryIdentity: identity("github.com/upstream/name", "github.com/owner/name"),
    };
    expect(isCheckoutOf("github.com/owner/name", fork)).toBe(true);
    expect(isCheckoutOf("github.com/upstream/name", fork)).toBe(false);
  });

  it("matches nothing without a repository on either side", () => {
    expect(isCheckoutOf(null, { repositoryIdentity: null })).toBe(false);
    expect(isCheckoutOf("github.com/owner/name", { repositoryIdentity: null })).toBe(false);
  });
});

describe("the repositories the lists leave out", () => {
  const original = "github.com/upstream/name";
  const fork = { repositoryIdentity: identity(original, "github.com/owner/name") };
  const hidden = (
    folders: Parameters<typeof repositoryChoices>[0],
    own: ReadonlyArray<string> = [],
    chosen: Record<string, boolean> = {},
  ) => hiddenRepositories(repositoryChoices(folders, own), chosen);

  it("starts with a fork's original alone, unless it is somebody's own too", () => {
    expect(hidden([fork])).toEqual([original]);
    expect(hidden([fork, { repositoryIdentity: identity(original) }])).toEqual([]);
    expect(hidden([fork], [original])).toEqual([]);
  });

  it("keeps the original a fork on another host came from, the only one that is read", () => {
    expect(hidden([{ repositoryIdentity: identity(original, "gitlab.com/owner/name") }])).toEqual(
      [],
    );
  });

  it("does what a person chose", () => {
    expect(hidden([fork], [], { [original]: true, "github.com/owner/name": false })).toEqual([
      "github.com/owner/name",
    ]);
  });
});
