import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { describe, expect, it } from "vite-plus/test";

import {
  findProjectOnChangeRequestHost,
  projectChangeRequestUrl,
  pullRequestReferenceHostTarget,
  resolveChangeRequestLinkTarget,
  resolvePullRequestPreviewTarget,
} from "./changeRequestLinks.ts";

describe("findProjectOnChangeRequestHost", () => {
  const project = (id: string, identity: Record<string, unknown>) =>
    ({ id, repositoryIdentity: identity }) as never;
  const frontend = project("frontend", {
    canonicalKey: "github.com/acme/frontend",
    provider: "github",
    owner: "acme",
    name: "frontend",
  });
  const backend = project("backend", {
    canonicalKey: "github.com/acme/backend",
    provider: "github",
    owner: "acme",
    name: "backend",
  });

  it("prefers the project checked out from the link's own repository", () => {
    expect(
      findProjectOnChangeRequestHost([frontend, backend], {
        host: "github.com",
        repository: "acme/backend",
        number: 7,
      }),
    ).toBe(backend);
  });
});

describe("resolveChangeRequestLinkTarget", () => {
  const local = EnvironmentId.make("local");
  const remote = EnvironmentId.make("remote");
  const project = (id: string, environmentId: EnvironmentId, canonicalKey: string) => ({
    id: ProjectId.make(id),
    environmentId,
    repositoryIdentity: {
      canonicalKey,
      provider: SourceControlProviderKind.make(
        canonicalKey.startsWith("git.cafe") ? "gitcafe" : "github",
      ),
      displayName: canonicalKey.split("/").slice(1).join("/"),
      locator: { source: "git-remote", remoteName: "origin", remoteUrl: `https://${canonicalKey}` },
    } satisfies RepositoryIdentity,
  });
  const mirrored = project("mirrored", local, "git.cafe/acme/app");
  const sibling = project("sibling", local, "github.com/acme/tools");
  const elsewhere = project("elsewhere", remote, "github.com/acme/app");
  const projects = [mirrored, sibling, elsewhere];
  const loaded = () => true;
  const url = "https://github.com/acme/app/pull/7";

  it("opens a mirror's link in its own environment under a project on the link's host", () => {
    expect(
      resolveChangeRequestLinkTarget({
        url,
        projects,
        configLoaded: loaded,
        environmentId: local,
        projectId: mirrored.id,
        lendHostProject: true,
      }),
    ).toEqual({ project: sibling, host: "github.com", repository: "acme/app", number: 7 });
  });

  it("finds the checked-out repository in any environment that reads change requests", () => {
    expect(
      resolveChangeRequestLinkTarget({
        url,
        projects,
        configLoaded: loaded,
        primaryEnvironmentId: local,
        lendHostProject: false,
      })?.project,
    ).toBe(elsewhere);
    expect(
      resolveChangeRequestLinkTarget({
        url,
        projects,
        configLoaded: (environmentId) => environmentId !== remote,
        lendHostProject: false,
      }),
    ).toBeNull();
  });
});

describe("a GitLab served below a path", () => {
  const environmentId = EnvironmentId.make("env-1");
  // SSH remotes: the web address has the server's path, the remote's name does not.
  const checkout = (remoteName: string) => ({
    id: ProjectId.make(remoteName),
    environmentId,
    repositoryIdentity: {
      canonicalKey: `code.example.com/${remoteName}`,
      provider: SourceControlProviderKind.make("gitlab"),
      displayName: remoteName,
      webUrl: `https://code.example.com/gitlab/${remoteName}`,
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: `git@code.example.com:${remoteName}.git`,
      },
    } satisfies RepositoryIdentity,
  });
  const app = checkout("team/app");
  const namedLikePath = checkout("gitlab/team/app");

  it("opens a pasted link in the checkout it names and asks for it by the API's name", () => {
    expect(
      resolvePullRequestPreviewTarget({
        environmentId,
        projects: [namedLikePath, app],
        pullRequestsEnabled: true,
        url: "https://code.example.com/gitlab/team/app/-/merge_requests/7",
        projectId: namedLikePath.id,
      }),
    ).toEqual({
      environmentId,
      input: { projectId: app.id, host: "code.example.com", repository: "team/app", number: 7 },
    });
  });

  it.each([
    { registered: "both checkouts", projects: [namedLikePath, app], reader: app },
    {
      registered: "only the one called like the path",
      projects: [namedLikePath],
      reader: namedLikePath,
    },
  ])(
    "opens a clicked link as the API names it with $registered registered",
    ({ projects, reader }) => {
      expect(
        resolveChangeRequestLinkTarget({
          url: "https://code.example.com/gitlab/team/app/-/merge_requests/7",
          projects,
          configLoaded: () => true,
          projectId: namedLikePath.id,
          lendHostProject: true,
        }),
      ).toEqual({ project: reader, repository: "team/app", number: 7, host: "code.example.com" });
    },
  );

  it("builds a merge request's address below the path before its detail loads", () => {
    expect(projectChangeRequestUrl(app.repositoryIdentity, "team/app", 7)).toBe(
      "https://code.example.com/gitlab/team/app/-/merge_requests/7",
    );
  });
});

describe("resolvePullRequestPreviewTarget", () => {
  const environmentId = EnvironmentId.make("env-1");
  const project = {
    id: ProjectId.make("project-1"),
    environmentId,
    repositoryIdentity: {
      canonicalKey: "github.com/acme/web",
      provider: SourceControlProviderKind.make("github"),
      displayName: "acme/web",
      locator: { source: "git-remote", remoteName: "origin", remoteUrl: "git@github.com:acme/web" },
    } satisfies RepositoryIdentity,
  };

  it("previews a pull request only under the project that holds its repository", () => {
    const target = (url: string) =>
      resolvePullRequestPreviewTarget({
        environmentId,
        projects: [project],
        pullRequestsEnabled: true,
        url,
      });
    expect(target("https://github.com/acme/web/pull/7")).toEqual({
      environmentId,
      input: { projectId: project.id, host: "github.com", repository: "acme/web", number: 7 },
    });
    expect(target("https://github.com/acme/other/pull/7")).toBeNull();
  });

  it("previews a pull request under the link's own multi-repo folder project, which has no remote", () => {
    const folder = { id: ProjectId.make("folder"), environmentId, repositoryIdentity: null };
    const target = (projectId: ProjectId | undefined) =>
      resolvePullRequestPreviewTarget({
        environmentId,
        projects: [folder],
        pullRequestsEnabled: true,
        url: "https://github.com/acme/other/pull/7",
        projectId,
      });
    expect(target(folder.id)).toEqual({
      environmentId,
      input: { projectId: folder.id, host: "github.com", repository: "acme/other", number: 7 },
    });
    expect(target(undefined)).toBeNull();
  });
});

describe("projectChangeRequestUrl", () => {
  const identity = (provider: string): RepositoryIdentity => ({
    canonicalKey: "github.com/acme/default",
    provider: SourceControlProviderKind.make(provider),
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.com:acme/default",
    },
  });

  it("builds the requested repository's URL on the project's host", () => {
    expect(projectChangeRequestUrl(identity("github"), "acme/other", 42)).toBe(
      "https://github.com/acme/other/pull/42",
    );
  });

  it("builds the project's own Azure repository from its full path, not its short selector", () => {
    const azure: RepositoryIdentity = {
      canonicalKey: "dev.azure.com/org/project/_git/web",
      provider: SourceControlProviderKind.make("azure-devops"),
      owner: "org",
      name: "web",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://dev.azure.com/org/project/_git/web",
      },
    };
    expect(projectChangeRequestUrl(azure, "web", 42)).toBe(
      "https://dev.azure.com/org/project/_git/web/pullrequest/42",
    );
  });

  it("keeps a Bitbucket Data Center's port and path for a parsed link in an SSH checkout", () => {
    const bitbucket: RepositoryIdentity = {
      canonicalKey: "git.acme.test/web/shop",
      provider: SourceControlProviderKind.make("bitbucket-data-center"),
      displayName: "WEB/shop",
      webUrl: "https://git.acme.test:8443/bitbucket/projects/WEB/repos/shop",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "ssh://git@ssh.acme.test:7999/web/shop.git",
      },
    };
    expect(projectChangeRequestUrl(bitbucket, "web/shop", 7)).toBe(
      "https://git.acme.test:8443/bitbucket/projects/WEB/repos/shop/pull-requests/7",
    );
  });
});

describe("pullRequestReferenceHostTarget", () => {
  // regression: a Source PR in a GitHub checkout offered "Open on GitHub" at a GitHub URL
  it("opens a reference on its own host, not the project's", () => {
    const github = {
      canonicalKey: "github.com/pingdotgg/t3code",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/pingdotgg/t3code.git",
      },
      provider: SourceControlProviderKind.make("github"),
    } as const;
    const pr = { repository: "pingdotgg/t3code", number: 49038 };
    expect(pullRequestReferenceHostTarget({ ...pr, host: "source.tanstack.com" }, github)).toEqual({
      provider: "tanstack-source",
      url: "https://source.tanstack.com/@pingdotgg/t3code/pull/49038",
    });
    expect(pullRequestReferenceHostTarget(pr, github)).toEqual({
      provider: "github",
      url: "https://github.com/pingdotgg/t3code/pull/49038",
    });
    expect(pullRequestReferenceHostTarget({ ...pr, host: "github.com" }, github).provider).toBe(
      "github",
    );
    // A self-hosted host has no public definition and stays the project's.
    const gitlab = {
      canonicalKey: "gitlab.acme.dev/team/web",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://gitlab.acme.dev/team/web.git",
      },
      provider: SourceControlProviderKind.make("gitlab"),
    } as const;
    expect(
      pullRequestReferenceHostTarget(
        { ...pr, repository: "team/web", host: "gitlab.acme.dev" },
        gitlab,
      ).provider,
    ).toBe("gitlab");
  });
});
