import {
  SourceControlProviderKind,
  type SourceControlClientDefinition,
  type SourceControlProviderDiscoveryItem,
} from "@t3tools/contracts";
import {
  defineSourceControl,
  fromClientSourceControlDefinition,
  toClientSourceControlDefinition,
  UNKNOWN_SOURCE_CONTROL_CLIENT,
} from "@t3tools/source-control-core/shared/definition";
import * as Option from "effect/Option";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  appSignInTargetForRemote,
  getSourceControlClientsRevision,
  removeEnvironmentSourceControlPlugins,
  sourceControlClients,
  sourceControlClientsForEnvironment,
  sourceControlProviderSummary,
  subscribeSourceControlClients,
  syncEnvironmentSourceControlPlugins,
} from "./sourceControlClients.ts";

const parse = (url: string) => {
  const parsed = sourceControlClients.parseChangeRequestUrl(url);
  if (parsed === null) return null;
  const { repositoryUrl: _repositoryUrl, ...link } = parsed.link;
  return link;
};
const kindOf = (url: string) => sourceControlClients.parseChangeRequestUrl(url)?.definition.kind;

describe("sourceControlClients.parseChangeRequestUrl", () => {
  it("reads a GitHub pull request, lower-casing the repository", () => {
    expect(parse("https://github.com/T3Tools/T3Code/pull/123")).toEqual({
      host: "github.com",
      repository: "t3tools/t3code",
      number: 123,
    });
  });

  it("reads a GitCafe pull request at its canonical /pull/ path and the older /pulls/ path", () => {
    for (const path of ["pull", "pulls"]) {
      const url = `https://git.cafe/PingDotGG/T3Code/${path}/23897`;
      expect(parse(url), path).toEqual({
        host: "git.cafe",
        repository: "pingdotgg/t3code",
        number: 23897,
      });
      expect(kindOf(url), path).toBe("gitcafe");
    }
    expect(parse("https://staging.git.cafe/team/repo/pull/7/files")).toEqual({
      host: "staging.git.cafe",
      repository: "team/repo",
      number: 7,
    });
  });

  it("reads a Cursor Origin pull request under Origin's git host, not as GitHub's /pull/", () => {
    for (const url of [
      "https://cursor.com/codebase/Acme.Team/Web-App/pull/42",
      "http://www.cursor.com/codebase/Acme.Team/Web-App/pull/42/files?w=1#diff",
    ]) {
      expect(parse(url), url).toEqual({
        host: "origin.cursor.com",
        repository: "acme.team/web-app",
        number: 42,
      });
      expect(kindOf(url), url).toBe("cursor-origin");
    }
    expect(
      sourceControlClients.parseChangeRequestUrl("https://cursor.com/codebase/acme/web/pull/42")
        ?.link.repositoryUrl,
    ).toBe("https://cursor.com/codebase/acme/web");
    expect(parse("https://cursor.com/codebase/acme/web")).toBeNull();
    expect(kindOf("https://www.cursor.com/updates/pull/42")).toBeUndefined();
    expect(kindOf("https://github.com/acme/web/pull/42")).toBe("github");
  });

  it("reads a GitHub pull request on any host, so GitHub Enterprise works on its own name", () => {
    expect(parse("https://code.github.example.com/acme/web/pull/42")).toEqual({
      host: "code.github.example.com",
      repository: "acme/web",
      number: 42,
    });
    expect(kindOf("https://scm.example.test/acme/web/pull/42")).toBe("github");
    expect(
      sourceControlClients.changeRequestUrlFromReferenceAutolink(
        "https://code.github.example.com/acme/web/issues/42",
      ),
    ).toBe("https://code.github.example.com/acme/web/pull/42");
  });

  it("reads a GitLab merge request on any host, nested groups and all", () => {
    expect(parse("https://gitlab.com/t3tools/platform/t3code/-/merge_requests/42")).toEqual({
      host: "gitlab.com",
      repository: "t3tools/platform/t3code",
      number: 42,
    });
    expect(parse("https://code.acme.test/team/project/-/merge_requests/9")).toEqual({
      host: "code.acme.test",
      repository: "team/project",
      number: 9,
    });
    const nested = "https://forge.example/acme/team/pull/123/-/merge_requests/7";
    expect(parse(nested)).toEqual({
      host: "forge.example",
      repository: "acme/team/pull/123",
      number: 7,
    });
    expect(kindOf(nested)).toBe("gitlab");
    expect(
      sourceControlClients.changeRequestUrlFromReferenceAutolink(
        "https://gitlab.com/team/apps/web/-/merge_requests/42",
      ),
    ).toBe("https://gitlab.com/team/apps/web/-/merge_requests/42");
  });

  it("reads Bitbucket and both Azure DevOps URL forms", () => {
    expect(parse("https://bitbucket.org/workspace/repo/pull-requests/5")).toEqual({
      host: "bitbucket.org",
      repository: "workspace/repo",
      number: 5,
    });
    expect(parse("https://dev.azure.com/acme/platform/_git/t3code/pullrequest/17")).toEqual({
      host: "dev.azure.com",
      repository: "acme/platform/_git/t3code",
      number: 17,
    });
    expect(parse("https://acme.visualstudio.com/platform/_git/t3code/pullrequest/17")).toEqual({
      host: "acme.visualstudio.com",
      repository: "platform/_git/t3code",
      number: 17,
    });
  });

  it("survives trailing segments, a trailing slash and a query string", () => {
    expect(parse("https://github.com/t3tools/t3code/pull/123/files?w=1")).toEqual({
      host: "github.com",
      repository: "t3tools/t3code",
      number: 123,
    });
    expect(parse("https://github.com/t3tools/t3code/pull/123/")).toEqual({
      host: "github.com",
      repository: "t3tools/t3code",
      number: 123,
    });
  });

  it("claims nothing it cannot be sure of", () => {
    for (const link of [
      "https://github.com/t3tools/t3code/issues/123",
      "https://git.cafe/pingdotgg/t3code/issues/23897",
      "https://git.cafe/pingdotgg/t3code/pull/abc",
      "https://git.cafe/pingdotgg/t3code",
      "https://github.com/t3tools/t3code/commit/0a1b2c3",
      "https://github.com/t3tools/t3code",
      "https://github.com/t3tools/t3code/pull/abc",
      "https://gitlab.com/t3tools/t3code/-/issues/12",
      "https://blog.example.test/2026/updates/archive/pull/3",
      "https://scm.example.test/tfs/Collection/Project/_git/Repo",
      "https://scm.example.test/tfs/Collection/Project/pullrequest/123",
      "https://scm.example.test/tfs/Collection/Project/_git/Repo/pullrequest/abc",
      "https://scm.example.test/tfs/Collection/Project/_git/Repo/pullrequest/0",
      "https://scm.example.test/tfs/Collection/Project/_git/Repo/pullrequest/9007199254740992",
      "ftp://scm.example.test/tfs/Collection/Project/_git/Repo/pullrequest/123",
      "javascript:alert(1)//github.com/t3tools/t3code/pull/1",
      "not a url",
    ]) {
      expect(parse(link), link).toBeNull();
    }
  });
});

describe("sourceControlClients.isSameChangeRequest", () => {
  const linked = "https://github.com/pingdotgg/t3code/pull/42";

  it("matches the same pull request whatever its case or trailing path", () => {
    expect(
      sourceControlClients.isSameChangeRequest(
        linked,
        "https://github.com/PingDotGG/T3Code/pull/42/files",
      ),
    ).toBe(true);
  });
});

describe("sourceControlClients.recognizeRemote", () => {
  it("reads a remote no host claims as an unknown host, and a local path as no host", () => {
    expect(
      sourceControlClients.recognizeRemote("https://self-hosted.example.test:8443/group/repo.git"),
    ).toEqual({
      kind: "unknown",
      name: "self-hosted.example.test:8443",
      baseUrl: "https://self-hosted.example.test:8443",
    });
    expect(sourceControlClients.recognizeRemote("git@github-work:owner/repo.git")).toEqual({
      kind: "unknown",
      name: "github-work",
      baseUrl: "https://github-work",
    });
    for (const local of ["/srv/git/repo.git", "C:/repos/project", "file:///srv/git/repo.git", ""]) {
      expect(sourceControlClients.recognizeRemote(local), local).toBeNull();
    }
  });
});

describe("sourceControlClients repository keys", () => {
  // Persisted as `repositoryIdentity.canonicalKey` and in thread pull request keys.
  it.each([
    ["git@github.com:T3Tools/T3Code.git", "github.com/t3tools/t3code"],
    ["ssh://git@gitlab.company.com:2222/team/project.git", "gitlab.company.com/team/project"],
    [
      "git@ssh.dev.azure.com:v3/T3Tools/Platform/T3Code",
      "dev.azure.com/t3tools/platform/_git/t3code",
    ],
  ])("keys %s as %s", (remote, key) => {
    expect(sourceControlClients.repositoryKeyFromRemote(remote)).toBe(key);
  });
});

describe("sourceControlClients project hosts", () => {
  it.each([
    ["https://github.com/acme/web.git", "https://github.com/me/web.git", true],
    ["https://github.com/acme/web.git", "https://gitlab.com/me/web.git", false],
  ] as const)(
    "reads a fork's issues beside upstream %s's only when origin %s is on its server",
    (remoteUrl, originUrl, both) => {
      const identity = {
        canonicalKey: "github.com/acme/web",
        locator: { source: "git-remote" as const, remoteName: "upstream", remoteUrl },
        provider: SourceControlProviderKind.make("github"),
        displayName: "acme/web",
        origin: { canonicalKey: `${new URL(originUrl).hostname}/me/web`, remoteUrl: originUrl },
      };
      expect(sourceControlClients.issueBindings(identity).map((binding) => binding.scope)).toEqual(
        both ? ["acme/web", "me/web"] : ["acme/web"],
      );
    },
  );
});

describe("appSignInTargetForRemote", () => {
  it("names the repository a GitHub remote points at, in the remote's casing", () => {
    for (const remote of [
      "https://github.com/octocat/Hello-World.git",
      "git@github.com:octocat/Hello-World.git",
    ]) {
      expect(appSignInTargetForRemote(remote)?.input).toEqual({
        provider: "github",
        host: "github.com",
        repository: "octocat/Hello-World",
      });
    }
  });
});

describe("dynamic server-delivered source control plugins", () => {
  afterEach(() => {
    removeEnvironmentSourceControlPlugins("env-plugin-a");
    removeEnvironmentSourceControlPlugins("env-plugin-b");
  });

  const reviewHubPlugin: SourceControlClientDefinition = {
    ...toClientSourceControlDefinition(UNKNOWN_SOURCE_CONTROL_CLIENT),
    kind: SourceControlProviderKind.make("review-hub"),
    label: "Review Hub",
    pickerLabel: "Review Hub",
    publicHost: "git.example.test",
    changeRequest: {
      ...UNKNOWN_SOURCE_CONTROL_CLIENT.changeRequest,
      singular: "change request",
      plural: "change requests",
      shortLabel: "CR",
      shortLabelWithArticle: "a CR",
    },
    changeRequestActions: ["merge"],
    cliSignIn: {
      command: "review-hub login",
      tokenUrl: "https://reviews.example.test/settings/tokens",
    },
    changeRequestUrlPatterns: [
      {
        host: "reviews.example.test:443",
        repositoryHost: "git.example.test",
        path: "/c/{repository}/+/{number}",
      },
      {
        host: "reviews.example.test",
        repositoryHost: "git.example.test",
        path: "/r/{number}/{repository}/files",
      },
    ],
    changeRequestUrlTemplate: "https://reviews.example.test/c/{repository}/+/{number}",
  };

  it("syncs installed plugin definitions live, parses and formats review URLs, and cleans up on removal", () => {
    const revisions: number[] = [];
    const unsubscribe = subscribeSourceControlClients(() => {
      revisions.push(getSourceControlClientsRevision());
    });

    try {
      syncEnvironmentSourceControlPlugins("env-plugin-a", [
        reviewHubPlugin,
        // Built-in kinds and "unknown" must never be shadowed by a server plugin.
        { ...reviewHubPlugin, kind: SourceControlProviderKind.make("github"), label: "Fake" },
        { ...reviewHubPlugin, kind: SourceControlProviderKind.make("unknown"), label: "Unknown" },
      ]);

      expect(revisions).toHaveLength(1);
      expect(sourceControlClients.find("github")?.label).toBe("GitHub");
      expect(sourceControlClients.find("review-hub")?.label).toBe("Review Hub");
      expect(
        sourceControlClients.recognizeRemote("git@git.example.test:team/sub/repo.git"),
      ).toEqual({
        kind: "review-hub",
        name: "Review Hub",
        baseUrl: "https://git.example.test",
      });

      const parsedRepoFirst = sourceControlClients.parseChangeRequestUrl(
        "https://reviews.example.test/c/Team/Sub/Repo/+/42/3?tab=files",
      );
      expect(parsedRepoFirst?.definition.kind).toBe("review-hub");
      expect(parsedRepoFirst?.link).toEqual({
        host: "git.example.test",
        repository: "team/sub/repo",
        repositoryUrl: "https://git.example.test/Team/Sub/Repo",
        number: 42,
      });

      const parsedNumberFirst = sourceControlClients.parseChangeRequestUrl(
        "https://reviews.example.test/r/99/Team/files-tools/files",
      );
      expect(parsedNumberFirst?.definition.kind).toBe("review-hub");
      expect(parsedNumberFirst?.link).toEqual({
        host: "git.example.test",
        repository: "team/files-tools",
        repositoryUrl: "https://git.example.test/Team/files-tools",
        number: 99,
      });

      for (const bad of [
        "https://reviews.example.test:8443/c/team/repo/+/42",
        "https://reviews.example.test/c/../secret/+/42",
        "https://reviews.example.test/c/team/repo/+/0",
        "https://reviews.example.test/c/team/repo/+/abc",
        "javascript:alert(1)//reviews.example.test/c/team/repo/+/42",
      ]) {
        expect(sourceControlClients.parseChangeRequestUrl(bad), bad).toBeNull();
      }

      // A second environment with the same plugin kind keeps its own template via environment lookup.
      syncEnvironmentSourceControlPlugins("env-plugin-b", [
        {
          ...reviewHubPlugin,
          changeRequestUrlTemplate: "https://reviews-b.example.test/c/{repository}/+/{number}",
        },
      ]);
      expect(
        sourceControlClientsForEnvironment("env-plugin-b")
          .find("review-hub")
          ?.changeRequestUrl({ host: "git.example.test", repository: "team/repo", number: 42 }),
      ).toBe("https://reviews-b.example.test/c/team/repo/+/42");
      removeEnvironmentSourceControlPlugins("env-plugin-b");

      expect(
        sourceControlClients.find("review-hub")?.changeRequestUrl({
          host: "git.example.test",
          repository: "team/repo",
          number: 42,
        }),
      ).toBe("https://reviews.example.test/c/team/repo/+/42");

      // Re-syncing identical data is a no-op (no extra revision bump).
      const beforeNoop = revisions.length;
      syncEnvironmentSourceControlPlugins("env-plugin-a", [reviewHubPlugin]);
      expect(revisions).toHaveLength(beforeNoop);

      // Summary uses cliSignIn.command when unauthenticated.
      const unauthItem: SourceControlProviderDiscoveryItem = {
        kind: SourceControlProviderKind.make("review-hub"),
        label: "Review Hub",
        status: "available",
        version: Option.none(),
        detail: Option.none(),
        installHint: "Install the Review Hub plugin.",
        auth: {
          status: "unauthenticated",
          detail: Option.none(),
          account: Option.none(),
          host: Option.none(),
        },
      };
      expect(sourceControlProviderSummary(unauthItem)).toBe(
        "Run review-hub login on the selected server, then rescan.",
      );

      removeEnvironmentSourceControlPlugins("env-plugin-a");
      expect(revisions).toHaveLength(beforeNoop + 1);
      expect(sourceControlClients.find("review-hub")).toBeUndefined();
    } finally {
      unsubscribe();
    }
  });

  it("drops unsafe token URLs and unsafe formatted URLs when round-tripping client definitions", () => {
    const serverDef = defineSourceControl({
      ...UNKNOWN_SOURCE_CONTROL_CLIENT,
      kind: SourceControlProviderKind.make("unsafe-hub"),
      label: "Unsafe Hub",
      pickerLabel: "Unsafe Hub",
      cliSignIn: { command: "unsafe login", tokenUrl: "javascript:alert(1)" },
      changeRequestUrlTemplate: "javascript:alert({number})",
    });
    const wire = toClientSourceControlDefinition(serverDef);
    expect(wire.cliSignIn).toEqual({ command: "unsafe login" });

    const clientDef = fromClientSourceControlDefinition(wire);
    expect(
      clientDef.changeRequestUrl({
        host: "git.example.test",
        repository: "team/repo",
        number: 7,
      }),
    ).toBeNull();

    const relativeDef = fromClientSourceControlDefinition({
      ...wire,
      changeRequestUrlTemplate: "/reviews/{repository}/{number}",
    });
    expect(
      relativeDef.changeRequestUrl({
        host: "git.example.test",
        repository: "team/repo",
        number: 7,
      }),
    ).toBe("https://git.example.test/reviews/team/repo/7");
  });
});
