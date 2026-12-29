import {
  makeSourceControlDefinitionRegistry,
  recognizeRemoteWith,
} from "@t3tools/source-control-core/shared/definition";
import { describe, expect, it } from "vite-plus/test";

import { definition } from "./definition.ts";

const parse = (url: string) => definition.parseChangeRequestUrl(new URL(url));

describe("Bitbucket change request URLs", () => {
  it("reads a pull request on Bitbucket hosts", () => {
    expect(
      definition.isChangeRequestReference(
        "https://bitbucket.org/workspace/repo/pull-requests/5/diff",
      ),
    ).toBe(true);
    expect(parse("https://bitbucket.org/workspace/repo/pull-requests/5/diff")).toEqual({
      host: "bitbucket.org",
      repository: "workspace/repo",
      number: 5,
      repositoryUrl: "https://bitbucket.org/workspace/repo",
    });
    expect(parse("https://code.bitbucket.example.test/team/repo/pull-requests/6")).toMatchObject({
      host: "code.bitbucket.example.test",
      number: 6,
    });
  });
});

describe("Bitbucket commit URLs", () => {
  const sha = "a".repeat(40);
  const parseCommit = (url: string) => definition.parseCommitUrl(new URL(url));

  it("reads pull request commit URLs and rejects ranges or non-Bitbucket hosts", () => {
    expect(
      parseCommit(`https://bitbucket.org/Workspace/Repo/pull-requests/5/commits/${sha}`),
    ).toEqual({
      host: "bitbucket.org",
      repository: "workspace/repo",
      sha,
    });
    for (const url of [
      `https://bitbucket.org/workspace/repo/pull-requests/5/commits/${sha}..${sha}`,
      `https://bitbucket.org/workspace/repo/pull-requests/5/commits`,
      `https://example.test/workspace/repo/pull-requests/5/commits/${sha}`,
    ]) {
      expect(parseCommit(url), url).toBeNull();
    }
  });
});

describe("Bitbucket remotes", () => {
  const recognize = (url: string) => recognizeRemoteWith(definition, url);

  it("recognises bitbucket.org and hosts with a bitbucket label", () => {
    expect(recognize("git@bitbucket.org:workspace/repo.git")).toEqual({
      kind: "bitbucket",
      name: "Bitbucket",
      baseUrl: "https://bitbucket.org",
    });
    expect(recognize("https://bitbucket.example.com/workspace/repo.git")?.name).toBe(
      "Bitbucket Self-Hosted",
    );
    expect(recognize("https://notbitbucket.example.com/workspace/repo.git")).toBeNull();
  });

  it.each(["git@ssh.bitbucket.org:workspace/repo.git"])(
    "recognises Bitbucket Cloud's SSH host in %s",
    (url) => {
      expect(recognize(url)).toEqual({
        kind: "bitbucket",
        name: "Bitbucket",
        baseUrl: "https://bitbucket.org",
      });
    },
  );
});

describe("Bitbucket repository keys", () => {
  const registry = makeSourceControlDefinitionRegistry([definition]);

  it.each(["git@bitbucket.org:Workspace/Repo.git", "git@ssh.bitbucket.org:Workspace/Repo.git"])(
    "names %s on bitbucket.org, where its pull requests live",
    (remoteUrl) => {
      const canonicalKey = registry.repositoryKeyFromRemote(remoteUrl);
      expect(canonicalKey).toBe("bitbucket.org/workspace/repo");
      const link = parse("https://bitbucket.org/workspace/repo/pull-requests/5")!;
      expect(
        definition.isChangeRequestInRepository(
          {
            canonicalKey,
            displayName: "workspace/repo",
            locator: { source: "git-remote", remoteName: "origin", remoteUrl },
          },
          link,
        ),
      ).toBe(true);
    },
  );
});

describe("Bitbucket repository page URLs", () => {
  const repositoryUrl = (url: string) => definition.repositoryUrlFromPage(new URL(url));

  it("reads the repository from raw, annotate, diff and file history pages", () => {
    for (const page of [
      "raw/main/README.md",
      "annotate/main/README.md",
      "diff/README.md?diff1=aaaaaaa&diff2=bbbbbbb",
      "history-node/main/README.md",
    ]) {
      expect
        .soft(repositoryUrl(`https://bitbucket.org/workspace/repo/${page}`), page)
        .toBe("https://bitbucket.org/workspace/repo");
    }
  });

  it("keeps repositories and workspaces named after a page", () => {
    for (const url of [
      "https://bitbucket.org/workspace/raw",
      "https://bitbucket.org/workspace/diff.git",
      "https://bitbucket.org/annotate/repo",
      "https://bitbucket.org/workspace/repo.git",
    ]) {
      expect.soft(repositoryUrl(url), url).toBe(url);
    }
    expect(repositoryUrl("https://bitbucket.org/raw/diff/src/main/README.md")).toBe(
      "https://bitbucket.org/raw/diff",
    );
    expect(repositoryUrl("https://bitbucket.example.test/scm/ops/raw")).toBeNull();
  });
});
