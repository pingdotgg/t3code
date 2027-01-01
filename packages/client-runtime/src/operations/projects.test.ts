import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { resolvePastedPath } from "@t3tools/shared/path";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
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
  getNewProjectPathPreview,
  type KnownSourceControlHosts,
  normalizePastedCloneUrl,
  pickNewProjectParent,
  resolveNewProjectParent,
  projectSubdirectory,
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
    ]) {
      expect(normalizePastedCloneUrl(gitlabProject)).toBe(gitlabProject);
    }
  });

  it("clones the repository when given a clone command", () => {
    const url = "https://github.com/octocat/Hello-World.git";
    const azureSsh = "contoso@vs-ssh.visualstudio.com:v3/contoso/project/repo";
    expect(normalizePastedCloneUrl(`git clone ${url}`)).toBe(url);
    expect(normalizePastedCloneUrl(`git clone ${azureSsh}`)).toBe(azureSsh);
    expect(normalizePastedCloneUrl(`gh repo clone ${url}`)).toBe(url);
    expect(normalizePastedCloneUrl("gh repo clone octocat/Hello-World")).toBe(url);
    expect(normalizePastedCloneUrl("gh repo clone octocat_acme/notes")).toBe(
      "https://github.com/octocat_acme/notes.git",
    );
    expect(normalizePastedCloneUrl(`git clone '${url}'`)).toBe(url);
    expect(normalizePastedCloneUrl('gh repo clone "octocat/Hello-World"')).toBe(url);
    for (const unchanged of [
      `git clone --depth 1 ${url}`,
      `git clone "${url}" "my folder"`,
      `gh repo clone ${url} folder`,
      "git clone demo.git",
      "gh repo clone _org/repo",
      "git clone --upload-pack=user@host:path",
    ]) {
      expect(normalizePastedCloneUrl(unchanged)).toBe(unchanged);
    }
  });

  it("clones the repository when given a clone command with a git:// address", () => {
    const url = "git://git.kernel.org/pub/scm/git/git.git";
    expect(normalizePastedCloneUrl(`git clone ${url}`)).toBe(url);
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
      ["https://codeberg.org/owner/repo/forks", "https://codeberg.org/owner/repo"],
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
      ["https://gitea.com/gitea/tea/milestone/42", "https://gitea.com/gitea/tea"],
      ["https://gitea.com/gitea/-/projects/1", "https://gitea.com/gitea/-/projects/1"],
      // Below a mount path this is a repository named `wiki`.
      [
        "https://forgejo.example.test/git/owner/wiki",
        "https://forgejo.example.test/git/owner/wiki",
      ],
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

  it("clones the repository from any page of a Bitbucket repository", () => {
    for (const page of [
      "?at=main#usage",
      "src",
      "raw/main/README.md",
      "annotate/main/README.md",
      "history-node/main/README.md",
      "diff/README.md?diff1=aaaaaaa&diff2=bbbbbbb",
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

  // Git for Windows reports its top-level with forward slashes, whatever the project path uses.
  it.each([
    ["C:/Users/dev/monorepo", "C:\\Users\\dev\\monorepo\\apps\\web", "apps/web"],
    ["c:/users/DEV/Monorepo", "C:\\Users\\dev\\monorepo\\Apps\\WebApp", "Apps/WebApp"],
    ["//SERVER/Share/Monorepo", "\\\\server\\share\\monorepo\\Apps\\Web", "Apps/Web"],
    ["//SERVER/Share/Monorepo", "//server/share/monorepo/Apps/Web", "Apps/Web"],
    ["/home/dev/monorepo", "/home/dev/monorepo/apps/web", "apps/web"],
    ["C:/Users/dev/monorepo", "C:\\Users\\dev\\monorepo", ""],
    ["C:/Users/dev/monorepo", "C:\\Users\\dev\\monorepo-other\\apps", ""],
    ["/home/dev/monorepo", "/home/dev/Monorepo/apps/web", ""],
  ])("projectSubdirectory(%j, %j) is %j", (repositoryRoot, workspaceRoot, expected) => {
    expect(projectSubdirectory(repositoryRoot, workspaceRoot)).toBe(expected);
  });
});

describe("New project location", () => {
  it("previews the folder the server creates, keeping the picked folder's exact name", () => {
    expect(getNewProjectPathPreview("/srv/code", "My App")).toBe("/srv/code/my-app");
    expect(getNewProjectPathPreview("/srv/code/", "My App")).toBe("/srv/code/my-app");
    expect(getNewProjectPathPreview("/srv/code ", "My App")).toBe("/srv/code /my-app");
    expect(getNewProjectPathPreview("C:\\code", "My App")).toBe("C:\\code\\my-app");
  });

  it("browses the exact folder typed and refuses one the server would guess at", () => {
    const parent = (rawPath: string, platform = "Linux") => {
      const resolved = resolveNewProjectParent({ rawPath, platform });
      return resolved.ok ? resolved.path : null;
    };
    expect(parent("~")).toBe("~/");
    expect(parent(" /srv/code")).toBe("/srv/code/");
    expect(parent(resolvePastedPath("~/", "'/srv/demo '"))).toBe("/srv/demo /");
    expect(parent(" C:\\code ", "Win32")).toBe("C:\\code\\");
    expect(parent("~/demo\\/")).toBe("~/demo\\/");
    expect(parent("~/foo\\bar")).toBe("~/foo\\bar/");
    expect(parent("~/demo\\")).toBe("~/demo\\/");
    expect(parent("~/demo /")).toBe("~/demo /");
    expect(parent("C:\\code", "Win32")).toBe("C:\\code\\");
    for (const refused of ["", "code", "./code", "../code", "C:\\code"]) {
      expect(parent(refused), refused).toBeNull();
    }
    expect(parent("\\\\wsl.localhost\\Ubuntu\\home\\me", "Win32")).toBeNull();
    expect(parent("\\\\server\\share", "Win32")).toBe("\\\\server\\share\\");
  });

  it("picks the folder its host names", async () => {
    const picked: string[] = [];
    const pick = (rawPath: string) =>
      pickNewProjectParent({
        rawPath,
        platform: "Linux",
        browse: async (path) =>
          path === "/missing/"
            ? AsyncResult.failure(Cause.fail("Folder not found"))
            : AsyncResult.success({ parentPath: path.replace("~", "/home/me").slice(0, -1) }),
        describeFailure: (cause) => String(Cause.squash(cause)),
        onPicked: (parentDirectory) => picked.push(parentDirectory),
      });
    expect(await pick("~/demo\\/")).toBeNull();
    expect(await pick("code")).toContain("Relative paths");
    expect(await pick("/missing")).toBe("Folder not found");
    expect(picked).toEqual(["/home/me/demo\\"]);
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
