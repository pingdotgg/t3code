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

  it("builds links with the owner's @ and reads src's checkout command", () => {
    expect(
      definition.changeRequestUrl({
        host: "source.tanstack.com",
        repository: "TanStack/router",
        number: 7,
      }),
    ).toBe("https://source.tanstack.com/@TanStack/router/pull/7");
    // A stored link or an older client may name the repository as the web spells it.
    for (const repository of ["@TanStack/router", "%40TanStack/router"])
      expect(
        definition.changeRequestUrl({ host: "source.tanstack.com", repository, number: 7 }),
        repository,
      ).toBe("https://source.tanstack.com/@TanStack/router/pull/7");
    expect(definition.checkoutCommandArgument("src pr checkout 7")).toBe("7");
    expect(definition.checkoutCommandArgument("gh pr checkout 7")).toBeNull();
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

  it.each(["tanstack/router", "@tanstack/router", "%40tanstack/router", "tanstack/router.private"])(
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
});
