import { describe, expect, it } from "vite-plus/test";

import { definition, parsePullRequestUrl } from "./definition.ts";

describe("TanStack Source definition", () => {
  it("reads pull requests and commits only on its own host", () => {
    expect(
      definition.parseCommitUrl?.(
        new URL(
          "https://source.tanstack.com/@TanStack/router/commit/cebaf84a4fe3776f27359ef1d978f0650d6b0e51",
        ),
      ),
    ).toMatchObject({ repository: "tanstack/router" });
    for (const url of [
      "https://github.com/TanStack/router/pull/1",
      "https://source.tanstack.com.evil.test/@TanStack/router/pull/1",
      "https://source.tanstack.com/@TanStack/router/pull/0",
    ])
      expect(parsePullRequestUrl(url), url).toBeNull();
    // Some clients send the owner's `@` percent-encoded.
    expect(
      definition.parseIssueUrl?.(new URL("https://source.tanstack.com/%40TanStack/ai/issues/12")),
    ).toEqual({ host: "source.tanstack.com", scope: "tanstack/ai", key: "12" });
  });

  it("files a private pull request's companion link under the public repository", () => {
    expect(
      parsePullRequestUrl("https://source.tanstack.com/@acme/web.private/pull/42"),
    ).toMatchObject({
      host: "source.tanstack.com",
      repository: "acme/web",
      number: 42,
      repositoryUrl: "https://source.tanstack.com/@acme/web",
    });
    expect(
      definition.changeRequestUrl({
        host: "source.tanstack.com",
        repository: "acme/web.private",
        number: 42,
        webUrl: "https://source.tanstack.com/@acme/web.private",
      }),
    ).toBe("https://source.tanstack.com/@acme/web/pull/42");
  });

  it("matches public links to a private companion checkout, on its own host only", () => {
    const identity = {
      canonicalKey: "source.tanstack.com/acme/web.private",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://source.tanstack.com/@acme/web.private.git",
      },
      displayName: "acme/web.private",
      owner: "acme",
      name: "web.private",
    };
    const inRepository = (link: Parameters<typeof definition.isChangeRequestInRepository>[1]) =>
      definition.isChangeRequestInRepository(identity, link);
    expect(inRepository(parsePullRequestUrl("https://source.tanstack.com/@acme/web/pull/1")!)).toBe(
      true,
    );
    const commit = (repository: string) =>
      definition.parseCommitUrl!(
        new URL(
          `https://source.tanstack.com/@${repository}/commit/cebaf84a4fe3776f27359ef1d978f0650d6b0e51`,
        ),
      )!;
    expect(inRepository(commit("acme/web"))).toBe(true);
    expect(inRepository(commit("acme/web.private"))).toBe(true);
    expect(inRepository(commit("acme/api"))).toBe(false);
    expect(inRepository({ host: "github.com", repository: "acme/web", number: 1 })).toBe(false);
  });

  it.each(["@tanstack/router", "tanstack/router.private"])(
    "keys %s as the API's owner/name",
    (repository) => {
      expect(definition.canonicalRepositoryKey?.(`source.tanstack.com/${repository}`)).toBe(
        "source.tanstack.com/tanstack/router",
      );
      expect(definition.canonicalRepositoryKey?.(`github.com/${repository}`)).toBeNull();
    },
  );

  it("claims repository assets on its own host, so private ones load through the server", () => {
    const media = (url: string) => definition.mediaUrl?.(new URL(url)) ?? null;
    const expected = {
      fetchUrl: "https://source.tanstack.com/acme/app.private/assets/shots/home.png",
      fileName: "home.png",
    };
    expect(media("https://source.tanstack.com/@acme/app.private/assets/shots/home.png")).toEqual(
      expected,
    );
    expect(media("https://SOURCE.tanstack.com/%40acme/app.private/assets/shots/home.png")).toEqual(
      expected,
    );
    expect(media("https://source.tanstack.com/acme/app/assets/hero.png?v=3&x=1")).toEqual({
      fetchUrl: "https://source.tanstack.com/acme/app/assets/hero.png?v=3",
      fileName: "hero.png",
    });
    for (const url of [
      "http://source.tanstack.com/acme/app/assets/hero.png",
      "https://source.tanstack.com:8443/acme/app/assets/hero.png",
      "https://source.tanstack.com.evil.test/acme/app/assets/hero.png",
      "https://github.com/acme/app/assets/hero.png",
      "https://source.tanstack.com/acme/app/blob/main/hero.png",
      "https://source.tanstack.com/acme/app/assets/",
    ])
      expect(media(url), url).toBeNull();
  });

  it("reads repository URLs from page routes with or without an @ owner marker", () => {
    const repoUrl = (url: string) => definition.repositoryUrlFromPage?.(new URL(url)) ?? null;
    for (const [pageUrl, expected] of [
      [
        "https://source.tanstack.com/TanStack/router/tree/main",
        "https://source.tanstack.com/TanStack/router",
      ],
      [
        "https://source.tanstack.com/TanStack/router/blob/main/README.md",
        "https://source.tanstack.com/TanStack/router",
      ],
      [
        "https://source.tanstack.com/TanStack/router/pull/8871",
        "https://source.tanstack.com/TanStack/router",
      ],
      [
        "https://source.tanstack.com/TanStack/router/issues/8870",
        "https://source.tanstack.com/TanStack/router",
      ],
      [
        "https://source.tanstack.com/TanStack/router/commit/cebaf84a4fe3776f27359ef1d978f0650d6b0e51",
        "https://source.tanstack.com/TanStack/router",
      ],
      [
        "https://source.tanstack.com/@TanStack/router/pull/3",
        "https://source.tanstack.com/@TanStack/router",
      ],
      [
        "https://source.tanstack.com/%40TanStack/router/tree/main",
        "https://source.tanstack.com/@TanStack/router",
      ],
    ] as const) {
      expect(repoUrl(pageUrl), pageUrl).toBe(expected);
    }
    for (const pageUrl of [
      "https://source.tanstack.com/TanStack/router/settings",
      "https://source.tanstack.com/@TanStack/router/settings",
      "https://source.tanstack.com/TanStack/router/pull/",
      "https://source.tanstack.com/@/router/tree/main",
      "https://source.tanstack.com/@a@b/router/tree/main",
      "https://source.tanstack.com/%41TanStack/router/tree/main",
      "https://source.tanstack.com/api/v1/repos/TanStack/router",
      "https://source.tanstack.com/TanStack/router",
      "https://github.com/TanStack/router/tree/main",
    ]) {
      expect(repoUrl(pageUrl), pageUrl).toBeNull();
    }
  });
});
