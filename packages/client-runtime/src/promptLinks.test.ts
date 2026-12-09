import type { RepositoryIdentity } from "@t2code/contracts/environment";
import { ProviderDriverKind, ProviderInstanceId } from "@t2code/contracts/providerInstance";
import type { ThreadPullRequestLink } from "@t2code/contracts/threadPullRequest";
import { EnvironmentId, ProjectId, ThreadId, type PullRequestLinkedThreadsResult } from "@t2code/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { findPromptLinkProjects, findPromptLinkPullRequestThread, parseNewThreadLink, pickPromptLinkPullRequestThread, resolvePromptLinkModelSelection } from "./promptLinks.ts";

const github = (path: string) => ({
  host: "github.com",
  path,
  url: `https://github.com/${path}`,
});

const identity = (canonicalKey: string, origin?: string): RepositoryIdentity => ({
  canonicalKey,
  locator: { source: "git-remote", remoteName: "origin", remoteUrl: `https://${canonicalKey}` },
  ...(origin ? { origin: { canonicalKey: origin } } : {}),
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
        "?prompt=Rate+me&repo=https://github.com/ashutoshpw/t2code.git&provider=Codex&model=gpt-5",
      ),
    ).toEqual({
      ok: true,
      value: {
        kind: "new",
        prompt: { text: "Rate me", hiddenCharacters: 0 },
        repository: github("ashutoshpw/t2code"),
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
    const t2code = { repository: github("ashutoshpw/t2code"), number: 42 };
    for (const [pr, pullRequest] of [
      ["ashutoshpw/t2code/42", t2code],
      ["ashutoshpw/t2code#42", t2code],
      ["https://github.com/ashutoshpw/t2code/pull/42/files", t2code],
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
      "https://bitbucket.org/ws/web/downloads",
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

describe("findPromptLinkProjects", () => {
  it("keeps exact matches in order, never a fork of the repository or an archived project", () => {
    const projects = [
      {
        id: "fork",
        repositoryIdentity: identity("github.com/ashutoshpw/t2code", "github.com/me/t2code"),
      },
      { id: "none", repositoryIdentity: null },
      { id: "recent", repositoryIdentity: identity("github.com/ashutoshpw/t2code") },
      { id: "older", repositoryIdentity: identity("github.com/ashutoshpw/t2code") },
    ];

    const ids = (owner: string, name: string) =>
      findPromptLinkProjects(projects, github(`${owner}/${name}`)).map((project) => project.id);
    expect(ids("ashutoshpw", "t2code")).toEqual(["recent", "older"]);
    expect(ids("me", "t2code")).toEqual(["fork"]);
    expect(ids("gitlab", "x")).toEqual([]);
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

  it("matches a checkout of the repository's GitCafe mirror", () => {
    const projects = [
      { id: "gitcafe", repositoryIdentity: identity("git.cafe/pingdotgg/t3code") },
      { id: "staging", repositoryIdentity: identity("staging.git.cafe/pingdotgg/t3code") },
      { id: "gitlab", repositoryIdentity: identity("gitlab.com/pingdotgg/t3code") },
    ];
    expect(
      findPromptLinkProjects(projects, github("pingdotgg/t3code")).map((project) => project.id),
    ).toEqual(["gitcafe", "staging"]);
  });
});

describe("findPromptLinkPullRequestThread", () => {
  it("takes the newest linked thread, never a side chat that inherited the link", () => {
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

describe("pickPromptLinkPullRequestThread", () => {
  it("takes the first open thread in order once every earlier lookup has answered", () => {
    const laptop = EnvironmentId.make("laptop");
    const server = EnvironmentId.make("server");
    const linked = (
      id: string,
      archivedAt: string | null = null,
    ): PullRequestLinkedThreadsResult => ({
      threads: [{ id: ThreadId.make(id), projectId: ProjectId.make("p"), title: id, archivedAt }],
    });
    const none: PullRequestLinkedThreadsResult = { threads: [] };
    const pick = (
      ...results: ReadonlyArray<AsyncResult.AsyncResult<PullRequestLinkedThreadsResult, unknown>>
    ) =>
      pickPromptLinkPullRequestThread(
        results.map((result, index) => ({ environmentId: index === 0 ? laptop : server, result })),
      );
    // A value shown while it refetches is not an answer yet.
    expect(pick(AsyncResult.success(none, { waiting: true }))).toBeUndefined();
    expect(pick(AsyncResult.success(none), AsyncResult.initial(true))).toBeUndefined();
    expect(pick(AsyncResult.initial(true), AsyncResult.success(linked("b")))).toBeUndefined();
    const laptopThread = { environmentId: laptop, id: ThreadId.make("a") };
    expect(pick(AsyncResult.success(linked("a")), AsyncResult.initial(true))).toEqual(laptopThread);
    expect(pick(AsyncResult.success(linked("a")), AsyncResult.success(linked("b")))).toEqual(
      laptopThread,
    );
    expect(pick(AsyncResult.success(none), AsyncResult.success(linked("old")))).toEqual({
      environmentId: server,
      id: ThreadId.make("old"),
    });
    expect(
      pick(
        AsyncResult.success(linked("archived", "2026-01-01T00:00:00.000Z")),
        AsyncResult.fail(1),
      ),
    ).toBeNull();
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

  it("checks other usable instances in ready-before-warning order for the requested model", () => {
    const providers = [
      provider("warn", "codex", "warning", [
        { slug: "work-only", name: "Work Only", isDefault: true },
        { slug: "warn-only", name: "Warn Only" },
      ]),
      provider("personal", "codex", "ready", [{ slug: "base", name: "Base", isDefault: true }]),
      provider("work", "codex", "ready", [
        { slug: "work-only", name: "Work Only", isDefault: true },
      ]),
      provider("broken", "codex", "error", [{ slug: "broken-only", name: "Broken Only" }]),
    ];

    expect(
      resolvePromptLinkModelSelection(providers, { provider: "codex", model: "work-only" }),
    ).toEqual({
      selection: { instanceId: "work", model: "work-only" },
      exact: true,
    });
    expect(
      resolvePromptLinkModelSelection(providers, { provider: "codex", model: "warn-only" }),
    ).toEqual({
      selection: { instanceId: "warn", model: "warn-only" },
      exact: true,
    });
    expect(
      resolvePromptLinkModelSelection(providers, { provider: "codex", model: "broken-only" }),
    ).toEqual({
      selection: { instanceId: "personal", model: "base" },
      exact: false,
    });
  });
});
