import { assert, describe, it } from "@effect/vitest";

import {
  forkNetworkRecord,
  gitHubApiHostForRemote,
  headRepositoryApartFrom,
  resolveGitHubRepository,
  parseGitHubRepositorySelector,
  selectGitHubBaseRepository,
} from "./gitHubRepositoryResolution.ts";

describe("selectGitHubBaseRepository", () => {
  const remotes = (...entries: ReadonlyArray<readonly [string, string]>) =>
    entries
      .flatMap(([name, url]) => [`${name}\t${url} (fetch)`, `${name}\t${url} (push)`])
      .join("\n");
  const select = (input: { remotes: string; resolved?: string }) =>
    selectGitHubBaseRepository({ resolved: "", host: "github.com", ...input });

  it("picks the repository gh reads without a prompt", () => {
    assert.deepStrictEqual(select({ remotes: remotes(["fork", "git@github.com:me/web.git"]) }), {
      owner: "me",
      name: "web",
    });
    const fork = remotes(
      ["origin", "git@github.com:me/web.git"],
      ["upstream", "https://github.com/Acme/Web.git"],
    );
    assert.deepStrictEqual(select({ remotes: fork }), { owner: "acme", name: "web" });
    assert.deepStrictEqual(select({ remotes: fork, resolved: "remote.origin.gh-resolved base" }), {
      owner: "me",
      name: "web",
    });
    assert.deepStrictEqual(
      select({ remotes: fork, resolved: "remote.origin.gh-resolved acme/other" }),
      { owner: "acme", name: "other" },
    );
    const partialClone = fork.replaceAll("(fetch)", "(fetch) [blob:none]");
    assert.deepStrictEqual(
      select({ remotes: partialClone, resolved: "remote.origin.gh-resolved base" }),
      { owner: "me", name: "web" },
    );
    assert.deepStrictEqual(
      select({
        remotes: remotes(
          ["origin", "git@github.com:me/web.git"],
          ["Upstream", "git@github.com:acme/web.git"],
        ),
      }),
      { owner: "acme", name: "web" },
    );
  });
});

describe("parseGitHubRepositorySelector", () => {
  it("drops a clone URL's .git suffix wherever the selector ends", () => {
    for (const [selector, host, name] of [
      ["https://github.com/acme/web.git", "github.com", "web"],
      ["https://github.com/acme/web.git/", "github.com", "web"],
      ["https://github.com/acme/web.git?tab=readme", "github.com", "web"],
      ["https://github.com/acme/web.git.git", "github.com", "web.git"],
      ["https://github.com/acme/web.git.git/", "github.com", "web.git"],
      ["acme/web.git/", "github.com", "web"],
      ["ghe.example.com/acme/web.git/", "ghe.example.com", "web"],
    ] as const) {
      assert.deepStrictEqual(parseGitHubRepositorySelector(selector, "github.com"), {
        host,
        owner: "acme",
        name,
      });
    }
  });

  it("reads an scp-style SSH address on its API host", () => {
    for (const [selector, expected] of [
      ["git@github.com:Acme/Web.git", { host: "github.com", owner: "Acme", name: "Web" }],
      ["git@github.com-work_user:acme/web.git", { host: "github.com", owner: "acme", name: "web" }],
      [
        "git@github.com-evil.example:acme/web.git",
        { host: "github.com-evil.example", owner: "acme", name: "web" },
      ],
      ["git@gitlab.com:acme/web.git", null],
      ["git@github.com#other:acme/web", null],
      ["git@github.com:acme/web/tree", null],
    ] as const) {
      assert.deepStrictEqual(
        parseGitHubRepositorySelector(selector, "github.com"),
        expected,
        selector,
      );
    }
    assert.deepStrictEqual(
      parseGitHubRepositorySelector("git@GHE.corp.example:acme/web.git", "ghe.corp.example"),
      { host: "ghe.corp.example", owner: "acme", name: "web" },
    );
  });
});

describe("gitHubApiHostForRemote", () => {
  it("reads an SSH alias through github.com and a real host as itself", () => {
    assert.strictEqual(gitHubApiHostForRemote("git@github:acme/web.git"), "github.com");
    assert.strictEqual(
      gitHubApiHostForRemote("git@github.example.com:a/b.git"),
      "github.example.com",
    );
    assert.strictEqual(gitHubApiHostForRemote("git@gitlab.com:a/b.git"), null);
  });
});

describe("github.com-<name> SSH aliases", () => {
  it("never maps a hostile or real DNS host onto github.com", () => {
    for (const [url, host] of [
      ["git@github.com-evil.example:acme/web.git", "github.com-evil.example"],
      ["ssh://git@github.com-evil.example/acme/web.git", "github.com-evil.example"],
      ["git@github.com.evil.example:acme/web.git", "github.com.evil.example"],
      ["git@evil-github.com:acme/web.git", null],
      ["https://github.com-scale/acme/web.git", "github.com-scale"],
    ] as const) {
      assert.strictEqual(gitHubApiHostForRemote(url), host, url);
    }
  });

  it("resolves the API host and repository from an alias remote and its host hint", () => {
    const remotes = [
      "origin\tgit@github.com-scale:scalable-so/scalablev2.git (fetch)",
      "origin\tgit@github.com-scale:scalable-so/scalablev2.git (push)",
    ].join("\n");
    const expected = {
      host: "github.com",
      locator: { host: "github.com", owner: "scalable-so", name: "scalablev2" },
    };
    for (const hostHint of ["github.com-scale", undefined]) {
      const { host, locator } = resolveGitHubRepository({
        remotes,
        resolved: "",
        hostHint,
        defaultHost: "github.com",
      });
      assert.deepStrictEqual({ host, locator }, expected);
    }
  });
});

describe("parseGitHubRepositorySelector", () => {
  it("reads host/owner/name only when the host is a plain hostname", () => {
    assert.deepStrictEqual(parseGitHubRepositorySelector("GHE.corp:8443/acme/web", "github.com"), {
      host: "ghe.corp:8443",
      owner: "acme",
      name: "web",
    });
    for (const selector of [
      "evil.com#.ghe.com/acme/web",
      "evil.com?.ghe.com/acme/web",
      "token@evil.com/acme/web",
      "evil.com\\.ghe.com/acme/web",
      "-evil.com/acme/web",
    ]) {
      assert.strictEqual(parseGitHubRepositorySelector(selector, "github.com"), null, selector);
    }
  });
});

describe("headRepositoryApartFrom", () => {
  const pick = { host: "github.com", owner: "acme", name: "template" };
  const apart = (headRemote: string, resolved = "", origin = "git@github.com:me/web.git") =>
    headRepositoryApartFrom({
      remotes: [
        { name: "origin", url: origin },
        { name: "upstream", url: "git@github.com:acme/template.git" },
      ],
      resolved,
      headRemote,
      pick,
    });
  const web = { host: "github.com", owner: "me", name: "web" };
  const record = (separate: boolean) =>
    `remote.origin.t3-fork-network ${forkNetworkRecord(separate, web, pick)}`;

  it("reads the verdict recorded for exactly this head and pick", () => {
    assert.deepStrictEqual(apart("origin"), { locator: web, separate: undefined });
    assert.deepStrictEqual(apart("origin", record(true)), { locator: web, separate: true });
    assert.deepStrictEqual(apart("origin", record(false)), { locator: web, separate: false });
    // regression: origin now points at a real fork of the pick, which the old record says nothing of
    assert.deepStrictEqual(apart("origin", record(true), "git@github.com:me/template.git"), {
      locator: { host: "github.com", owner: "me", name: "template" },
      separate: undefined,
    });
    assert.deepStrictEqual(apart("origin", record(true).replace("acme/template", "acme/other")), {
      locator: web,
      separate: undefined,
    });
    assert.strictEqual(apart("upstream", record(true)), null);
    assert.strictEqual(apart("origin", `${record(true)}\nremote.upstream.gh-resolved base`), null);
  });
});
