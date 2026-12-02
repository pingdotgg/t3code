import { assert, describe, it } from "@effect/vitest";

import * as GitCafeHosts from "./gitCafeHosts.ts";

describe("gitCafeHosts", () => {
  it("knows exactly the production and staging hosts", () => {
    assert.deepStrictEqual([...GitCafeHosts.GITCAFE_HOSTS], ["git.cafe", "staging.git.cafe"]);
    assert.isTrue(GitCafeHosts.isGitCafeHost("Git.Cafe"));
    assert.isTrue(GitCafeHosts.isGitCafeHost("staging.git.cafe"));
    for (const host of ["cafe", "evil.git.cafe", "git.cafe.example.com", "github.com"]) {
      assert.isFalse(GitCafeHosts.isGitCafeHost(host), host);
    }
  });

  it.each([
    ["https://staging.git.cafe/team/project.git/", "staging.git.cafe"],
    ["ssh@git.cafe:team/project.git", "git.cafe"],
    ["ssh@git.cafe:/team/project.git", "git.cafe"],
    ["ssh://git@git.cafe/team/project.git", "git.cafe"],
    ["ssh://git.cafe/team/project.git", "git.cafe"],
    ["ssh://git.cafe:2222/team/project.git", "git.cafe"],
    ["git.cafe:team/project.git", "git.cafe"],
    ["https://git.cafe/%74eam/project.git", "git.cafe"],
    ["https://git.cafe/team/%70roject%2Egit", "git.cafe"],
  ])("reads the host and repository of %s", (url, host) => {
    assert.deepStrictEqual(GitCafeHosts.parseGitCafeRemote(url), {
      host,
      repository: "team/project",
    });
  });

  it.each([
    "https://evil.git.cafe/team/project.git",
    "https://git.cafe/team%2Fproject.git",
    "https://git.cafe/versecafe/ashlar.git%20",
    "https://git.cafe/team/%E0%A4%A.git",
    "https://git.cafe/team/nested/project.git",
    "https://git.cafe/acme/..",
    "https://git.cafe/acme/..git",
    "https://git.cafe/acme/...git",
    "https://git.cafe/%2e%2e/admin",
    "ssh@git.cafe:../admin.git",
    "ssh://git.cafe/./.",
    "git.cafe://team/project.git",
    "team/project",
  ])("is not a GitCafe repository: %s", (url) => {
    assert.isNull(GitCafeHosts.parseGitCafeRemote(url));
  });

  it("rejects dot-segment owner and repository names in repository paths", () => {
    for (const path of [
      "acme/..",
      "../admin",
      "./.",
      "acme/.",
      "./project",
      "acme/..git",
      "acme/...git",
    ]) {
      assert.isNull(GitCafeHosts.gitCafeRepositoryPath(path), path);
    }
    assert.strictEqual(
      GitCafeHosts.gitCafeRepositoryPath("team/project.git.git"),
      "team/project.git",
    );
    assert.strictEqual(GitCafeHosts.gitCafeRepositoryPath("team.v2/app.web"), "team.v2/app.web");
  });
});
