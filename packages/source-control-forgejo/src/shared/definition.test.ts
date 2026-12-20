import type { ChangeRequestProjectIdentity } from "@t3tools/source-control-core/shared/definition";
import { recognizeRemoteWith } from "@t3tools/source-control-core/shared/definition";
import { describe, expect, it } from "vite-plus/test";

import { definition } from "./definition.ts";

const parse = (url: string) => definition.parseChangeRequestUrl(new URL(url))!;

const identity = (
  remoteUrl: string,
  fields: Partial<ChangeRequestProjectIdentity> = {},
): ChangeRequestProjectIdentity => ({
  canonicalKey: "forge.example/git/team/repo",
  displayName: "git/team/repo",
  locator: { source: "git-remote", remoteName: "origin", remoteUrl },
  ...fields,
});

const onHost = (project: ChangeRequestProjectIdentity, link: ReturnType<typeof parse>) =>
  definition.isChangeRequestInRepository(project, link) ||
  definition.canReadChangeRequestOnHost(project, link);

describe("Forgejo commit URLs", () => {
  const sha = "a".repeat(40);
  const commit = (url: string) => definition.parseCommitUrl?.(new URL(url)) ?? null;

  it("reads a server mounted below `/-/`, but not GitLab's `/-/commit/` route", () => {
    expect(commit(`https://forgejo.example.com/-/maria/project/commit/${sha}`)).toMatchObject({
      repository: "-/maria/project",
      sha,
    });
    expect(commit(`https://gitlab.com/groups/gitlab-org/-/commit/${sha}`)).toBeNull();
  });

  it("reads pull request commit URLs and rejects ranges or files paths", () => {
    expect(commit(`https://codeberg.org/Owner/Repo/pulls/42/commits/${sha}`)).toEqual({
      host: "codeberg.org",
      repository: "owner/repo",
      sha,
    });
    expect(
      commit(`https://forgejo.example.com/-/maria/project/pulls/42/commits/${sha}`),
    ).toMatchObject({
      repository: "-/maria/project",
      sha,
    });
    for (const url of [
      `https://codeberg.org/owner/repo/pulls/42/commits/${sha}..${sha}`,
      `https://codeberg.org/owner/repo/pulls/42/files/${sha}`,
      `https://gitlab.com/groups/gitlab-org/-/pulls/42/commits/${sha}`,
    ]) {
      expect(commit(url), url).toBeNull();
    }
  });
});

describe("Forgejo change request URLs", () => {
  it("reads nested paths and keeps the server's port as the authority", () => {
    expect(parse("http://git.example.test:3000/Team/Repo/pulls/42/files")).toEqual({
      host: "git.example.test",
      authority: "git.example.test:3000",
      repository: "team/repo",
      number: 42,
      repositoryUrl: "http://git.example.test:3000/Team/Repo",
    });
    expect(parse("https://github.internal/team/repo/pulls/7")).toMatchObject({
      host: "github.internal",
      authority: "github.internal",
    });
  });

  it.each([
    ["http://forge.example:3000/git/owner/repo.git", "http://forge.example:3000"],
    ["git@forge.example:git/owner/repo.git", "https://forge.example"],
  ])("keeps the matching web origin from %s", (remoteUrl, origin) => {
    expect(
      definition.changeRequestUrl({
        host: "forge.example",
        repository: "git/owner/repo",
        number: 42,
        remoteUrl,
      }),
    ).toBe(`${origin}/git/owner/repo/pulls/42`);
  });

  it("matches projects by HTTP port at repository and host level", () => {
    const [atThree, atFour] = [3000, 4000].map((port) =>
      identity(`http://forge.example:${port}/git/team/repo.git`),
    );
    const link = parse("http://forge.example:4000/git/team/repo/pulls/42");
    expect(definition.isChangeRequestInRepository(atFour!, link)).toBe(true);
    expect(onHost(atFour!, { ...link, repository: "git/team/other" })).toBe(true);
    expect(definition.isChangeRequestInRepository(atThree!, link)).toBe(false);
    expect(onHost(atThree!, link)).toBe(false);
  });
});

describe("Forgejo remotes", () => {
  it("recognises Codeberg and Forgejo or Gitea hosts, keeping an HTTP remote's origin", () => {
    for (const host of ["codeberg.org", "forgejo.example.test", "gitea.example.test"]) {
      expect(recognizeRemoteWith(definition, `http://${host}:3000/team/repo.git`)).toEqual({
        kind: "forgejo",
        name: "Forgejo",
        baseUrl: `http://${host}:3000`,
      });
    }
    expect(
      recognizeRemoteWith(definition, "ssh://git@forgejo.example.test:2222/team/repo.git")?.baseUrl,
    ).toBe("https://forgejo.example.test");
    expect(recognizeRemoteWith(definition, "https://git.example.test/team/repo")).toBeNull();
  });
});

describe("Forgejo draft pull requests", () => {
  // Forgejo marks a draft by a `WIP:` or `[WIP]` title prefix, which T3 Code already reads.
  it("offers ready for review and convert to draft", () => {
    const actions: ReadonlySet<string> = definition.changeRequestActions;
    expect(actions.has("ready")).toBe(true);
    expect(actions.has("draft")).toBe(true);
  });
});
