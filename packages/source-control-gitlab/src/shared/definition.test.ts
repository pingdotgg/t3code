import {
  makeSourceControlDefinitionRegistry,
  recognizeRemoteWith,
} from "@t3tools/source-control-core/shared/definition";
import { describe, expect, it } from "vite-plus/test";

import { definition } from "./definition.ts";
import { gitLabUploadApiUrl, parseGitLabUpload } from "./gitLabMedia.ts";

const parse = (url: string) => definition.parseChangeRequestUrl(new URL(url));

describe("GitLab change request URLs", () => {
  it("reads a merge request on any host, nested groups and all", () => {
    expect(parse("https://gitlab.com/t3tools/platform/t3code/-/merge_requests/42")).toEqual({
      host: "gitlab.com",
      repository: "t3tools/platform/t3code",
      number: 42,
      repositoryUrl: "https://gitlab.com/t3tools/platform/t3code",
    });
    expect(parse("https://code.acme.test/team/project/-/merge_requests/9")).toMatchObject({
      host: "code.acme.test",
      repository: "team/project",
      number: 9,
    });
  });

  it("recognizes only merge request URLs it can parse", () => {
    for (const url of [
      "https://gitlab.com/groups/gitlab-org/-/merge_requests/7",
      "https://gitlab.com/g/p?x=/-/merge_requests/5",
      "https://gitlab.com/g/p#/-/merge_requests/5",
      "https://gitlab.com?x=/g/p/-/merge_requests/5",
      "https://gitlab.com#/g/p/-/merge_requests/5",
      "https://gitlab.com/t3code/-/merge_requests/12",
      "https://gitlab.com/g//-/merge_requests/5",
    ]) {
      expect(definition.isChangeRequestReference(url), url).toBe(false);
      expect(parse(url), url).toBeNull();
    }
    for (const [url, repository] of [
      ["https://code.acme.test/a/b/c/-/merge_requests/7?tab=diffs", "a/b/c"],
      ["http://git.internal/a/b/c/-/merge_requests/7#note_1", "a/b/c"],
      ["https://code.acme.test/a/b/c/-/merge_requests/7/diffs", "a/b/c"],
      ["https://gitlab.com/org/groups/project/-/merge_requests/7", "org/groups/project"],
    ] as const) {
      expect(definition.isChangeRequestReference(url), url).toBe(true);
      expect(parse(url), url).toMatchObject({ repository, number: 7 });
    }
  });

  it("builds merge request URLs below the repository", () => {
    expect(
      definition.changeRequestUrl({
        host: "gitlab.com",
        repository: "group/sub/project",
        number: 4,
      }),
    ).toBe("https://gitlab.com/group/sub/project/-/merge_requests/4");
    expect(
      definition.changeRequestUrl({
        host: "gitlab.internal",
        repository: "team/app",
        number: 5,
        remoteUrl: "http://gitlab.internal:8080/team/app.git",
      }),
    ).toBe("http://gitlab.internal:8080/team/app/-/merge_requests/5");
    expect(
      definition.changeRequestUrl({
        host: "gitlab.internal",
        repository: "team/app",
        number: 5,
        remoteUrl: "git@gitlab.internal:team/app.git",
      }),
    ).toBe("https://gitlab.internal/team/app/-/merge_requests/5");
    expect(
      definition.changeRequestUrl({
        host: "gitlab.com",
        repository: "group/sub/project",
        number: 4,
        webUrl: "https://gitlab.com/group/sub/project",
      }),
    ).toBe("https://gitlab.com/group/sub/project/-/merge_requests/4");
  });
});

describe("GitLab remotes", () => {
  const recognize = (url: string) => recognizeRemoteWith(definition, url);

  it("keeps an HTTP port in the base URL and drops an SSH one", () => {
    expect(recognize("https://gitlab.com:8443/group/repo.git")).toEqual({
      kind: "gitlab",
      name: "GitLab",
      baseUrl: "https://gitlab.com:8443",
    });
    expect(recognize("ssh://git@gitlab.example.test:24/group/repo.git")).toEqual({
      kind: "gitlab",
      name: "GitLab Self-Hosted",
      baseUrl: "https://gitlab.example.test",
    });
    expect(recognize("gitlab@gitlab.example.com:group/project.git")?.baseUrl).toBe(
      "https://gitlab.example.com",
    );
  });
});

describe("GitLab repository keys", () => {
  const registry = makeSourceControlDefinitionRegistry([definition]);

  it.each([
    "git@gitlab.com:Group/Sub/Project.git",
    "ssh://git@altssh.gitlab.com:443/Group/Sub/Project.git",
  ])("names %s on gitlab.com, where its merge requests live", (remoteUrl) => {
    const canonicalKey = registry.repositoryKeyFromRemote(remoteUrl);
    expect(canonicalKey).toBe("gitlab.com/group/sub/project");
    const link = parse("https://gitlab.com/group/sub/project/-/merge_requests/5")!;
    expect(
      definition.isChangeRequestInRepository(
        {
          canonicalKey,
          displayName: "group/sub/project",
          locator: { source: "git-remote", remoteName: "origin", remoteUrl },
        },
        link,
      ),
    ).toBe(true);
    expect(registry.changeRequestHost({ canonicalKey }, "gitlab")).toBe("gitlab.com");
  });

  it.each([
    ["the web name", "team/app", "gitlab/team/app", true, false],
    ["the name saved before", "team/app", "team/app", true, false],
    ["a name that is also another project's", "gitlab/team/app", "gitlab/team/app", false, true],
  ])("below /gitlab, finds an SSH checkout by %s", (_, remote, repository, isOwn, isAmbiguous) => {
    const identity = {
      canonicalKey: `code.example.com/${remote}`,
      displayName: `gitlab/${remote}`,
      serverPath: "gitlab",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: `git@code.example.com:${remote}.git`,
      },
    };
    const link = { host: "code.example.com", repository, number: 7 };
    expect(definition.isChangeRequestInRepository(identity, link)).toBe(isOwn);
    expect(definition.isAmbiguousRepository?.(identity, repository)).toBe(isAmbiguous);
  });

  // Threads look their issues up by this name, so changing it hides every link stored with it.
  it.each([
    ["gitlab/Team/App", "gitlab", "code.example.com/gitlab/team/app", "gitlab/Team/App"],
    ["gitlab/Team/App", "gitlab", "code.example.com/team/app", "Team/App"],
    ["gitlab/gitlab/app", "gitlab", "code.example.com/gitlab/app", "gitlab/app"],
    [
      "gitlab/gitlab/team/app",
      "gitlab",
      "code.example.com/gitlab/team/app",
      "gitlab/gitlab/team/app",
    ],
  ])(
    "files the issues of %s below %s, whose remote is %s, under %s",
    (displayName, serverPath, canonicalKey, scope) => {
      expect(definition.issueScope({ displayName, canonicalKey, serverPath })).toBe(scope);
    },
  );
});

describe("GitLab media URLs", () => {
  const SECRET = ["66dbcd21", "ec5d24ed", "6ea22517", "6098d52b"].join("");
  const media = (url: string) => definition.mediaUrl(new URL(url));
  const apiUrl = (url: string) => {
    const upload = parseGitLabUpload(new URL(url));
    return upload && gitLabUploadApiUrl(upload);
  };

  it("fetches a project upload from one canonical URL through the upload API", () => {
    expect(media(`https://gitlab.com/team/app/uploads/${SECRET}/my%20shot.mp4?x=1#t=2`)).toEqual({
      fetchUrl: `https://gitlab.com/team/app/uploads/${SECRET}/my%20shot.mp4`,
      fileName: "my shot.mp4",
      immutable: true,
    });
    expect(apiUrl(`https://gitlab.example.com/group/sub/project/uploads/${SECRET}/a.png`)).toBe(
      `https://gitlab.example.com/api/v4/projects/group%2Fsub%2Fproject/uploads/${SECRET}/a.png`,
    );
    expect(apiUrl(`https://gitlab.example.com:8443/-/project/42/uploads/${SECRET}/a.mp4`)).toBe(
      `https://gitlab.example.com:8443/api/v4/projects/42/uploads/${SECRET}/a.mp4`,
    );
  });

  it("claims nothing but a project upload over https", () => {
    for (const url of [
      `http://gitlab.com/team/app/uploads/${SECRET}/a.png`,
      `https://user:pw@gitlab.com/team/app/uploads/${SECRET}/a.png`,
      `https://gitlab.com/uploads/${SECRET}/a.png`,
      `https://gitlab.com/team/app/-/uploads/${SECRET}/a.png`,
      `https://gitlab.com/uploads/-/system/user/avatar/1/avatar.png`,
      `https://gitlab.com/team/app/uploads/not-a-secret/a.png`,
    ]) {
      expect(media(url), url).toBeNull();
    }
  });
});
