import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { buildNewThreadLink } from "@t3tools/shared/promptLinks";
import { describe, expect, it } from "vite-plus/test";

import {
  findPromptLinkProjects,
  findPromptLinkPullRequestThread,
  parseNewThreadLink,
  promptLinkRepositoryOf,
  resolvePromptLinkModelSelection,
} from "./promptLinks.ts";

const github = (path: string) => ({
  host: "github.com",
  path,
  url: `https://github.com/${path}`,
});

const forgejoMounted = {
  host: "forgejo.example.com",
  path: "a/b/src/branch/owner/repo",
  url: "https://forgejo.example.com/a/b/src/branch/owner/repo",
};

const tanstack = {
  host: "source.tanstack.com",
  path: "@TanStack/router",
  url: "https://source.tanstack.com/@TanStack/router",
};

describe("parseNewThreadLink", () => {
  const parse = (params: Record<string, string>) =>
    parseNewThreadLink(new URLSearchParams(params).toString());

  it("reads a repository by GitHub short form or by any known host's URL", () => {
    expect(
      parseNewThreadLink(
        "?prompt=Rate+me&repo=https://github.com/pingdotgg/t3code.git&provider=Codex&model=gpt-5",
      ),
    ).toEqual({
      ok: true,
      value: {
        kind: "new",
        prompt: { text: "Rate me", hiddenCharacters: 0 },
        repository: github("pingdotgg/t3code"),
        provider: "codex",
        model: "gpt-5",
      },
    });
    for (const [repo, repository] of [
      ["octocat/Hello-World", github("octocat/Hello-World")],
      ["http://github.com/octocat/Hello-World", github("octocat/Hello-World")],
      ["https://www.github.com/octocat/Hello-World", github("octocat/Hello-World")],
      ["https://github.com/octocat/Hello-World?tab=readme-ov-file", github("octocat/Hello-World")],
      ["https://github.com/octocat/Hello-World/#readme", github("octocat/Hello-World")],
      ["https://github.com/octocat/Hello-World/tree/main", github("octocat/Hello-World")],
      ["https://github.com/octocat/Hello-World/pull/3/files", github("octocat/Hello-World")],
      [
        "https://github.com/octocat/Hello-World/commit/0123456789abcdef0123456789abcdef01234567",
        github("octocat/Hello-World"),
      ],
      [
        "https://bitbucket.org/atlassian/radar/pull-requests/92",
        {
          host: "bitbucket.org",
          path: "atlassian/radar",
          url: "https://bitbucket.org/atlassian/radar",
        },
      ],
      [
        "https://gitlab.com/group/sub/project/-/merge_requests/4",
        {
          host: "gitlab.com",
          path: "group/sub/project",
          url: "https://gitlab.com/group/sub/project",
        },
      ],
      [
        "https://bitbucket.org/atlassian/python-bitbucket/src/main/README.md",
        {
          host: "bitbucket.org",
          path: "atlassian/python-bitbucket",
          url: "https://bitbucket.org/atlassian/python-bitbucket",
        },
      ],
      [
        "https://dev.azure.com/org/project/_git/web.git",
        {
          host: "dev.azure.com",
          path: "org/project/_git/web.git",
          url: "https://dev.azure.com/org/project/_git/web.git",
        },
      ],
      ...(
        [
          "https://cursor.com/codebase/acme/app",
          "https://cursor.com/codebase/acme/app/tree/main",
          "https://cursor.com/codebase/acme/app/pull/42",
          "https://cursor.com/codebase/acme/app/commit/0123456",
          "https://cursor.com/codebase/acme/app/commit/0123456789abcdef0123456789abcdef01234567",
        ] as const
      ).map(
        (page) =>
          [
            page,
            {
              host: "origin.cursor.com",
              path: "acme/app",
              url: "https://origin.cursor.com/acme/app",
            },
          ] as const,
      ),
      ...(
        [
          "https://forgejo.example.com/a/b/src/branch/owner/repo/commit/0123456789abcdef0123456789abcdef01234567",
          "https://forgejo.example.com/a/b/src/branch/owner/repo/pulls/1",
        ] as const
      ).map((page) => [page, forgejoMounted] as const),
      [
        "https://gitlab.com/group/sub/project",
        {
          host: "gitlab.com",
          path: "group/sub/project",
          url: "https://gitlab.com/group/sub/project",
        },
      ],
      ["https://source.tanstack.com/@TanStack/router", tanstack],
      [
        "https://git.cafe/owner/repo",
        { host: "git.cafe", path: "owner/repo", url: "https://git.cafe/owner/repo" },
      ],
    ] as const) {
      const link = parse({ prompt: "x", repo });
      expect(link.ok && link.value.kind === "new" && link.value.repository).toEqual(repository);
    }
  });

  it("reads a pull request by GitHub short form or by any known host's URL", () => {
    const t3code = { repository: github("pingdotgg/t3code"), number: 42 };
    for (const [pr, pullRequest] of [
      ["pingdotgg/t3code/42", t3code],
      ["pingdotgg/t3code#42", t3code],
      ["https://github.com/pingdotgg/t3code/pull/42/files", t3code],
      [
        "https://bitbucket.org/atlassian/python-bitbucket/pull-requests/7/overview",
        {
          repository: {
            host: "bitbucket.org",
            path: "atlassian/python-bitbucket",
            url: "https://bitbucket.org/atlassian/python-bitbucket",
          },
          number: 7,
        },
      ],
      ["https://source.tanstack.com/TanStack/router/pull/42", { repository: tanstack, number: 42 }],
      [
        "https://forgejo.example.com/a/b/src/branch/owner/repo/pulls/1",
        { repository: forgejoMounted, number: 1 },
      ],
    ] as const) {
      const route =
        { "bitbucket.org": "pull-requests", "forgejo.example.com": "pulls" }[
          pullRequest.repository.host
        ] ?? "pull";
      const expected = {
        ...pullRequest,
        url: `${pullRequest.repository.url}/${route}/${pullRequest.number}`,
      };
      expect(parse({ pr })).toEqual({
        ok: true,
        value: { kind: "pull-request", pullRequest: expected, prompt: null },
      });
    }
  });

  it("gives the address Git can clone for a Bitbucket Data Center pull request", () => {
    const link = parse({
      pr: "https://bitbucket.example.test/projects/WEB/repos/shop/pull-requests/42",
    });
    expect(
      link.ok && link.value.kind === "pull-request" && link.value.pullRequest.repository.url,
    ).toBe("https://bitbucket.example.test/scm/WEB/shop.git");
  });

  it("refuses repositories and pull requests it cannot read", () => {
    for (const repo of ["../etc", "https://example.test/a/b", "file:///etc/passwd", "a"]) {
      expect(parse({ prompt: "x", repo }).ok).toBe(false);
    }
    // Pages that are not a repository, and Bitbucket Data Center routes no definition reads.
    for (const repo of [
      "https://github.com/a/b/issues/9",
      "https://gitlab.com/group/project/-/issues/9",
      "https://gitlab.com/groups/gitlab-org",
      "https://github.com/a/b/c",
      "https://bitbucket.org/ws/web/downloads/app.zip",
      "https://source.tanstack.com/@TanStack/router/settings",
      "https://git.cafe/owner/repo/settings",
      "https://git.cafe/owner/repo/commit/0123456",
      "https://git.cafe/owner/repo/commit/0123456/files",
      "https://source.tanstack.com/@TanStack/router.private",
      "https://bitbucket.example.test/projects/PROJ/repos/web/browse",
      "https://bitbucket.example.test/scm/proj/web.git",
    ]) {
      expect(parse({ prompt: "x", repo }).ok, repo).toBe(false);
    }
    for (const pr of ["a/b", "https://example.test/a/b/pull/1", "https://github.com/a/b/pull/0"]) {
      expect(parse({ pr }).ok).toBe(false);
    }
  });
});

const identity = (canonicalKey: string, origin?: string): RepositoryIdentity => ({
  canonicalKey,
  locator: { source: "git-remote", remoteName: "origin", remoteUrl: `https://${canonicalKey}` },
  ...(origin ? { origin: { canonicalKey: origin } } : {}),
});

describe("findPromptLinkProjects", () => {
  it("keeps exact matches in order, never a fork of the repository or an archived project", () => {
    const projects = [
      {
        id: "fork",
        repositoryIdentity: identity("github.com/pingdotgg/t3code", "github.com/me/t3code"),
      },
      { id: "none", repositoryIdentity: null },
      {
        id: "archived",
        archivedAt: "2026-12-01T00:00:00.000Z",
        repositoryIdentity: identity("github.com/pingdotgg/t3code"),
      },
      { id: "recent", repositoryIdentity: identity("github.com/PingDotGG/T3Code") },
      { id: "older", repositoryIdentity: identity("github.com/pingdotgg/t3code") },
    ];
    const ids = (path: string) =>
      findPromptLinkProjects(projects, github(path)).map((project) => project.id);
    expect(ids("pingdotgg/t3code")).toEqual(["recent", "older"]);
    expect(ids("me/t3code")).toEqual(["fork"]);
    expect(ids("gitlab/x")).toEqual([]);

    expect(
      findPromptLinkProjects(
        [
          {
            id: "archived-only",
            archivedAt: "2026-12-01T00:00:00.000Z",
            repositoryIdentity: identity("github.com/pingdotgg/t3code"),
          },
        ],
        github("pingdotgg/t3code"),
      ),
    ).toEqual([]);
  });

  it("reopens a copied link in the SSH checkout of a forge served below a path", () => {
    const key = "forgejo.example.com/owner/repo";
    const checkout = (webUrl: string, origin?: RepositoryIdentity["origin"]) => ({
      repositoryIdentity: { ...identity(key), webUrl, ...(origin ? { origin } : {}) },
    });
    const git = "https://forgejo.example.com/git/owner/repo";
    const own = checkout(git);
    const fork = checkout(git, {
      canonicalKey: "forgejo.example.com/me/repo",
      remoteUrl: "git@forgejo.example.com:me/repo.git",
    });
    const httpsFork = checkout(git, {
      canonicalKey: "forgejo.example.com/git/you/repo",
      remoteUrl: "https://forgejo.example.com/git/you/repo.git",
    });
    // Another service at the root of the same host.
    const rootFork = checkout(git, {
      canonicalKey: "forgejo.example.com/me/repo",
      remoteUrl: "https://forgejo.example.com/me/repo.git",
    });
    const nested = checkout(forgejoMounted.url);
    const projects = [rootFork, fork, httpsFork, nested, own];
    for (const [project, url, matches = [project]] of [
      [own, git],
      [fork, "https://forgejo.example.com/git/me/repo"],
      [httpsFork, "https://forgejo.example.com/git/you/repo"],
      [nested, forgejoMounted.url],
      // An SSH remote cannot tell the two services apart, so its checkout matches here too.
      [rootFork, "https://forgejo.example.com/me/repo", [rootFork, fork]],
    ] as const) {
      const repository = promptLinkRepositoryOf(project.repositoryIdentity);
      const link = parseNewThreadLink(
        new URL(buildNewThreadLink({ prompt: "Review", repository })).search,
      );
      const linked = link.ok && link.value.kind === "new" ? link.value.repository : null;
      expect(linked?.url).toBe(url);
      expect(linked && findPromptLinkProjects(projects, linked)).toEqual(matches);
    }
  });

  it("opens a mounted Forgejo link in an SSH checkout whose server path is unknown", () => {
    const ssh = (host: string, webUrl?: string) => ({
      repositoryIdentity: {
        ...identity(`${host}/team/app`),
        locator: {
          source: "git-remote" as const,
          remoteName: "origin",
          remoteUrl: `git@${host}:team/app.git`,
        },
        ...(webUrl ? { webUrl } : {}),
      },
    });
    const link = (host: string, path: string) => ({ host, path, url: `https://${host}/${path}` });
    const forgejo = link("forgejo.example.com", "git/team/app");
    const unknown = ssh(forgejo.host);
    const known = ssh(forgejo.host, forgejo.url);
    const elsewhere = ssh(forgejo.host, `https://${forgejo.host}/other/team/app`);
    const https = { repositoryIdentity: identity("forgejo.example.com/team/app") };
    expect(findPromptLinkProjects([elsewhere, https, unknown], forgejo)).toEqual([unknown]);
    expect(findPromptLinkProjects([unknown, known], forgejo)).toEqual([known]);

    const gitlab = link("gitlab.com", "group/team/app");
    expect(findPromptLinkProjects([ssh(gitlab.host)], gitlab)).toEqual([]);
  });

  it("matches a Bitbucket checkout cloned over its SSH host", () => {
    const projects = [
      { id: "ssh", repositoryIdentity: identity("altssh.bitbucket.org/acme/web") },
      { id: "github", repositoryIdentity: identity("github.com/acme/web") },
    ];
    const repository = {
      host: "bitbucket.org",
      path: "Acme/Web",
      url: "https://bitbucket.org/Acme/Web",
    };
    expect(findPromptLinkProjects(projects, repository).map((project) => project.id)).toEqual([
      "ssh",
    ]);
  });
});

describe("findPromptLinkPullRequestThread", () => {
  it("takes the newest open linked thread, never a side chat that inherited the link", () => {
    const link: ThreadPullRequestLink = {
      host: "github.com",
      repository: "acme/web",
      number: 7,
      url: "https://github.com/acme/web/pull/7",
      source: "manual",
      linkedAt: "2026-01-01T00:00:00.000Z",
      snapshot: null,
      stack: null,
    };
    const thread = (id: string, updatedAt: string, sideChat?: boolean) => ({
      id,
      updatedAt,
      pullRequests: [link],
      ...(sideChat === undefined ? {} : { lineage: { sideChat } }),
    });
    const found = findPromptLinkPullRequestThread(
      [
        thread("old", "2026-01-01T00:00:00.000Z"),
        thread("parent", "2026-01-02T00:00:00.000Z", false),
        thread("side-chat", "2026-01-03T00:00:00.000Z", true),
        {
          ...thread("archived", "2026-01-04T00:00:00.000Z"),
          archivedAt: "2026-01-04T00:00:00.000Z",
        },
      ],
      { repository: github("acme/web"), number: 7, url: "https://github.com/acme/web/pull/7" },
    );
    expect(found?.id).toBe("parent");
  });

  it("matches a pull request on a non-default port only to links on that port", () => {
    const thread = (id: string, updatedAt: string, origin: string) => ({
      id,
      updatedAt,
      pullRequests: [
        {
          host: "forgejo.example.com",
          repository: "owner/repo",
          number: 1,
          url: `${origin}/owner/repo/pulls/1`,
          source: "manual",
          linkedAt: "2026-01-01T00:00:00.000Z",
          snapshot: null,
          stack: null,
        } satisfies ThreadPullRequestLink,
      ],
    });
    const parsed = parseNewThreadLink(
      new URLSearchParams({ pr: "https://forgejo.example.com:3000/owner/repo/pulls/1" }).toString(),
    );
    if (!parsed.ok || parsed.value.kind !== "pull-request") throw new Error("unparsed link");
    const found = findPromptLinkPullRequestThread(
      [
        thread("port-3000", "2026-01-01T00:00:00.000Z", "https://forgejo.example.com:3000"),
        thread("port-3001", "2026-01-02T00:00:00.000Z", "https://forgejo.example.com:3001"),
        thread("default-port", "2026-01-03T00:00:00.000Z", "https://forgejo.example.com"),
      ],
      parsed.value.pullRequest,
    );
    expect(found?.id).toBe("port-3000");
  });
});

describe("resolvePromptLinkModelSelection", () => {
  const provider = (
    instanceId: string,
    driver: string,
    status: "ready" | "warning" | "error" | "disabled" = "ready",
    models: ReadonlyArray<{
      readonly slug: string;
      readonly name: string;
      readonly aliases?: ReadonlyArray<string>;
      readonly isDefault?: boolean;
    }> = [
      { slug: "small", name: "Small" },
      { slug: "big", name: "Big", aliases: ["opus"], isDefault: true },
    ],
  ) => ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    status,
    models,
  });

  it("maps the requested provider and model onto a usable instance", () => {
    const providers = [provider("broken", "claudeAgent", "error"), provider("work", "claudeAgent")];
    expect(
      resolvePromptLinkModelSelection(providers, { provider: "claude", model: "small" }),
    ).toEqual({
      selection: { instanceId: "work", model: "small" },
      exact: true,
    });
    expect(
      resolvePromptLinkModelSelection(providers, { provider: "claudeagent", model: "opus" }),
    ).toEqual({
      selection: { instanceId: "work", model: "big" },
      exact: true,
    });
  });

  it("uses the instance default for an unknown model, and nothing for a missing provider", () => {
    const providers = [provider("codex", "codex")];
    expect(
      resolvePromptLinkModelSelection(providers, { provider: "codex", model: "nope" }),
    ).toEqual({
      selection: { instanceId: "codex", model: "big" },
      exact: false,
    });
    expect(
      resolvePromptLinkModelSelection(providers, { provider: "cursor", model: null }),
    ).toBeNull();
  });
});
