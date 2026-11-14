import type { VcsStatusRemoteResult, VcsStatusResult } from "@t2code/contracts/git";
import { SourceControlProviderKind } from "@t2code/contracts/sourceControl";
import { describe, expect, it } from "vite-plus/test";

import { applyGitStatusStreamEvent, branchNameFromTitle, formatGeneratedBranchName, isBareGitConfig, isTemporaryWorktreeBranch, normalizeGitRemoteUrl, parseGitRemoteRepository, parseOriginUrlFromGitConfig, resolveAutoFeatureBranchName, sanitizeFeatureBranchName, WORKTREE_BRANCH_PREFIX, buildGeneratedWorktreeBranchName, buildTemporaryWorktreeBranchName, flattenTemporaryWorktreeBranchName, sanitizeWorktreeBranchPrefix, temporaryWorktreeBranchPrefixes } from "./git.ts";

describe("normalizeGitRemoteUrl", () => {
  it.each([
    ["/home/me/project/.git", "/home/me/project/.git"],
    ["/home/me/project/.git/", "/home/me/project/%2Egit"],
    ["/project/.git", "/project/.git"],
  ])("matches SCP checkout path %s to SSH URL path %s", (scpPath, sshPath) => {
    expect(normalizeGitRemoteUrl(`git@forge.example:${scpPath}`)).toBe(
      normalizeGitRemoteUrl(`ssh://git@forge.example${sshPath}`),
    );
  });

  it.each(["/team//repo.git", "team//repo.git", "team//repo%2Egit"])(
    "matches SCP path %s to its SSH URL with a repeated separator",
    (path) => {
      expect(normalizeGitRemoteUrl(`git@forge.example:${path}`)).toBe(
        normalizeGitRemoteUrl("ssh://git@forge.example/team//repo.git"),
      );
    },
  );

  it.each(["git@forge.example://", "[::1]:///"])("keeps the fallback for %s", (prefix) => {
    expect(normalizeGitRemoteUrl(`${prefix}team/repo.git`)).toBe(`${prefix}team/repo`);
  });

  it("decodes percent-encoded SCP paths like their ssh:// spelling", () => {
    expect(normalizeGitRemoteUrl("git@ssh.dev.azure.com:v3/Org/My%20Project/My%20Repo")).toBe(
      normalizeGitRemoteUrl("ssh://git@ssh.dev.azure.com/v3/Org/My%20Project/My%20Repo"),
    );
  });

  it("canonicalizes equivalent GitHub remotes across protocol variants", () => {
    expect(normalizeGitRemoteUrl("git@github.com:T2Tools/T2Code.git")).toBe(
      "github.com/ashutoshpw/t2code",
    );
    expect(normalizeGitRemoteUrl("https://github.com/T2Tools/T2Code.git")).toBe(
      "github.com/ashutoshpw/t2code",
    );
    expect(normalizeGitRemoteUrl("ssh://git@github.com/T2Tools/T2Code")).toBe(
      "github.com/ashutoshpw/t2code",
    );
    expect(normalizeGitRemoteUrl("https://github.com/T3Tools/T3Code.git?view=compact")).toBe(
      "github.com/t3tools/t3code",
    );
    expect(normalizeGitRemoteUrl("https://github.com/T3Tools/T3Code.git#section")).toBe(
      "github.com/t3tools/t3code",
    );
    expect(normalizeGitRemoteUrl("https://code.example.test/team/%C3%84pp.git")).toBe(
      normalizeGitRemoteUrl("git@code.example.test:team/Äpp.git"),
    );
    for (const remote of ["git@gitlab.bücher.de:grp/proj.git", "ssh://gitlab.bücher.de/grp/proj"]) {
      expect(normalizeGitRemoteUrl(remote)).toBe("gitlab.xn--bcher-kva.de/grp/proj");
    }
    expect(normalizeGitRemoteUrl("ssh://git@code.example.test/owner/repo.git.git")).toBe(
      normalizeGitRemoteUrl("git@code.example.test:owner/repo.git.git"),
    );
  });

  it.each([
    "git@[2001:db8::1]:team/repo.git",
    "[2001:db8::1]:team/repo.git",
    "git@[2001:DB8:0::1]:team/repo.git",
  ])("canonicalizes an IPv6 SCP remote like its SSH URL: %s", (remote) => {
    expect(normalizeGitRemoteUrl(remote)).toBe(
      normalizeGitRemoteUrl("ssh://git@[2001:db8::1]/team/repo.git"),
    );
  });

  it("preserves nested group paths for providers like GitLab", () => {
    expect(normalizeGitRemoteUrl("git@gitlab.com:T2Tools/platform/T2Code.git")).toBe(
      "gitlab.com/t2tools/platform/t2code",
    );
    expect(normalizeGitRemoteUrl("https://gitlab.com/T2Tools/platform/T2Code.git")).toBe(
      "gitlab.com/t2tools/platform/t2code",
    );
  });

  it("drops explicit ports from URL-shaped remotes", () => {
    expect(normalizeGitRemoteUrl("https://gitlab.company.com:8443/team/project.git")).toBe(
      "gitlab.company.com/team/project",
    );
    expect(normalizeGitRemoteUrl("ssh://git@gitlab.company.com:2222/team/project.git")).toBe(
      "gitlab.company.com/team/project",
    );
  });
  it("keys a remote helper's address without its login", () => {
    expect(
      normalizeGitRemoteUrl("helper::https://deploy:s3cr3ttok@git.example.com/team/repo.git"),
    ).toBe("helper::git.example.com/team/repo");
    expect(normalizeGitRemoteUrl("Helper::ftp://deploy:s3cr3ttok@git.example.com/repo.git")).toBe(
      "helper::ftp://git.example.com/repo",
    );
    expect(
      parseGitRemoteRepository("helper::https://deploy:s3cr3ttok@git.example.com/team/repo"),
    ).toBe(null);
  });


  it("normalizes SCP-like remotes with non-git SSH users", () => {
    expect(normalizeGitRemoteUrl("gitlab@gitlab.example.com:group/project.git")).toBe(
      "gitlab.example.com/group/project",
    );
    expect(normalizeGitRemoteUrl("deploy@bitbucket.org:workspace/repo.git")).toBe(
      "bitbucket.org/workspace/repo",
    );
    expect(normalizeGitRemoteUrl("code.example.test:team/repo.git")).toBe(
      "code.example.test/team/repo",
    );
    expect(normalizeGitRemoteUrl("git@code.example.test:/team/repo.git")).toBe(
      "code.example.test/team/repo",
    );
    expect(normalizeGitRemoteUrl("C:/repos/project")).toBe("c:/repos/project");
    expect(normalizeGitRemoteUrl("git@x:team/project.git")).toBe("x/team/project");
    expect(normalizeGitRemoteUrl("alice+ci@github.com:Owner/Repo.git")).toBe(
      "github.com/owner/repo",
    );
    expect(normalizeGitRemoteUrl("alice@corp.com@github.com:Owner/Repo.git")).toBe(
      "github.com/owner/repo",
    );
  });

  it("keys an SCP-like remote with spaces in its path like its URL spelling", () => {
    expect(normalizeGitRemoteUrl("git@forge.example:team/My Repo.git")).toBe(
      normalizeGitRemoteUrl("ssh://git@forge.example/team/My Repo.git"),
    );
    expect(normalizeGitRemoteUrl("forge.example:team/My Repo.git")).toBe(
      "forge.example/team/my%20repo",
    );
  });

  it("keys a one-segment URL remote by what names the repository", () => {
    expect(normalizeGitRemoteUrl("https://deploy:s3cr3ttok@git.example.com/Repo.git")).toBe(
      "https://git.example.com/repo",
    );
    expect(normalizeGitRemoteUrl("https://alice@corp.com:s3cr3ttok@git.example.com/repo.git")).toBe(
      "https://git.example.com/repo",
    );
    expect(normalizeGitRemoteUrl("https://0123abcd@git.example.com/repo.git?key=0123abcd#x")).toBe(
      "https://git.example.com/repo",
    );
    expect(normalizeGitRemoteUrl("ftp://deploy:s3cr3ttok@git.example.com/team/repo.git")).toBe(
      "ftp://git.example.com/team/repo",
    );
    expect(normalizeGitRemoteUrl("ssh://git:s3cr3ttok@git.example.com:2222/repo.git")).toBe(
      "ssh://git@git.example.com:2222/repo",
    );
    expect(normalizeGitRemoteUrl("ssh://alice@corp.com:s3cr3ttok@git.example.com/repo.git")).toBe(
      "ssh://alice@corp.com@git.example.com/repo",
    );
    expect(normalizeGitRemoteUrl("ssh://git@git.example.com/repo.git")).toBe(
      "ssh://git@git.example.com/repo",
    );
    expect(normalizeGitRemoteUrl("https://git.example.com/repo.git")).toBe(
      "https://git.example.com/repo",
    );
    expect(normalizeGitRemoteUrl("https://git.example.com/repo@v2.git")).toBe(
      "https://git.example.com/repo@v2",
    );
    expect(normalizeGitRemoteUrl("/srv/git/Repo.git")).toBe("/srv/git/repo");
  });
});

describe("parseGitRemoteRepository", () => {
  it("drops an encoded .git suffix like a literal one", () => {
    expect(parseGitRemoteRepository("ssh://git@gitlab.com/team/repo%2Egit")).toEqual({
      host: "gitlab.com",
      path: "team/repo",
    });
    // A non-bare repository's `.git` directory names the checkout it sits in.
    for (const remote of [
      "ssh://me@myserver/home/me/project/.git",
      "ssh://me@myserver/home/me/project/%2Egit/",
    ]) {
      expect(parseGitRemoteRepository(remote)).toEqual({
        host: "myserver",
        path: "home/me/project",
      });
    }
  });

  it("gives an Azure DevOps repository the same key over SSH as over HTTPS", () => {
    expect(normalizeGitRemoteUrl("git@ssh.dev.azure.com:v3/T2Tools/Platform/T2Code")).toBe(
      "dev.azure.com/t2tools/platform/_git/t2code",
    );
    expect(normalizeGitRemoteUrl("ssh://git@ssh.dev.azure.com:22/v3/T2Tools/Platform/T2Code")).toBe(
      "dev.azure.com/t2tools/platform/_git/t2code",
    );
    expect(
      normalizeGitRemoteUrl("https://T2Tools@dev.azure.com/T2Tools/Platform/_git/T2Code"),
    ).toBe("dev.azure.com/t2tools/platform/_git/t2code");
  });

  it("puts the organization back in the host on the name dev.azure.com replaced", () => {
    expect(
      normalizeGitRemoteUrl("T2Tools@vs-ssh.visualstudio.com:v3/T2Tools/Platform/T2Code"),
    ).toBe("t2tools.visualstudio.com/platform/_git/t2code");
    expect(normalizeGitRemoteUrl("https://T2Tools.visualstudio.com/Platform/_git/T2Code")).toBe(
      "t2tools.visualstudio.com/platform/_git/t2code",
    );
  });

  it("leaves an Azure SSH host it cannot read as the path it was given", () => {
    expect(normalizeGitRemoteUrl("git@ssh.dev.azure.com:v4/T2Tools/Platform/T2Code")).toBe(
      "ssh.dev.azure.com/v4/t2tools/platform/t2code",
    );
    expect(normalizeGitRemoteUrl("git@ssh.dev.azure.com:v3/T2Tools/T2Code")).toBe(
      "ssh.dev.azure.com/v3/ashutoshpw/t2code",
    );
  });
});

describe("isBareGitConfig", () => {
  it("reads Git's numeric booleans without accepting invalid or overflowing values", () => {
    for (const value of [
      "true",
      "yes",
      "on",
      "1",
      "2",
      "-1",
      "+1",
      "01",
      "0x10",
      "1k",
      "1m",
      "1g",
      "2147483647",
      "-2147483648",
    ]) {
      expect(isBareGitConfig(`[core]\nbare = ${value}\n`), value).toBe(true);
    }
    for (const value of [
      "false",
      "no",
      "off",
      "0",
      "-0",
      "00",
      "0x0",
      "0k",
      "08",
      "1.5",
      "2no",
      "2g",
      "2147483648",
      "-2147483649",
    ]) {
      expect(isBareGitConfig(`[core]\nbare = ${value}\n`), value).toBe(false);
    }
    expect(isBareGitConfig("[core]\nbare = 2\nbare = 0\n")).toBe(false);
    expect(isBareGitConfig("[core]\nbare = false\nbare = -2\n")).toBe(true);
    expect(isBareGitConfig('[core]\nbare = " 1"\n')).toBe(true);
    expect(isBareGitConfig('[core]\nbare = "1 "\n')).toBe(false);
  });

  it("keeps reading past U+2028 and U+2029 inside comments", () => {
    expect(isBareGitConfig("[core] # note\u2028more\nbare = true\n")).toBe(true);
    expect(isBareGitConfig("[core]\nbare # note\u2029more\n")).toBe(true);
  });

  it("reads continued bare values after comments and at end of input", () => {
    const config = ["[core] bare = false # ignored backslash \\", 'bare = "tr\\', 'ue"'].join("\n");

    expect(isBareGitConfig(config)).toBe(true);
    expect(isBareGitConfig("[core]\nbare = tr\\\nue\\")).toBe(true);
    expect(isBareGitConfig('[core]\nbare = "true\\')).toBe(false);
    expect(isBareGitConfig('[core]\nbare = "true\\\n')).toBe(false);
  });
});

describe("parseOriginUrlFromGitConfig", () => {
  it("reads the origin url and ignores other remotes", () => {
    const config = [
      "[core]",
      "\trepositoryformatversion = 0",
      '[remote "upstream"]',
      "\turl = https://github.com/other/repo.git",
      '[remote "origin"]',
      "\turl = git@github.com:pingdotgg/t3code.git",
      "\tfetch = +refs/heads/*:refs/remotes/origin/*",
      '[branch "main"]',
      "\tremote = origin",
    ].join("\n");
    expect(parseOriginUrlFromGitConfig(config)).toBe("git@github.com:pingdotgg/t3code.git");
  });

  it("strips inline comments and quotes from the url value", () => {
    expect(
      parseOriginUrlFromGitConfig(
        '[remote "origin"]\n\turl = https://github.com/acme/repo.git # mirror\n',
      ),
    ).toBe("https://github.com/acme/repo.git");
    expect(
      parseOriginUrlFromGitConfig('[remote "origin"]\n\turl = "git@github.com:acme/repo.git"\n'),
    ).toBe("git@github.com:acme/repo.git");
    for (const newline of ["\n", "\r\n"]) {
      for (const comment of ["#", ";"]) {
        const config = [
          '[remote "upstream"]',
          `url = https://github.com/other/repo.git ${comment} ignored backslash \\`,
          '[remote "origin"]',
          `url = https://github.com/acme/repo.git ${comment} ignored backslash \\`,
          `${comment} ignored backslash \\`,
          '[remote "fork"]',
          "url = https://github.com/me/repo.git",
        ].join(newline);
        expect(parseOriginUrlFromGitConfig(config)).toBe("https://github.com/acme/repo.git");
      }
    }
  });

  it("accepts legacy dotted headers, header comments, and line continuations", () => {
    expect(parseOriginUrlFromGitConfig("[remote.origin]\n\turl = git@github.com:a/b.git\n")).toBe(
      "git@github.com:a/b.git",
    );
    expect(parseOriginUrlFromGitConfig("[remote.Origin]\n\turl = git@github.com:a/b.git\n")).toBe(
      "git@github.com:a/b.git",
    );
    expect(
      parseOriginUrlFromGitConfig(
        '[remote "Origin"]\n\turl = git@github.com:x/y.git\n[remote "origin"]\n\turl = git@github.com:a/b.git\n',
      ),
    ).toBe("git@github.com:a/b.git");
    expect(
      parseOriginUrlFromGitConfig('[remote "origin"] # primary\n\turl = git@github.com:a/b.git\n'),
    ).toBe("git@github.com:a/b.git");
    expect(
      parseOriginUrlFromGitConfig(
        '[remote "origin"]\n\turl = https://github.com/acme/\\\n\t\trepo.git\n',
      ),
    ).toBe("https://github.com/acme/\t\trepo.git");
  });

  it.each(["\u2028", "\u2029"])(
    "preserves Unicode line separators in remote urls: %j",
    (separator) => {
      const url = `ssh://git@forge.example/org/first${separator}last.git${separator}`;
      for (const gap of ["\n", "\r\n", " "]) {
        expect(parseOriginUrlFromGitConfig(`[remote "origin"]${gap}url = ${url}\n`)).toBe(url);
        expect(parseOriginUrlFromGitConfig(`[remote "origin"]${gap}url = "${url}"\n`)).toBe(url);
      }
    },
  );

  // A quadratic trim blocks for tens of seconds here, well past the test timeout.
  it("trims long whitespace runs in linear time", () => {
    const url = "ssh://git@forge.example/org/repo.git";
    const padding = " ".repeat(200_000);
    expect(
      parseOriginUrlFromGitConfig(`[remote "origin"]\nurl = ${padding}${url}${padding}\n`),
    ).toBe(url);
  });

  it("reads settings on the remote header line", () => {
    const upstream = '\n[remote "upstream"]\n\turl = https://github.com/other/source.git\n';
    expect(
      parseOriginUrlFromGitConfig(`[remote "origin"] url = git@github.com:a/b.git${upstream}`),
    ).toBe("git@github.com:a/b.git");
    expect(parseOriginUrlFromGitConfig("[remote.Origin]url=git@github.com:a/b.git\n")).toBe(
      "git@github.com:a/b.git",
    );
    expect(
      parseOriginUrlFromGitConfig(
        `[remote "origin"] fetch = +refs/heads/*:refs/remotes/origin/*\n\turl = git@github.com:a/b.git${upstream}`,
      ),
    ).toBe("git@github.com:a/b.git");
  });

  it.each(["upstream", String.raw`team\"mirror`])(
    "falls back to the first remote when there is no origin: %s",
    (remoteName) => {
      const config = [
        `[remote "${remoteName}"]`,
        "\turl = https://github.com/acme/repo.git",
        '[remote "fork"]',
        "\turl = https://github.com/me/repo.git",
      ].join("\n");
      expect(parseOriginUrlFromGitConfig(config)).toBe("https://github.com/acme/repo.git");
    },
  );
  it("forgets only the remote whose URL list Git resets", () => {
    const config = [
      '[remote "origin"]',
      "url = https://example.com/acme/old.git",
      '[remote "upstream"]',
      "url = https://example.com/acme/upstream.git",
      '[remote "origin"]',
      "url =",
    ].join("\n");
    expect(parseOriginUrlFromGitConfig(config)).toBe("https://example.com/acme/upstream.git");
    const moved = [
      config,
      "url = https://example.com/acme/new.git",
      "url = https://example.com/acme/mirror.git",
    ].join("\n");
    expect(parseOriginUrlFromGitConfig(moved)).toBe("https://example.com/acme/new.git");
    expect(parseOriginUrlFromGitConfig(`${moved}\nurl = " " # keep`)).toBe(
      "https://example.com/acme/new.git",
    );
    expect(parseOriginUrlFromGitConfig(`${moved}\nurl = "" # clear`)).toBe(
      "https://example.com/acme/upstream.git",
    );
  });

  it("decodes the escapes Git writes into config values", () => {
    const config = '[remote "origin"]\n\turl = "/srv/a\\tb\\nc\\bd\\\\e\\"f.git"';
    expect(parseOriginUrlFromGitConfig(config)).toBe('/srv/a\tb\nc\bd\\e"f.git');
  });

  it("handles whitespace around quotes as Git does", () => {
    for (const [value, expected] of [
      ['" /srv/a b "', " /srv/a b "],
      ['"" /srv/y', "/srv/y"],
      ['/srv/z ""', "/srv/z "],
      ["/srv/a\tb", "/srv/a b"],
      ['/srv/a   "" b', "/srv/a    b"],
      ['"\\t/srv/t" # note', "\t/srv/t"],
      ["/srv/q   # note", "/srv/q"],
    ]) {
      const config = `[remote "origin"]\n\turl = ${value}`;
      expect(parseOriginUrlFromGitConfig(config), value).toBe(expected);
    }
  });

  it("reads no origin from a whitespace-only first URL", () => {
    for (const value of ['" "', '"\\t"']) {
      const config = `[remote "origin"]\n\turl = ${value}\n\turl = https://github.com/example/second.git`;
      expect(parseOriginUrlFromGitConfig(config), value).toBeNull();
    }
  });

  it("reads a remote header that follows a UTF-8 BOM", () => {
    const config = '\uFEFF[remote "origin"]\n\turl = https://github.com/acme/repo.git';
    expect(parseOriginUrlFromGitConfig(config)).toBe("https://github.com/acme/repo.git");
  });

});
describe("refSearchMatches", () => {
  it("matches composed and decomposed accents and keeps literal matches", () => {
    expect(refSearchMatches("fix/cafe\u0301", "CAF\u00c9")).toBe(true);
    expect(refSearchMatches("fix/caf\u00e9", "cafe\u0301")).toBe(true);
    expect(refSearchMatches("fix/caf\u00e9\u0327", "caf\u00e9")).toBe(true);
    expect(refSearchMatches("feat/caf\u00e9-bar", "cafe-bar")).toBe(true);
  });
});


describe("isTemporaryWorktreeBranch", () => {
  it("matches generated temporary worktree refs", () => {
    expect(isTemporaryWorktreeBranch(`${WORKTREE_BRANCH_PREFIX}/deadbeef`)).toBe(true);
    expect(isTemporaryWorktreeBranch(` ${WORKTREE_BRANCH_PREFIX}/deadbeef `)).toBe(true);
    expect(isTemporaryWorktreeBranch(`${WORKTREE_BRANCH_PREFIX}/DEADBEEF`)).toBe(true);
  });

  it("normalizes a UUID-shaped random callback to the canonical 8-hex form", () => {
    expect(buildTemporaryWorktreeBranchName(() => "f4ae4e0e-f971-4d48-b4f2-9cf0aa54ab12")).toBe(
      `${WORKTREE_BRANCH_PREFIX}/f4ae4e0e`,
    );
  });

  it("matches legacy t3code temporary worktree refs", () => {
    expect(isTemporaryWorktreeBranch("t2code/deadbeef")).toBe(true);
    expect(isTemporaryWorktreeBranch("t3code-deadbeef")).toBe(true);
    expect(isTemporaryWorktreeBranch("t2code/f4ae4e0e-f971-4d48-b4f2-9cf0aa54ab12")).toBe(true);
    expect(
      isTemporaryWorktreeBranch(`${WORKTREE_BRANCH_PREFIX}/f4ae4e0e-f971-4d48-b4f2-9cf0aa54ab12`),
    ).toBe(false);
  });

  it("rejects UUID-shaped refs that are not RFC 4122 v4", () => {
    expect(isTemporaryWorktreeBranch("t2code/f4ae4e0e-f971-1d48-b4f2-9cf0aa54ab12")).toBe(false);
    expect(isTemporaryWorktreeBranch("t2code/f4ae4e0e-f971-4d48-c4f2-9cf0aa54ab12")).toBe(false);
  });

  it("matches the flat fallback used when a plain t3 branch exists", () => {
    const flat = flattenTemporaryWorktreeBranchName(`${WORKTREE_BRANCH_PREFIX}/deadbeef`);
    expect(flat).toBe(`${WORKTREE_BRANCH_PREFIX}-deadbeef`);
    expect(isTemporaryWorktreeBranch(flat)).toBe(true);
    expect(isTemporaryWorktreeBranch(`${WORKTREE_BRANCH_PREFIX}-deadbeef-extra`)).toBe(false);
    expect(isTemporaryWorktreeBranch(`${WORKTREE_BRANCH_PREFIX}-feature`)).toBe(false);
    expect(flattenTemporaryWorktreeBranchName("t2code/f4ae4e0e-f971-4d48-b4f2-9cf0aa54ab12")).toBe(
      `${WORKTREE_BRANCH_PREFIX}-f4ae4e0e`,
    );
    expect(flattenTemporaryWorktreeBranchName("t3code-deadbeef")).toBe(
      `${WORKTREE_BRANCH_PREFIX}-deadbeef`,
    );
    expect(flattenTemporaryWorktreeBranchName("t2code/deadbeef")).toBe(
      `${WORKTREE_BRANCH_PREFIX}-deadbeef`,
    );
  });

  it("rejects non-temporary refName names", () => {
    expect(isTemporaryWorktreeBranch(`${WORKTREE_BRANCH_PREFIX}/feature/demo`)).toBe(false);
    expect(isTemporaryWorktreeBranch("main")).toBe(false);
    expect(isTemporaryWorktreeBranch(`${WORKTREE_BRANCH_PREFIX}/deadbeef-extra`)).toBe(false);
  });

  it("still recognizes the legacy t3code prefix without configuration", () => {
    expect(isTemporaryWorktreeBranch("t2code/deadbeef")).toBe(true);
    expect(isTemporaryWorktreeBranch("t2code/f4ae4e0e-f971-4d48-b4f2-9cf0aa54ab12")).toBe(true);
    expect(isTemporaryWorktreeBranch("t2code/feature/demo")).toBe(false);
  });

  it("recognizes a configured custom prefix alongside the defaults", () => {
    const prefixes = temporaryWorktreeBranchPrefixes("acme");
    expect(isTemporaryWorktreeBranch("acme/deadbeef", prefixes)).toBe(true);
    expect(isTemporaryWorktreeBranch(`${WORKTREE_BRANCH_PREFIX}/deadbeef`, prefixes)).toBe(true);
    expect(isTemporaryWorktreeBranch("t2code/deadbeef", prefixes)).toBe(true);
    expect(isTemporaryWorktreeBranch("acme/feature/demo", prefixes)).toBe(false);
    // A custom prefix equal to a default never duplicates or displaces.
    expect(temporaryWorktreeBranchPrefixes(WORKTREE_BRANCH_PREFIX)).toEqual([
      WORKTREE_BRANCH_PREFIX,
      "t3code",
    ]);
  });

  it("sanitizes configured prefixes to a single safe path segment", () => {
    expect(sanitizeWorktreeBranchPrefix("Acme Corp")).toBe("acme-corp");
    expect(sanitizeWorktreeBranchPrefix("--weird--prefix--")).toBe("weird-prefix");
    expect(sanitizeWorktreeBranchPrefix("has/slashes")).toBe("has-slashes");
    expect(sanitizeWorktreeBranchPrefix("")).toBe(WORKTREE_BRANCH_PREFIX);
    expect(sanitizeWorktreeBranchPrefix("///")).toBe(WORKTREE_BRANCH_PREFIX);
    expect(sanitizeWorktreeBranchPrefix("x".repeat(40))).toBe("x".repeat(32));
  });

  it("builds a generated branch name under the configured prefix", () => {
    expect(buildGeneratedWorktreeBranchName("Fix Toast Copy")).toBe(
      `${WORKTREE_BRANCH_PREFIX}/fix-toast-copy`,
    );
    expect(buildGeneratedWorktreeBranchName("refs/heads/Feature/Demo", "acme")).toBe(
      "acme/feature/demo",
    );
    expect(buildGeneratedWorktreeBranchName(`${WORKTREE_BRANCH_PREFIX}/already`, "acme")).toBe(
      "acme/already",
    );
    expect(buildGeneratedWorktreeBranchName("!!!")).toBe(`${WORKTREE_BRANCH_PREFIX}/update`);
  });
});

describe("applyGitStatusStreamEvent", () => {
  it("treats a remote-only update as a repository when local state is missing", () => {
    const remote: VcsStatusRemoteResult = {
      hasUpstream: true,
      aheadCount: 2,
      behindCount: 1,
      pr: null,
    };

    expect(applyGitStatusStreamEvent(null, { _tag: "remoteUpdated", remote })).toEqual({
      isRepo: true,
      hasPrimaryRemote: false,
      isDefaultRef: false,
      refName: null,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: true,
      aheadCount: 2,
      behindCount: 1,
      pr: null,
    });
  });

  it("preserves local-only fields when applying a remote update", () => {
    const current: VcsStatusResult = {
      isRepo: true,
      sourceControlProvider: {
        kind: SourceControlProviderKind.make("github"),
        name: "GitHub",
        baseUrl: "https://github.com",
      },
      hasPrimaryRemote: true,
      isDefaultRef: false,
      refName: "feature/demo",
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [{ path: "src/demo.ts", insertions: 1, deletions: 0 }],
        insertions: 1,
        deletions: 0,
      },
      hasUpstream: false,
      aheadCount: 0,
      behindCount: 0,
      pr: null,
    };

    const remote: VcsStatusRemoteResult = {
      hasUpstream: true,
      aheadCount: 2,
      behindCount: 1,
      pr: null,
    };

    expect(applyGitStatusStreamEvent(current, { _tag: "remoteUpdated", remote })).toEqual({
      ...current,
      hasUpstream: true,
      aheadCount: 2,
      behindCount: 1,
      pr: null,
    });
  });
});

describe("sanitizeFeatureBranchName", () => {
  it("sanitizes an explicit namespace before preserving it", () => {
    expect(sanitizeFeatureBranchName(' "FIX//Calendar recruitment filter" ')).toBe(
      "fix/calendar-recruitment-filter",
    );
  });

  // regression: #15615 generated branch namespaces are preserved
  it.each([
    ["refine toolbar", "feature/refine-toolbar"],
    [" /?. / ", "feature/update"],
    ["fix///", "feature/fix"],
  ])("keeps the fallback for unprefixed input %s", (input, expected) => {
    expect(sanitizeFeatureBranchName(input)).toBe(expected);
  });

  it("keeps accented letters as their plain letters", () => {
    expect(sanitizeFeatureBranchName("fix/Añadir validación del café")).toBe(
      "fix/anadir-validacion-del-cafe",
    );
  });

  it("keeps words with letters that have no Unicode decomposition whole", () => {
    expect(sanitizeFeatureBranchName("Größe der Straße korrigieren")).toBe(
      "feature/grosse-der-strasse-korrigieren",
    );
    expect(sanitizeFeatureBranchName("fix/Đặt tên")).toBe("fix/dat-ten");
    expect(sanitizeFeatureBranchName("Napraw błąd w żółtym przycisku")).toBe(
      "feature/napraw-blad-w-zoltym-przycisku",
    );
  });
});

describe("resolveAutoFeatureBranchName", () => {
  it("resolves case-insensitive collisions within the generated namespace", () => {
    expect(
      resolveAutoFeatureBranchName(
        ["FIX/refine-toolbar", "fix/refine-toolbar-2"],
        "fix/refine-toolbar",
      ),
    ).toBe("fix/refine-toolbar-3");
  });

  // regression: #15615 generated branch namespaces are preserved
  it.each([
    ["fix/name", ["fix"], "fix-2/name"],
    ["fix/name", ["fix/name/sub", "FIX/name-2/sub", "fix/name-3-extra/sub"], "fix/name-3"],
    ["fix/name", ["fix", "fix-2/name/sub"], "fix-2/name-2"],
  ])("resolves %s against namespace blockers %j", (preferredBranch, existingNames, expected) => {
    expect(resolveAutoFeatureBranchName(existingNames, preferredBranch)).toBe(expected);
  });
});

describe("branchNameFromTitle", () => {
  it.each([
    [
      "Fix the login redirect when the session has expired",
      "fix-the-login-redirect-when-the-session",
    ],
    ["Größe in src/ui.ts", "grosse-in-src-ui-ts"],
    // Letters that a name would lose, or none at all.
    ["修复 login", null],
    ["#1234", null],
  ])("names %j", (title, expected) => {
    expect(branchNameFromTitle(title)).toBe(expected);
  });
});

describe("formatGeneratedBranchName", () => {
  it.each([
    [" Team / Jules.lock/", "Team/Jules-lock/add-search"],
    ["Équipe/ışık", "Equipe/isik/add-search"],
  ])("normalizes invalid static prefix %s", (prefix, expected) => {
    expect(
      formatGeneratedBranchName("Add Search", { mode: "static", prefix, instructions: "" }),
    ).toBe(expected);
  });
  it("uses the model's semantic prefix without the stored static prefix", () => {
    expect(
      formatGeneratedBranchName("feat/Add Search", {
        mode: "semantic",
        prefix: "t3code",
        instructions: "",
      }),
    ).toBe("feat/add-search");
  });
});
