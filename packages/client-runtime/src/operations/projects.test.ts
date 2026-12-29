import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  type SourceControlDiscoveryResult,
  SourceControlProviderKind,
} from "@t3tools/contracts/sourceControl";
import * as Option from "effect/Option";

import {
  findExistingAddProject,
  getCloneDestinationForPickedFolder,
  getCloneDestinationPath,
  getCloneDirectoryLeafName,
  getCloneDirectoryName,
  getCloneDirectoryPath,
  type KnownSourceControlHosts,
  normalizePastedCloneUrl,
  resolveAddProjectEnvironment,
  resolveAddProjectPath,
} from "./projects.ts";
import type { EnvironmentProject } from "../state/models.ts";

describe("add project shared logic", () => {
  it("routes owner/repository shorthand to GitHub over HTTPS", () => {
    expect(normalizePastedCloneUrl("imputnet/helium")).toBe(
      "https://github.com/imputnet/helium.git",
    );
    expect(normalizePastedCloneUrl("  pingdotgg/t3code  ")).toBe(
      "https://github.com/pingdotgg/t3code.git",
    );
  });

  it("keeps explicit clone URLs and local paths unchanged", () => {
    expect(normalizePastedCloneUrl("https://gitlab.com/group/project.git")).toBe(
      "https://gitlab.com/group/project.git",
    );
    expect(normalizePastedCloneUrl("git@github.com:owner/repo.git")).toBe(
      "git@github.com:owner/repo.git",
    );
    expect(normalizePastedCloneUrl("group/subgroup/project")).toBe("group/subgroup/project");
    expect(normalizePastedCloneUrl("/srv/git/repo.git")).toBe("/srv/git/repo.git");
    for (const gitlabProject of [
      "https://gitlab.com/groups/gitlab-org/-/epics/7023",
      "https://gitlab.com/acme/tools/src/branch/worker.git",
      "https://scm.example.test/acme/tools/src/branch/worker.git",
      "https://scm.example.test/acme/tools/src/branch/worker",
      "https://scm.example.test/team/repo/src/branch/main/-/README.md",
      "https://forgejo.example.test/a/b/src/branch/mount/team/repo.git",
      "https://forgejo.example.test/a/b/pulls/12.git",
      // Not a host known to be Forgejo, where these are GitLab groups or another host's routes.
      "https://scm.example.test/owner/repo/raw/branch/main/README.md",
      "https://scm.example.test/owner/repo/pulls/12",
    ]) {
      expect(normalizePastedCloneUrl(gitlabProject)).toBe(gitlabProject);
    }
  });

  it("clones the repository when given a clone command", () => {
    const url = "https://github.com/octocat/Hello-World.git";
    expect(normalizePastedCloneUrl(`git clone ${url}`)).toBe(url);
    expect(normalizePastedCloneUrl("gh repo clone octocat/Hello-World")).toBe(url);
    expect(normalizePastedCloneUrl("gh repo clone octocat_acme/notes")).toBe(
      "https://github.com/octocat_acme/notes.git",
    );
    for (const unchanged of [
      `git clone --depth 1 ${url}`,
      "git clone demo.git",
      "gh repo clone _org/repo",
    ]) {
      expect(normalizePastedCloneUrl(unchanged)).toBe(unchanged);
    }
  });

  it("clones the repository when given a page URL copied from the browser", () => {
    for (const [pageUrl, pageRoute, repository] of [
      ["https://github.com/pingdotgg/t3code/tree/main", "/tree/", "t3code"],
      ["https://gitlab.com/gitlab-org/gitlab-runner/-/tree/main", "/-/", "gitlab-runner"],
      ["https://git.cafe/pingdotgg/t3code/tree/main", "/tree/", "t3code"],
      ["https://gitlab.example.test/g/p/-/blob/main/src/branch/x", "/-/", "p"],
      ["https://code.company.test/g/p/-/tree/main", "/-/", "p"],
      ["https://github.com/pingdotgg/t3code/tree/release.git", "/tree/", "t3code"],
      ["https://github.com/pingdotgg/pull/pull/3/files", "/pull/pull", "pull"],
    ] as const) {
      const cloneUrl = normalizePastedCloneUrl(pageUrl);
      expect(cloneUrl).not.toContain(pageRoute);
      expect(getCloneDirectoryName(cloneUrl)).toBe(repository);
    }
    expect(
      normalizePastedCloneUrl("https://alice:example@bitbucket.org/workspace/repo/src/master/"),
    ).toBe("https://alice:example@bitbucket.org/workspace/repo");

    for (const [pageUrl, repositoryUrl] of [
      [
        "https://bitbucket.org/workspace/repo#markdown-header-installation",
        "https://bitbucket.org/workspace/repo",
      ],
      [
        "https://bitbucket.org/workspace/repo/pull-requests/5",
        "https://bitbucket.org/workspace/repo",
      ],
      [
        "https://bitbucket.org/workspace/repo/commits/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "https://bitbucket.org/workspace/repo",
      ],
      [
        "https://bitbucket.org/workspace/pull-requests",
        "https://bitbucket.org/workspace/pull-requests",
      ],
      ["https://gitlab.com/gitlab-org/cli#installation", "https://gitlab.com/gitlab-org/cli"],
      [
        "https://gitlab.example.test:8443/group/sub/repo/?ref_type=heads#usage",
        "https://gitlab.example.test:8443/group/sub/repo",
      ],
      ["https://git.example.test/group/repo#usage", "https://git.example.test/group/repo#usage"],
      ["https://git.cafe/pingdotgg/t3code/pull/3", "https://git.cafe/pingdotgg/t3code"],
      [
        "https://git.cafe/pingdotgg/t3code/commit/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "https://git.cafe/pingdotgg/t3code",
      ],
      ["https://git.cafe/pingdotgg/t3code/issues/3", "https://git.cafe/pingdotgg/t3code"],
      [
        "https://source.tanstack.com/@TanStack/router/pull/3",
        "https://source.tanstack.com/@TanStack/router",
      ],
      [
        "https://source.tanstack.com/%40TanStack/router/tree/main",
        "https://source.tanstack.com/@TanStack/router",
      ],
      [
        "https://source.tanstack.com/TanStack/router/tree/main",
        "https://source.tanstack.com/TanStack/router",
      ],
      [
        "https://source.tanstack.com/TanStack/router/settings",
        "https://source.tanstack.com/TanStack/router/settings",
      ],
      ["https://codeberg.org/owner/repo/releases", "https://codeberg.org/owner/repo"],
      [
        "https://codeberg.org/owner/repo/issues/?state=closed#top",
        "https://codeberg.org/owner/repo",
      ],
      ["https://codeberg.org/owner/repo/src/branch/main/a.md", "https://codeberg.org/owner/repo"],
      ["https://codeberg.org/owner/wiki/issues/3", "https://codeberg.org/owner/wiki"],
      ["https://codeberg.org/owner/releases", "https://codeberg.org/owner/releases"],
      ["https://codeberg.org/Codeberg/Design#logo", "https://codeberg.org/Codeberg/Design"],
      [
        "https://me:token@gitea.example.test:3000/owner/repo/?display=source#usage",
        "https://me:token@gitea.example.test:3000/owner/repo",
      ],
      ["https://codeberg.org/user/settings#x", "https://codeberg.org/user/settings#x"],
      ["https://codeberg.org/user/settings/actions", "https://codeberg.org/user/settings/actions"],
      ["https://gitea.com/owner/repo/releases", "https://gitea.com/owner/repo"],
      ["https://gitea.com/gitea/tea/projects/1", "https://gitea.com/gitea/tea"],
      ["https://gitea.com/gitea/-/projects/1", "https://gitea.com/gitea/-/projects/1"],
      // Below a mount path this is a repository named `wiki`.
      [
        "https://forgejo.example.test/git/owner/wiki",
        "https://forgejo.example.test/git/owner/wiki",
      ],
      ...["pulls/12", "issues/12/"].flatMap((page) =>
        [
          "https://forgejo.example.test/git/owner/repo",
          "https://gitea.example.test/owner/repo",
        ].map((repository) => [`${repository}/${page}`, repository] as const),
      ),
      // The server may be mounted at `/company/tools/raw/branch`.
      [
        "https://forgejo.example.test/company/tools/raw/branch/acme/widget/src/branch/main/a.md",
        "https://forgejo.example.test/company/tools/raw/branch/acme/widget",
      ],
      // With no repository known on the server, each may be a repository below a longer mount path.
      ...[
        "https://forgejo.example.test/company/tools/raw/branch/acme/widget",
        "https://forgejo.example.test/owner/repo/blame/branch/main/a.ts",
        "https://forgejo.example.test/owner/repo/commits/branch/main",
        "https://forgejo.example.test/a/b/commit/0123456789abcdef0123456789abcdef01234567",
        "https://forgejo.example.test/a/b/pulls/12/files/docs",
      ].map((cloneUrl) => [cloneUrl, cloneUrl] as const),
    ] as const) {
      expect.soft(normalizePastedCloneUrl(pageUrl)).toBe(repositoryUrl);
    }
  });

  it("clones the repository from a page on a host only the environment knows is GitHub", () => {
    const github = SourceControlProviderKind.make("github");
    const unknown: KnownSourceControlHosts = { discovery: null, settings: null, projects: [] };
    const ghLogin: SourceControlDiscoveryResult = {
      versionControlSystems: [],
      sourceControlProviders: [
        {
          kind: github,
          label: "GitHub",
          status: "available",
          version: Option.none(),
          installHint: "Install gh.",
          detail: Option.none(),
          auth: {
            status: "authenticated",
            account: Option.some("octocat"),
            host: Option.some("github.com"),
            detail: Option.none(),
            accounts: ["github.com", "code.example.com"].map((host) => ({
              host,
              account: "octocat",
              active: true,
              authenticated: true,
            })),
          },
        },
      ],
    };
    const savedToken = (token: string) => ({
      sourceControlHosts: { github: { tokens: { "code.example.com": token } } },
    });
    const project = (provider: SourceControlProviderKind) => ({
      repositoryIdentity: {
        canonicalKey: "code.example.com/acme/api",
        locator: {
          source: "git-remote" as const,
          remoteName: "origin",
          remoteUrl: "git@code.example.com:acme/api.git",
        },
        provider,
      },
    });
    const unidentified = project(SourceControlProviderKind.make("unknown"));
    const page = "https://code.example.com/acme/web/tree/main";
    for (const [source, known] of Object.entries({
      "gh login": { ...unknown, discovery: ghLogin },
      "saved token": { ...unknown, settings: savedToken("••••••") },
      project: { ...unknown, projects: [unidentified, project(github)] },
    })) {
      expect
        .soft(normalizePastedCloneUrl(page, known), source)
        .toBe("https://code.example.com/acme/web");
      const otherHost = "https://other.example.com/acme/web/tree/main";
      expect.soft(normalizePastedCloneUrl(otherHost, known), source).toBe(otherHost);
    }
    expect(
      normalizePastedCloneUrl(page, {
        ...unknown,
        settings: savedToken(""),
        projects: [unidentified],
      }),
    ).toBe(page);
  });

  it("reads any Forgejo page once a project shows where the server's repositories start", () => {
    const known = (
      ...repositories: ReadonlyArray<{ readonly remoteUrl: string; readonly webUrl?: string }>
    ): KnownSourceControlHosts => ({
      discovery: null,
      settings: null,
      projects: repositories.map((repository) => ({
        repositoryIdentity: {
          canonicalKey: "forgejo.example.test/acme/api",
          locator: {
            source: "git-remote" as const,
            remoteName: "origin",
            remoteUrl: repository.remoteUrl,
          },
          ...(repository.webUrl ? { webUrl: repository.webUrl } : {}),
          provider: SourceControlProviderKind.make("forgejo"),
        },
      })),
    });
    const ssh = "git@forgejo.example.test:acme/api.git";
    const mounted = known({ remoteUrl: ssh, webUrl: "https://forgejo.example.test/git/acme/api" });
    for (const page of [
      "raw/branch/main/README.md",
      "blame/tag/v1/src/a.ts",
      "commits/branch/main",
      "commit/deadbeef",
      "pulls/12/files",
      "releases",
      "",
    ]) {
      expect
        .soft(
          normalizePastedCloneUrl(`https://forgejo.example.test/git/owner/repo/${page}`, mounted),
        )
        .toBe("https://forgejo.example.test/git/owner/repo");
    }
    const nested = "https://forgejo.example.test/company/tools/raw/branch/acme";
    for (const boundary of [
      known({ remoteUrl: ssh, webUrl: `${nested}/api` }),
      known({ remoteUrl: `${nested}/api.git` }),
    ]) {
      for (const page of ["", "/src/branch/main/README.md", "/raw/branch/main/README.md"]) {
        expect
          .soft(normalizePastedCloneUrl(`${nested}/widget${page}`, boundary))
          .toBe(`${nested}/widget`);
      }
    }
    // An SSH remote and a repository on another server say nothing about this one's mount path.
    const page = "https://forgejo.example.test/owner/repo/raw/branch/main/README.md";
    for (const boundary of [
      known({ remoteUrl: ssh }),
      known({ remoteUrl: ssh, webUrl: "https://forgejo.example.test:3000/acme/api" }),
      // The page is outside the mount path this repository shows.
      mounted,
    ]) {
      expect.soft(normalizePastedCloneUrl(page, boundary)).toBe(page);
    }
    // A second server mounted below `/git` on a host whose root serves another.
    const root = { remoteUrl: "https://forgejo.example.test/a/b.git" };
    const below = { remoteUrl: "https://forgejo.example.test/git/old/api.git" };
    const widget = "https://forgejo.example.test/git/team/widget";
    for (const boundary of [
      known(root, below),
      known(below, root),
      // Only the root server is known, which does not explain this page.
      known(root),
      // The root server answers on another port.
      known({ remoteUrl: "http://forgejo.example.test/a/b.git" }),
    ]) {
      expect.soft(normalizePastedCloneUrl(`${widget}/src/branch/main/a.md`, boundary)).toBe(widget);
    }
    for (const boundary of [known(root, below), known(below, root)]) {
      expect.soft(normalizePastedCloneUrl(`${widget}/raw/branch/main/a.md`, boundary)).toBe(widget);
      expect
        .soft(
          normalizePastedCloneUrl("https://forgejo.example.test/a/c/commits/branch/main", boundary),
        )
        .toBe("https://forgejo.example.test/a/c");
    }
  });

  it("clones the repository from any page of a Bitbucket repository", () => {
    for (const page of [
      "?at=main#usage",
      "src",
      "branches/",
      "branch/feature/login",
      "pull-requests/?state=MERGED",
      "pipelines#latest",
      "downloads/",
    ]) {
      const cloneUrl = normalizePastedCloneUrl(`https://bitbucket.org/workspace/repo/${page}`);
      expect.soft(cloneUrl, page).toBe("https://bitbucket.org/workspace/repo");
      expect.soft(getCloneDirectoryName(cloneUrl), page).toBe("repo");
    }
    for (const repositoryUrl of [
      "https://bitbucket.org/workspace/downloads",
      "https://bitbucket.org/workspace/repo/wiki",
      "https://bitbucket.org/workspace/workspace/pull-requests/",
      "https://bitbucket.example.test/scm/ops/pipelines",
      "https://bitbucket.example.test/git/scm/pipelines/repo",
    ]) {
      expect.soft(normalizePastedCloneUrl(repositoryUrl)).toBe(repositoryUrl);
    }
  });

  it("clones the repository from any page of an Azure DevOps repository", () => {
    for (const repositoryUrl of [
      "https://dev.azure.com/org/My%20Project/_git/repo",
      "https://org.visualstudio.com/_git/repo",
    ]) {
      for (const page of ["?path=/README.md&version=GBmain", "/commits", "/pullrequest/12"]) {
        const cloneUrl = normalizePastedCloneUrl(`${repositoryUrl}${page}`);
        expect.soft(cloneUrl, page).toBe(repositoryUrl);
        expect.soft(getCloneDirectoryName(cloneUrl), page).toBe("repo");
      }
    }
    for (const cloneUrl of [
      "https://dev.azure.com/org/project/_git/_full/repo",
      "https://dev.azure.com/org/project/_git/_optimized/repo",
      // On an unrecognized host `_git` can be a plain folder.
      "https://code.example.test/team/_git/subgroup/pullrequest/12",
    ]) {
      expect.soft(normalizePastedCloneUrl(cloneUrl)).toBe(cloneUrl);
    }
    expect(
      normalizePastedCloneUrl("https://code.example.test/team/app/-/blob/main/_git/config"),
    ).toBe("https://code.example.test/team/app");
  });

  it("derives the clone folder name from any pasted clone URL", () => {
    expect(getCloneDirectoryName("https://github.com/owner/repo.git")).toBe("repo");
    expect(getCloneDirectoryName("https://github.com/owner/repo")).toBe("repo");
    expect(getCloneDirectoryName("https://github.com/owner/repo/")).toBe("repo");
    expect(getCloneDirectoryName("git@github.com:owner/repo.git")).toBe("repo");
    expect(getCloneDirectoryName("ssh://git@github.com:22/owner/repo.git")).toBe("repo");
    expect(getCloneDirectoryName("https://user@bitbucket.org/owner/repo.git")).toBe("repo");
    expect(getCloneDirectoryName("https://dev.azure.com/org/project/_git/repo")).toBe("repo");
    expect(getCloneDirectoryName("https://github.com/owner/repo.git?ref=main#readme")).toBe("repo");
    expect(getCloneDirectoryName("/srv/git/repo.git")).toBe("repo");
    expect(getCloneDirectoryName("C:\\src\\repo.git")).toBe("repo");
    expect(getCloneDirectoryName("git@github.com:repo.git")).toBe("repo");
    expect(getCloneDirectoryName("git@forge.example:team/spec#2026.git")).toBe("spec#2026");
    expect(getCloneDirectoryName("forge.example:team#1/spec.git")).toBe("spec");
    expect(getCloneDirectoryName("ssh://git@forge.example/team#1/spec#2026.git")).toBe("spec#2026");
    expect(
      getCloneDirectoryName("ssh://git@forge.example:2222/team#1/spec#2026.git?ref=main"),
    ).toBe("spec#2026");
    expect(getCloneDirectoryName("ssh://git@forge.example/repos#2026/..")).toBe("");
    expect(getCloneDirectoryName("ssh://git@forge.example/repos#2026/...git")).toBe("");
    expect(getCloneDirectoryPath("ssh://git@forge.example/repos#2026/..", true)).toBe("");
    expect(getCloneDirectoryName("  https://github.com/owner/repo.git  ")).toBe("repo");
    expect(getCloneDirectoryName("/srv/git/firmware#2.git")).toBe("firmware#2");
    expect(getCloneDirectoryName("~/git/what?.git")).toBe("what?");
    expect(getCloneDirectoryName("../firmware#2.git")).toBe("firmware#2");
    expect(getCloneDirectoryName("C:\\src\\firmware#2.git")).toBe("firmware#2");
    expect(getCloneDirectoryName("github.com:owner/repo.git?ref=main")).toBe("repo");
  });

  it("lays clone folders out like ghq only when asked, and only when the URL is safe", () => {
    expect(getCloneDirectoryPath("git@github.com:owner/repo.git", false)).toBe("repo");
    expect(getCloneDirectoryPath("git@github.com:owner/repo.git", true)).toBe(
      "github.com/owner/repo",
    );
    expect(getCloneDirectoryPath("ssh://git@gitlab.com:2222/group/sub/repo.git", true)).toBe(
      "gitlab.com/group/sub/repo",
    );
    expect(getCloneDirectoryPath("https://github.com/owner/../../repo", true)).toBe("repo");
    expect(getCloneDirectoryPath("/srv/git/repo.git", true)).toBe("repo");
    expect(
      getCloneDirectoryPath(
        "git@ssh.dev.azure.com:v3/org/Project/My%20Repo",
        false,
        "Project/My Repo",
      ),
    ).toBe("My Repo");
    expect(
      getCloneDirectoryLeafName(
        "git@ssh.dev.azure.com:v3/org/Project/My%20Repo",
        true,
        "Project/My Repo",
      ),
    ).toBe("My%20Repo");
    expect(
      getCloneDestinationPath(
        "C:\\Users\\me\\ghq",
        getCloneDirectoryPath("git@github.com:owner/repo.git", true),
      ),
    ).toBe("C:\\Users\\me\\ghq\\github.com\\owner\\repo");
  });

  it("resolves a native-picker folder like an in-app clone selection", () => {
    const pick = (pickedPath: string, caseSensitive = true) =>
      getCloneDestinationForPickedFolder({
        pickedPath,
        cloneDirectoryName: "repo",
        caseSensitive,
      });

    expect(pick("/Users/me/code")).toBe("/Users/me/code/repo");
    expect(pick("/Users/me/code/")).toBe("/Users/me/code/repo");
    expect(pick("/Users/me/code ")).toBe("/Users/me/code /repo");
    expect(pick("/Users/me/repo")).toBe("/Users/me/repo/");
    expect(pick("/Users/me/Repo")).toBe("/Users/me/Repo/repo");
    expect(pick("C:\\Projects\\Repo", false)).toBe("C:\\Projects\\Repo\\");
    expect(pick("C:\\Projects", false)).toBe("C:\\Projects\\repo");
    expect(pick("/")).toBe("/repo");
  });

  it("ignores a stray space after a typed path but not one inside its last folder name", () => {
    const resolve = (rawPath: string) => resolveAddProjectPath({ rawPath, platform: "Linux" });
    expect(resolve("/srv/demo ")).toEqual({ ok: true, path: "/srv/demo" });
    expect(resolve("/srv/demo/ ")).toEqual({ ok: true, path: "/srv/demo" });
    expect(resolve("/srv/demo / ").ok).toBe(false);
  });

  it("finds existing projects by normalized path in the target environment", () => {
    const env = EnvironmentId.make("env");
    const other = EnvironmentId.make("other");
    const projects: EnvironmentProject[] = [
      {
        environmentId: other,
        id: ProjectId.make("same-path-other-env"),
        title: "Other",
        workspaceRoot: "/repo",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        repositoryIdentity: null,
        defaultModelSelection: null,
        scripts: [],
      },
      {
        environmentId: env,
        id: ProjectId.make("project"),
        title: "Repo",
        workspaceRoot: "/repo/",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        repositoryIdentity: null,
        defaultModelSelection: null,
        scripts: [],
      },
    ];

    expect(findExistingAddProject({ projects, environmentId: env, path: "/repo" })?.id).toBe(
      "project",
    );
  });
});

describe("resolveAddProjectEnvironment", () => {
  it("does not redirect an explicit unavailable environment to another environment", () => {
    const offline = {
      environmentId: EnvironmentId.make("environment-a"),
      connectionState: "offline" as const,
    };
    const connected = {
      environmentId: EnvironmentId.make("environment-b"),
      connectionState: "connected" as const,
    };
    expect(resolveAddProjectEnvironment([offline, connected], offline.environmentId)).toBeNull();
    expect(resolveAddProjectEnvironment([offline, connected], null)).toBe(connected);
  });
});
