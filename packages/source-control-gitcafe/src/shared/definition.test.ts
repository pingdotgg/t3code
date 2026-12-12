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
  it("claims attachments on its own hosts as credentialed media", () => {
    const media = (url: string) => definition.mediaUrl?.(new URL(url)) ?? null;
    expect(media("https://Git.Cafe/api/attachments/attach_01m6hzm1mhene8zncba8bn5fb2?x=1")).toEqual(
      {
        fetchUrl: "https://git.cafe/api/attachments/attach_01m6hzm1mhene8zncba8bn5fb2",
        fileName: "attach_01m6hzm1mhene8zncba8bn5fb2",
        immutable: true,
      },
    );
    expect(media("https://staging.git.cafe/api/attachments/attach_one")?.fetchUrl).toBe(
      "https://staging.git.cafe/api/attachments/attach_one",
    );
    for (const url of [
      "http://git.cafe/api/attachments/attach_one",
      "https://git.cafe:8443/api/attachments/attach_one",
      "https://git.cafe.evil.test/api/attachments/attach_one",
      "https://github.com/api/attachments/attach_one",
      "https://git.cafe/api/attachments/attach_one/../../repos",
      "https://git.cafe/api/repos/team/repo",
      "https://git.cafe/avatars/one",
    ]) {
      expect(media(url), url).toBeNull();
    }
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
