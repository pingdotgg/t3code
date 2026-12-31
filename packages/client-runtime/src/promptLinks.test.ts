import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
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

  describe("on a self-hosted hostname that does not name its host", () => {
    const url = "https://git.example.com/acme/web";
    const repo = { prompt: "Review", repo: url };
    const pr = { pr: `${url}/pulls/7` };
    const forgejo = (canonicalKey: string, remoteUrl: string, webUrl: string) => ({
      repositoryIdentity: {
        canonicalKey,
        locator: { source: "git-remote", remoteName: "origin", remoteUrl },
        provider: SourceControlProviderKind.make("forgejo"),
        webUrl,
      } satisfies RepositoryIdentity,
    });
    const https = forgejo("git.example.com/acme/web", `${url}.git`, url);
    const read = (
      params: Record<string, string>,
      options: Parameters<typeof parseNewThreadLink>[2],
    ) => {
      const link = parseNewThreadLink(new URLSearchParams(params).toString(), undefined, options);
      if (!link.ok) return null;
      return link.value.kind === "new" ? link.value.repository : link.value.pullRequest.repository;
    };

    it("opens the project whose checkout vouches for the host, and refuses without one", () => {
      const alias = forgejo("ssh.example.com/acme/web", "git@ssh.example.com:acme/web.git", url);
      const repository = { host: "git.example.com", path: "acme/web", url };
      for (const project of [https, alias]) {
        for (const params of [repo, pr, { ...repo, repo: `${url}/src/branch/main` }]) {
          expect(read(params, { projects: [project] })).toEqual(repository);
        }
        expect(findPromptLinkProjects([project], repository)).toEqual([project]);
        expect(promptLinkRepositoryOf(project.repositoryIdentity)).toEqual(repository);
      }
      expect(read({ ...repo, repo: `${url}/issues/7` }, { projects: [https] })).toBeNull();
      const elsewhere = forgejo("git.example.org/acme/web", "https://git.example.org/acme/web", "");
      for (const params of [repo, pr]) {
        expect(read(params, { projects: [elsewhere] })).toBeNull();
        expect(read(params, { anyHost: true })).toEqual(repository);
      }
    });

    it("copies the web port, and opens only a checkout of the server on it", () => {
      const ported = "https://git.example.com:3000/acme/web";
      const key = "git.example.com/acme/web";
      const ssh = "git@git.example.com:acme/web.git";
      const standard = [https, forgejo(key, ssh, url)];
      for (const project of [forgejo(key, `${ported}.git`, ported), forgejo(key, ssh, ported)]) {
        const copied = promptLinkRepositoryOf(project.repositoryIdentity);
        expect(copied?.url).toBe(ported);
        expect(findPromptLinkProjects([...standard, project], copied!)).toEqual([project]);
      }
      const upstream = "https://git.example.com:4000/team/web";
      const base = forgejo("git.example.com/team/web", `${upstream}.git`, upstream);
      const origin = { canonicalKey: key, remoteUrl: ssh };
      const fork = { repositoryIdentity: { ...base.repositoryIdentity, origin } };
      const linked = { host: "git.example.com", path: "acme/web", url: ported };
      expect(findPromptLinkProjects([fork], linked)).toEqual([fork]);
    });

    it("takes the host's kind from the server on the link's port", () => {
      const key = "git.example.com/acme/web";
      const other = "https://git.example.com:3000/acme/web";
      const ported = forgejo(key, `${other}.git`, other);
      for (const origin of ["https://git.example.com:4000", "https://git.example.com"]) {
        const app = `${origin}/group/app`;
        const gitlab = {
          repositoryIdentity: {
            canonicalKey: "git.example.com/group/app",
            locator: { source: "git-remote", remoteName: "origin", remoteUrl: `${app}.git` },
            provider: SourceControlProviderKind.make("gitlab"),
          } satisfies RepositoryIdentity,
        };
        const page = { ...repo, repo: `${app}/-/tree/main` };
        expect(read(page, { projects: [ported, gitlab] })?.url).toBe(app);
      }
      const unused = { ...repo, repo: "https://git.example.com:4000/acme/web" };
      expect(read(unused, { projects: [ported] })).toBeNull();
    });

    it("opens an SSH checkout of a server mounted below a path that another project vouches for", () => {
      const mounted = "https://git.example.com/git/acme";
      const other = forgejo("git.example.com/git/acme/api", `${mounted}/api.git`, `${mounted}/api`);
      const remoteUrl = "git@git.example.com:acme/web.git";
      const ssh = {
        repositoryIdentity: {
          canonicalKey: "git.example.com/acme/web",
          locator: { source: "git-remote", remoteName: "origin", remoteUrl },
        } satisfies RepositoryIdentity,
      };
      const provider = SourceControlProviderKind.make("gitlab");
      const gitlab = { repositoryIdentity: { ...ssh.repositoryIdentity, provider } };
      const fork = {
        repositoryIdentity: {
          canonicalKey: "github.com/upstream/web",
          locator: {
            source: "git-remote",
            remoteName: "upstream",
            remoteUrl: "https://github.com/upstream/web.git",
          },
          provider: SourceControlProviderKind.make("github"),
          origin: { canonicalKey: "git.example.com/acme/web", remoteUrl },
        } satisfies RepositoryIdentity,
      };
      const projects = [other, gitlab, ssh, fork];
      const repository = read({ ...repo, repo: `${mounted}/web` }, { projects });
      expect(findPromptLinkProjects(projects, repository!)).toEqual([ssh, fork]);
    });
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

  describe("on a Forgejo server mounted below /git", () => {
    const host = "forgejo.example.com";
    const ssh = (path: string) => `git@${host}:${path}.git`;
    const https = (path: string) => `https://${host}/git/${path}.git`;
    // What the server reports for a checkout: `upstream` is the primary remote when there is one,
    // and only a logged-in machine knows the web URL.
    const checkout = (input: {
      readonly origin: string;
      readonly upstream?: string;
      readonly login?: boolean;
    }) => {
      const keyOf = (remoteUrl: string) =>
        remoteUrl.replace(/^git@([^:]+):/u, "$1/").replace(/^https:\/\/|\.git$/gu, "");
      const primary = input.upstream ?? input.origin;
      const repositoryIdentity: RepositoryIdentity = {
        canonicalKey: keyOf(primary),
        locator: {
          source: "git-remote",
          remoteName: input.upstream ? "upstream" : "origin",
          remoteUrl: primary,
        },
        ...(input.login === false
          ? {}
          : { webUrl: `https://${host}/git/${keyOf(primary).split("/").slice(-2).join("/")}` }),
        ...(input.upstream
          ? { origin: { canonicalKey: keyOf(input.origin), remoteUrl: input.origin } }
          : {}),
      };
      return { repositoryIdentity };
    };
    const copied = (sender: { readonly repositoryIdentity: RepositoryIdentity }) => {
      const repository = promptLinkRepositoryOf(sender.repositoryIdentity);
      const link = parseNewThreadLink(
        new URL(buildNewThreadLink({ prompt: "Review", repository })).search,
      );
      if (!link.ok || link.value.kind !== "new" || link.value.repository === null) {
        throw new Error("the copied link names no repository");
      }
      return link.value.repository;
    };

    it("copies the server path and opens the same repository however each side cloned it", () => {
      const own = [
        checkout({ origin: ssh("me/app") }),
        checkout({ origin: https("me/app") }),
        checkout({ origin: ssh("me/app"), upstream: ssh("team/app") }),
        checkout({ origin: ssh("me/app"), upstream: https("team/app") }),
        checkout({ origin: https("me/app"), upstream: ssh("team/app") }),
      ];
      const others = [
        checkout({ origin: ssh("team/app") }),
        checkout({ origin: https("team/app") }),
        checkout({ origin: ssh("you/app"), upstream: https("team/app") }),
      ];
      for (const sender of own) {
        expect(copied(sender).url).toBe(`https://${host}/git/me/app`);
        for (const recipient of own) {
          expect(findPromptLinkProjects([...others, recipient], copied(sender))).toEqual([
            recipient,
          ]);
        }
      }
    });

    it("keeps the server's port, and the link it copied before when no server path is known", () => {
      const ported = checkout({ origin: ssh("me/app") });
      ported.repositoryIdentity = {
        ...ported.repositoryIdentity,
        webUrl: `https://${host}:3000/git/me/app`,
      };
      expect(copied(ported).url).toBe(`https://${host}:3000/git/me/app`);
      const standard = checkout({ origin: ssh("me/app") });
      const overHttps = checkout({ origin: https("me/app") });
      expect(findPromptLinkProjects([standard, ported], copied(ported))).toEqual([ported]);
      expect(findPromptLinkProjects([ported, standard], copied(standard))).toEqual([standard]);
      expect(findPromptLinkProjects([ported, overHttps], copied(standard))).toEqual([overHttps]);
      expect(findPromptLinkProjects([overHttps, ported], copied(ported))).toEqual([ported]);
      const portedOverHttps = {
        repositoryIdentity: {
          ...overHttps.repositoryIdentity,
          locator: {
            ...overHttps.repositoryIdentity.locator,
            remoteUrl: `https://${host}:3000/git/me/app.git`,
          },
          webUrl: `https://${host}:3000/git/me/app`,
        },
      };
      expect(findPromptLinkProjects([overHttps, portedOverHttps], copied(ported))).toEqual([
        portedOverHttps,
      ]);
      // A link without a port may come from a key, which has none.
      expect(findPromptLinkProjects([portedOverHttps], copied(overHttps))).toEqual([
        portedOverHttps,
      ]);
      expect(copied(checkout({ origin: ssh("me/app"), login: false })).url).toBe(
        `https://${host}/me/app`,
      );
    });

    it("opens an SSH checkout that does not know the server path, unless one that does matches", () => {
      const link = copied(checkout({ origin: ssh("me/app") }));
      const unknown = checkout({ origin: ssh("me/app"), login: false });
      const elsewhere = checkout({ origin: ssh("me/app") });
      elsewhere.repositoryIdentity = {
        ...elsewhere.repositoryIdentity,
        webUrl: `https://${host}/other/me/app`,
      };
      const rootHttps = { repositoryIdentity: identity(`${host}/me/app`) };
      expect(findPromptLinkProjects([elsewhere, rootHttps, unknown], link)).toEqual([unknown]);
      const known = checkout({ origin: ssh("me/app") });
      expect(findPromptLinkProjects([unknown, known], link)).toEqual([known]);
      // The upstream's web URL, on another server, tells nothing of this server's path.
      const foreignUpstream = {
        repositoryIdentity: {
          ...identity("codeberg.org/team/app"),
          webUrl: "https://codeberg.org/team/app",
          origin: { canonicalKey: `${host}/me/app`, remoteUrl: ssh("me/app") },
        },
      };
      expect(findPromptLinkProjects([elsewhere, foreignUpstream], link)).toEqual([foreignUpstream]);

      const gitlab = {
        host: "gitlab.com",
        path: "group/me/app",
        url: "https://gitlab.com/group/me/app",
      };
      const subgroupSibling = {
        repositoryIdentity: {
          ...unknown.repositoryIdentity,
          canonicalKey: "gitlab.com/me/app",
          locator: {
            ...unknown.repositoryIdentity.locator,
            remoteUrl: "git@gitlab.com:me/app.git",
          },
        },
      };
      expect(findPromptLinkProjects([subgroupSibling], gitlab)).toEqual([]);
    });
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
