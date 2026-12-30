import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { buildNewThreadLink } from "@t3tools/shared/promptLinks";
import { AuthOrchestrationOperateScope, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Option from "effect/Option";
import { mSource } from "gt-i18n";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "./connection/model.ts";
import {
  EMPTY_SHELL_STATE,
  ShellSyncError,
  type EnvironmentShellState,
} from "./state/environmentShells.ts";
import { v2Project, v2ShellSnapshot } from "./state/orchestrationV2TestFixtures.ts";
import { openProjectDraftLink, parseProjectDraftLink } from "./projectDraftLink.ts";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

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

describe("targeted draft links", () => {
  const target = "environmentId=env-1&projectId=project-1";
  const search = target + "&prompt=Review%20the%20failed%20job%0ARead%20only.";

  it("decodes once and accepts only a project and a sanitized prompt", () => {
    const parsed = parseProjectDraftLink(
      target +
        "&prompt=One%0D%0ATwo%20%2B%20%26%20%250A%E2%80%8B&repo=a/b&pr=a/b/1&draftId=old&branch=other&worktreePath=/elsewhere&provider=other&model=other&runtimeMode=full-access&send=1",
    );
    expect(parsed).toEqual({
      ok: true,
      value: {
        target: { environmentId: "env-1", projectId: "project-1" },
        prompt: { text: "One\nTwo + & %0A", hiddenCharacters: 1 },
      },
    });
    expect(parseProjectDraftLink(target)).toMatchObject({ ok: true, value: { prompt: null } });
    expect(parseProjectDraftLink(target + "&prompt=" + "x".repeat(8000)).ok).toBe(true);
    for (const invalid of [
      "prompt=hi",
      "environmentId=env-1&prompt=hi",
      "projectId=project-1&prompt=hi",
      "environmentId=+&projectId=p&prompt=hi",
      "environmentId=e&projectId=&prompt=hi",
      search + "&environmentId=env-2",
      search + "&projectId=p",
      search + "&prompt=again",
      target + "&prompt=+",
      target + "&prompt=%E2%80%8B",
      target + "&prompt=" + "x".repeat(8001),
    ])
      expect(parseProjectDraftLink(invalid).ok).toBe(false);
  });

  function machines() {
    const registry = AtomRegistry.make();
    onTestFinished(() => registry.dispose());
    const requested = EnvironmentId.make("env-1");
    const other = EnvironmentId.make("env-2");
    const entries = new Map(
      [other, requested].map((environmentId) => [
        environmentId,
        {
          target: new PrimaryConnectionTarget({
            environmentId,
            label: environmentId,
            httpBaseUrl: `https://${environmentId}.example.test`,
            wsBaseUrl: `wss://${environmentId}.example.test`,
          }),
          profile: Option.none(),
          enabled: true,
        },
      ]),
    );
    const catalogValueAtom = Atom.make({ isReady: true, entries });
    const stateAtom = Atom.family((_id: EnvironmentId) =>
      Atom.make(
        AsyncResult.success<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected",
        }),
      ),
    );
    const snapshot = (id: EnvironmentId) => ({
      ...v2ShellSnapshot,
      projects: [
        {
          ...v2Project,
          id: ProjectId.make("project-1"),
          title: `Checkout on ${id}`,
          repositoryIdentity: identity("github.com/example/repo"),
        },
      ],
    });
    const stateValueAtom = Atom.family((id: EnvironmentId) =>
      Atom.make<EnvironmentShellState>({
        ...EMPTY_SHELL_STATE,
        status: "live",
        snapshot: Option.some(snapshot(id)),
      }),
    );
    const session = Atom.make<AuthSessionState | null>({
      authenticated: true,
      scopes: [AuthOrchestrationOperateScope],
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "t3_session",
      },
    });
    const readingShell = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    const open = vi.fn(() => done.resolve());
    const fail = vi.fn(() => done.resolve());
    const start = (query = search, waitForDrafts?: () => Promise<void>) =>
      openProjectDraftLink({
        registry,
        search: query,
        resolve: mSource,
        environmentCatalog: { catalogValueAtom, stateAtom },
        environmentShell: {
          stateValueAtom: (id) => {
            readingShell.resolve();
            return stateValueAtom(id);
          },
        },
        environmentSession: { sessionStateValueAtom: () => session },
        ...(waitForDrafts ? { waitForDrafts } : {}),
        open,
        fail,
      });
    const shell = stateValueAtom(requested);
    const live = registry.get(shell);
    return {
      start,
      registry,
      entries,
      catalogValueAtom,
      connection: stateAtom(requested),
      session,
      shell,
      live,
      open,
      fail,
      done: done.promise,
      readingShell: readingShell.promise,
    };
  }

  it.each(["warm", "cold"])(
    "opens once on a %s launch with the same repo and project ID on two machines",
    async (launch) => {
      const fixture = machines();
      const { registry, connection, shell, live, open } = fixture;
      if (launch === "cold") {
        registry.set(fixture.catalogValueAtom, { isReady: false, entries: new Map() });
        registry.set(
          connection,
          AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, phase: "connecting" }),
        );
        registry.set(shell, {
          ...live,
          status: "cached",
          error: Option.some(new ShellSyncError({ cause: new Error("Stream disconnected") })),
        });
      }
      fixture.start();
      if (launch === "cold") {
        registry.set(fixture.catalogValueAtom, { isReady: true, entries: fixture.entries });
        registry.set(
          connection,
          AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, phase: "connected" }),
        );
        await fixture.readingShell;
        expect(open).not.toHaveBeenCalled();
        registry.set(shell, live);
      }
      await fixture.done;
      registry.set(shell, { ...live, status: "synchronizing" });
      registry.set(shell, live);
      expect(fixture.fail).not.toHaveBeenCalled();
      expect(open).toHaveBeenCalledExactlyOnceWith(
        {
          target: { environmentId: "env-1", projectId: "project-1" },
          prompt: { text: "Review the failed job\nRead only.", hiddenCharacters: 0 },
        },
        "Checkout on env-1",
      );
    },
  );

  it.each(["unknown machine", "missing project", "offline", "denied"])(
    "never falls back for %s",
    async (reason) => {
      const { start, registry, connection, session, shell, live, open, fail, done } = machines();
      if (reason === "offline")
        registry.set(
          connection,
          AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, phase: "offline" }),
        );
      if (reason === "denied") registry.set(session, { ...registry.get(session)!, scopes: [] });
      if (reason === "missing project")
        registry.set(shell, {
          ...live,
          snapshot: Option.some({ ...v2ShellSnapshot, projects: [] }),
        });
      start(reason === "unknown machine" ? search.replace("env-1", "gone") : search);
      await done;
      expect(fail).toHaveBeenCalledWith(expect.stringContaining("reconnect"));
      expect(open).not.toHaveBeenCalled();
    },
  );

  it("leaves drafts alone when disk hydration fails", async () => {
    const { start, open, fail, done } = machines();
    start(search, () => Promise.reject(new Error("Unreadable drafts")));
    await done;
    expect(open).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledWith(expect.stringContaining("Drafts could not be loaded"));
  });

  it("drops a superseded link while drafts hydrate", async () => {
    const { start, open, done } = machines();
    const load = Promise.withResolvers<void>();
    const cancel = start(search, () => load.promise);
    cancel();
    load.resolve();
    start(target + "&prompt=Second");
    await done;
    expect(open).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ prompt: { text: "Second", hiddenCharacters: 0 } }),
      "Checkout on env-1",
    );
  });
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
