import { recognizeRemoteWith } from "@t3tools/source-control-core/shared/definition";
import { describe, expect, it } from "vite-plus/test";

import { canonicalizePullRequestUrl, definition, parsePullRequestUrl } from "./definition.ts";

describe("GitCafe change request URLs", () => {
  it.each(["git.cafe"])("normalizes links for storage on %s", (host) => {
    for (const repository of ["web", "pull", "pulls"]) {
      for (const route of ["pull", "pulls"]) {
        const url = `https://${host}/Acme/${repository}/${route}/42/files?w=1#diff`;
        expect(parsePullRequestUrl(url)).toMatchObject({
          host,
          repository: `acme/${repository}`,
          number: 42,
        });
        expect(definition.isChangeRequestReference(url)).toBe(true);
        expect(canonicalizePullRequestUrl(url)).toBe(`https://${host}/acme/${repository}/pulls/42`);
      }
    }
  });

  it("preserves other URLs and rejects invalid GitCafe references", () => {
    for (const url of [
      "https://github.com/team/repo/pull/7",
      "https://forge.example/team/repo/pulls/7",
      "https://not.git.cafe/team/repo/pull/7",
      "https://git.cafe.evil.test/team/repo/pull/7",
      "https://git.cafe/tfs/collection/project/_git/repo/pullrequest/7",
      "https://git.cafe/team/repo/pull/0",
      "https://git.cafe/team/repo/pulls/9007199254740992",
      "https://staging.git.cafe/team/repo/pull/7suffix",
      "ftp://git.cafe/team/repo/pull/7",
      "not a url",
    ]) {
      expect(parsePullRequestUrl(url), url).toBeNull();
      expect(definition.isChangeRequestReference(url), url).toBe(false);
      expect(canonicalizePullRequestUrl(url), url).toBe(url);
    }
  });
});

describe("GitCafe media", () => {
  it("sends the viewer's token only to attachments on its own hosts", () => {
    const fetchUrl = (url: string) => definition.mediaUrl?.(new URL(url))?.fetchUrl;
    const attachment = "https://git.cafe/api/attachments/attach_one";
    expect(fetchUrl(`${attachment}?x=1`)).toBe(attachment);
    expect(fetchUrl(attachment.replace("https", "http"))).toBeUndefined();
    expect(fetchUrl(attachment.replace("git.cafe", "git.cafe.evil.test"))).toBeUndefined();
    expect(fetchUrl("https://git.cafe/api/repos/team/repo")).toBeUndefined();
  });
});

describe("GitCafe remotes", () => {
  it("recognises its own hosts only, without a port", () => {
    expect(recognizeRemoteWith(definition, "https://git.cafe:8443/a/b")).toEqual({
      kind: "gitcafe",
      name: "GitCafe",
      baseUrl: "https://git.cafe",
    });
    expect(recognizeRemoteWith(definition, "git@staging.git.cafe:team/repo.git")?.kind).toBe(
      "gitcafe",
    );
    expect(recognizeRemoteWith(definition, "https://cafe.example/a/b")).toBeNull();
  });
});

describe("GitCafe issue URLs", () => {
  it("parses issue links on GitCafe hosts only", () => {
    for (const host of ["git.cafe", "staging.git.cafe"]) {
      expect(
        definition.parseIssueUrl(new URL(`https://${host}/Acme/Web/issues/42#comment-1`)),
      ).toEqual({ host, scope: "acme/web", key: "42" });
    }
    expect(definition.parseIssueUrl(new URL("https://git.cafe/acme/%57eb/issues/42"))).toEqual({
      host: "git.cafe",
      scope: "acme/web",
      key: "42",
    });
    for (const url of [
      "https://github.com/acme/web/issues/42",
      "https://not.git.cafe/acme/web/issues/42",
      "https://git.cafe.evil.test/acme/web/issues/42",
      "https://git.cafe/acme/web/pull/42",
      "https://git.cafe/acme/web/issues/0",
      "https://git.cafe/acme/web/issues/42suffix",
      "https://git.cafe/acme/w%2Feb/issues/42",
      "ftp://git.cafe/acme/web/issues/42",
    ]) {
      expect(definition.parseIssueUrl(new URL(url)), url).toBeNull();
    }
  });
});

describe("GitCafe repository page URLs", () => {
  const repositoryUrl = (url: string) => definition.repositoryUrlFromPage?.(new URL(url)) ?? null;

  it("reads repository URLs from commits, releases and list pages but not reserved paths", () => {
    for (const [pageUrl, expected] of [
      ["https://git.cafe/pingdotgg/t3code/commits/main", "https://git.cafe/pingdotgg/t3code"],
      ["https://git.cafe/pingdotgg/t3code/releases", "https://git.cafe/pingdotgg/t3code"],
      ["https://git.cafe/pingdotgg/t3code#install", "https://git.cafe/pingdotgg/t3code"],
      [
        "https://alice:tok@staging.git.cafe:8443/pingdotgg/t3code/pulls/?state=open#top",
        "https://alice:tok@staging.git.cafe:8443/pingdotgg/t3code",
      ],
    ] as const) {
      expect(repositoryUrl(pageUrl), pageUrl).toBe(expected);
    }
    expect(repositoryUrl("https://git.cafe/SETTINGS/tokens/releases")).toBeNull();
  });
});
