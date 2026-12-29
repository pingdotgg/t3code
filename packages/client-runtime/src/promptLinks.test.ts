import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentProject } from "./state/models.ts";

import {
  findPromptLinkProjects,
  findPromptLinkPullRequestThread,
  parseNewThreadLink,
  promptLinkCloneMustStay,
  promptLinkProjectMustStay,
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

describe("a repository on one of several web ports of a hostname", () => {
  const key = "forgejo.example.com/team/app";
  const checkout = (
    id: string,
    remoteUrl: string,
    rest: Partial<RepositoryIdentity> = {},
  ): { readonly id: string; readonly repositoryIdentity: RepositoryIdentity } => ({
    id,
    repositoryIdentity: {
      canonicalKey: key,
      locator: { source: "git-remote", remoteName: "origin", remoteUrl },
      ...rest,
    },
  });
  const ssh = "ssh://git@forgejo.example.com:2222/team/app.git";
  const on3001 = checkout("3001", "https://forgejo.example.com:3001/team/app.git");
  const on3000 = checkout("3000", "http://forgejo.example.com:3000/team/app.git");
  const onDefault = checkout("default", "https://forgejo.example.com/team/app.git");
  const overSsh = checkout("ssh", ssh);
  const sshOn3001 = checkout("ssh-3001", ssh, {
    webUrl: "https://forgejo.example.com:3001/team/app",
  });
  // The link names the fork's origin, whatever port the upstream it reads pull requests from has.
  const forkOn3000 = checkout("fork-3000", "https://forgejo.example.com:3001/upstream/app.git", {
    canonicalKey: "forgejo.example.com/upstream/app",
    webUrl: "https://forgejo.example.com:3001/upstream/app",
    origin: { canonicalKey: key, remoteUrl: "https://forgejo.example.com:3000/team/app.git" },
  });
  const all = [on3001, on3000, onDefault, overSsh, sshOn3001, forkOn3000];
  const link = (host: string) => ({
    host: "forgejo.example.com",
    path: "team/app",
    url: `https://${host}/team/app`,
  });
  const ids = (projects: typeof all, host: string) =>
    findPromptLinkProjects(projects, link(host)).map((project) => project.id);

  it("opens only a checkout on the link's port, or one whose web port is unknown", () => {
    expect(ids(all, "forgejo.example.com:3000")).toEqual(["3000", "ssh", "fork-3000"]);
    expect(ids(all, "forgejo.example.com:3001")).toEqual(["3001", "ssh", "ssh-3001"]);
    expect(ids(all, "forgejo.example.com")).toEqual(["default", "ssh"]);
    expect(ids(all, "forgejo.example.com:8443")).toEqual(["ssh"]);
  });

  it("never opens another port's checkout for a link that names a port or could mean two", () => {
    expect(ids([on3001], "forgejo.example.com:3000")).toEqual([]);
    expect(ids([on3001, on3000], "forgejo.example.com:443")).toEqual([]);
    expect(ids([on3001, on3000], "forgejo.example.com")).toEqual([]);
  });

  it("opens a link without a port, as an SSH checkout copies it, on the one port there is", () => {
    expect(promptLinkRepositoryOf(overSsh.repositoryIdentity)?.url).toBe(
      link(key.split("/")[0]!).url,
    );
    expect(ids([on3001, sshOn3001], "forgejo.example.com")).toEqual(["3001", "ssh-3001"]);
    expect(ids([on3001, onDefault], "forgejo.example.com")).toEqual(["default"]);
  });

  it("reads the port of the origin a checkout keeps beside an upstream on another port", () => {
    const beside = checkout("origin-3000", "https://forgejo.example.com:3001/team/app.git", {
      origin: { canonicalKey: key, remoteUrl: "https://forgejo.example.com:3000/team/app.git" },
    });
    expect(ids([beside], "forgejo.example.com:3000")).toEqual(["origin-3000"]);
    expect(ids([beside], "forgejo.example.com:3001")).toEqual([]);
    expect(promptLinkRepositoryOf(beside.repositoryIdentity)?.url).toBe(
      "https://forgejo.example.com:3000/team/app",
    );
  });

  it("keeps a clone's thread on its machine while another port's checkout shares its key", () => {
    const linked = link("forgejo.example.com:3000");
    expect(promptLinkCloneMustStay([on3001], linked)).toBe(true);
    expect(promptLinkCloneMustStay([on3000, overSsh], linked)).toBe(false);
    expect(
      promptLinkCloneMustStay([{ ...on3001, archivedAt: "2026-12-01T00:00:00.000Z" }], linked),
    ).toBe(false);
  });

  it("keeps the thread on its machine only when routing could reach another port's checkout", () => {
    const at = (machine: string, source: typeof on3000, folder = ""): EnvironmentProject => ({
      environmentId: EnvironmentId.make(machine),
      id: ProjectId.make(`${machine}${folder}`),
      title: machine,
      workspaceRoot: `/work/app${folder}`,
      repositoryIdentity: { ...source.repositoryIdentity, rootPath: "/work/app" },
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-07-01T00:00:00.000Z",
      updatedAt: "2026-07-01T00:00:00.000Z",
    });
    const a = at("a", on3000);
    const b = at("b", on3000);
    const mustStay = (
      others: ReadonlyArray<EnvironmentProject>,
      mode: "repository" | "repository_path" = "repository",
    ) =>
      promptLinkProjectMustStay(a, [a, b, ...others], link("forgejo.example.com:3000"), {
        sidebarProjectGroupingMode: mode,
        sidebarProjectGroupingOverrides: {},
      });

    expect(mustStay([])).toBe(false);
    expect(mustStay([at("c", overSsh)])).toBe(false);
    expect(mustStay([at("c", on3001)])).toBe(true);
    expect(mustStay([at("c", on3001, "/web")])).toBe(true);
    // Grouped by path, the other port's folder is another project, so the machines keep balancing.
    expect(mustStay([at("c", on3001, "/web")], "repository_path")).toBe(false);
    expect(mustStay([at("c", on3001)], "repository_path")).toBe(true);
    // Opened by a link without a port, the thread's own port is the one to stay on.
    const portless = { ...link("forgejo.example.com") };
    const settings = {
      sidebarProjectGroupingMode: "repository" as const,
      sidebarProjectGroupingOverrides: {},
    };
    expect(promptLinkProjectMustStay(a, [a, b], portless, settings)).toBe(false);
    expect(promptLinkProjectMustStay(a, [a, b, at("c", onDefault)], portless, settings)).toBe(true);
  });

  it("copies a link that names the checkout's own port", () => {
    expect(promptLinkRepositoryOf(on3000.repositoryIdentity)?.url).toBe(
      "https://forgejo.example.com:3000/team/app",
    );
    expect(promptLinkRepositoryOf(forkOn3000.repositoryIdentity)?.url).toBe(
      "https://forgejo.example.com:3000/team/app",
    );
    expect(promptLinkRepositoryOf(sshOn3001.repositoryIdentity)?.url).toBe(
      "https://forgejo.example.com:3001/team/app",
    );
    for (const { repositoryIdentity } of [onDefault, overSsh]) {
      expect(promptLinkRepositoryOf(repositoryIdentity)?.url).toBe(
        "https://forgejo.example.com/team/app",
      );
    }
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
