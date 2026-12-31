import { describe, expect, it } from "vite-plus/test";

import {
  cloneUrlForProtocol,
  cloneUrlRepositoryPath,
  withoutRemoteUrlCredentials,
} from "./cloneUrl.ts";

describe("withoutRemoteUrlCredentials", () => {
  it.each([
    ["https://user:pa@ss@git.example.com/repo.git?token=1", "https://git.example.com/repo.git"],
    ["ssh://git@git.example.com/repo.git", "ssh://git@git.example.com/repo.git"],
    ["ssh://git:pa@ss@git.example.com:2222/repo.git", "ssh://git@git.example.com:2222/repo.git"],
    ["git+ssh://git:secret@git.example.com/repo.git", "git+ssh://git@git.example.com/repo.git"],
    ["ssh+git://git:secret@git.example.com/repo.git", "ssh+git://git@git.example.com/repo.git"],
    ["notssh://token@git.example.com/repo.git", "notssh://git.example.com/repo.git"],
    ["sshx://token@git.example.com/repo.git", "sshx://git.example.com/repo.git"],
    ["ftp://user:secret@git.example.com/repo.git", "ftp://git.example.com/repo.git"],
    ["ftps://user:secret@git.example.com/repo.git", "ftps://git.example.com/repo.git"],
    ["git://git.example.com/repo.git", "git://git.example.com/repo.git"],
    ["ftp://git.example.com/repo.git?token=1", "ftp://git.example.com/repo.git"],
    [
      "ssh://git:secret@git.example.com/repo.git?token=1",
      "ssh://git@git.example.com/repo.git?token=1",
    ],
    ["ftp://user:pa#ss@git.example.com/repo.git", "ftp://git.example.com/repo.git"],
    ["ftp://user:pa?ss@git.example.com/repo.git", "ftp://git.example.com/repo.git"],
    ["https://user:pa#ss@git.example.com/repo.git", "https://git.example.com/repo.git"],
    ["ssh://git:pa#ss@git.example.com/repo.git", "ssh://git@git.example.com/repo.git"],
    ["ssh://git:pa?ss@git.example.com/repo.git", "ssh://git@git.example.com/repo.git"],
    ["ssh://git@git.example.com/repo.git?x=1", "ssh://git@git.example.com/repo.git?x=1"],
    ["  https://user:secret@git.example.com/repo.git", "https://git.example.com/repo.git"],
    ["git@git.example.com:team/repo.git", "git@git.example.com:team/repo.git"],
    [
      "helper::https://user:secret@git.example.com/repo.git",
      "helper::https://git.example.com/repo.git",
    ],
    [
      "helper::ftp://user:secret@git.example.com/repo.git",
      "helper::ftp://git.example.com/repo.git",
    ],
  ])("cleans %s", (remote, expected) => {
    expect(withoutRemoteUrlCredentials(remote)).toBe(expected);
  });
});

describe("cloneUrlForProtocol", () => {
  it.each([
    "git@ssh.dev.azure.com:v3/Fabrikam/Project1/fab_repo",
    "git@ssh.dev.azure.com:v3/Fabrikam/Project1/fab_repo/",
  ])("uses Azure's HTTPS host and repository path for %s", (url) => {
    expect(cloneUrlForProtocol(url, "https")).toBe(
      "https://dev.azure.com/Fabrikam/Project1/_git/fab_repo",
    );
  });

  it.each([
    [
      "https://dev.azure.com/Fabrikam/Project1/_git/fab_repo",
      "git@ssh.dev.azure.com:v3/Fabrikam/Project1/fab_repo",
    ],
    [
      "https://dev.azure.com/Fabrikam/Project1/_git/fab_repo/",
      "git@ssh.dev.azure.com:v3/Fabrikam/Project1/fab_repo",
    ],
    [
      "https://Fabrikam@dev.azure.com/Fabrikam/Project1/_git/fab_repo",
      "git@ssh.dev.azure.com:v3/Fabrikam/Project1/fab_repo",
    ],
    [
      "https://dev.azure.com/Fabrikam/_git/MyProject",
      "git@ssh.dev.azure.com:v3/Fabrikam/MyProject/MyProject",
    ],
  ])("uses Azure's SSH host and repository path for %s", (url, expected) => {
    expect(cloneUrlForProtocol(url, "ssh")).toBe(expected);
  });

  it("switches legacy visualstudio.com remotes between Azure's SSH and HTTPS forms", () => {
    expect(
      cloneUrlForProtocol("https://Fabrikam.visualstudio.com/Project1/_git/fab_repo", "ssh"),
    ).toBe("Fabrikam@vs-ssh.visualstudio.com:v3/Fabrikam/Project1/fab_repo");
    expect(
      cloneUrlForProtocol(
        "https://Fabrikam.visualstudio.com/DefaultCollection/Project1/_git/fab_repo",
        "ssh",
      ),
    ).toBe("Fabrikam@vs-ssh.visualstudio.com:v3/Fabrikam/Project1/fab_repo");
    expect(
      cloneUrlForProtocol(
        "https://Fabrikam.visualstudio.com/DefaultCollection/_git/MyProject",
        "ssh",
      ),
    ).toBe("Fabrikam@vs-ssh.visualstudio.com:v3/Fabrikam/MyProject/MyProject");
    expect(cloneUrlForProtocol("https://Fabrikam.visualstudio.com/_git/MyProject", "ssh")).toBe(
      "Fabrikam@vs-ssh.visualstudio.com:v3/Fabrikam/MyProject/MyProject",
    );
    expect(
      cloneUrlForProtocol(
        "Fabrikam@vs-ssh.visualstudio.com:v3/Fabrikam/Project1/fab_repo",
        "https",
      ),
    ).toBe("https://Fabrikam.visualstudio.com/Project1/_git/fab_repo");
  });

  it("switches Bitbucket Cloud between its SSH and HTTPS hosts", () => {
    expect(cloneUrlForProtocol("https://bitbucket.org/workspace/repo.git", "ssh")).toBe(
      "git@ssh.bitbucket.org:workspace/repo.git",
    );
    expect(cloneUrlForProtocol("git@ssh.bitbucket.org:workspace/repo.git", "https")).toBe(
      "https://bitbucket.org/workspace/repo.git",
    );
    expect(
      cloneUrlForProtocol("ssh://git@altssh.bitbucket.org:443/workspace/repo.git", "https"),
    ).toBe("https://bitbucket.org/workspace/repo.git");
  });

  it("switches SSH-over-443, explicit default-port, and uppercase-scheme URLs", () => {
    expect(cloneUrlForProtocol("ssh://git@ssh.github.com:443/pingdotgg/t3code.git", "https")).toBe(
      "https://github.com/pingdotgg/t3code.git",
    );
    expect(cloneUrlForProtocol("ssh://git@SSH.GITHUB.COM:443/pingdotgg/t3code.git", "https")).toBe(
      "https://github.com/pingdotgg/t3code.git",
    );
    expect(cloneUrlForProtocol("ssh://git@altssh.gitlab.com:443/group/sub/repo.git", "https")).toBe(
      "https://gitlab.com/group/sub/repo.git",
    );
    expect(cloneUrlForProtocol("ssh://git@github.com:22/pingdotgg/t3code.git", "https")).toBe(
      "https://github.com/pingdotgg/t3code.git",
    );
    expect(
      cloneUrlForProtocol("ssh://git@ssh.dev.azure.com:22/v3/Fabrikam/Project1/fab_repo", "https"),
    ).toBe("https://dev.azure.com/Fabrikam/Project1/_git/fab_repo");
    expect(cloneUrlForProtocol("https://github.com:443/pingdotgg/t3code.git", "ssh")).toBe(
      "git@github.com:pingdotgg/t3code.git",
    );
    expect(cloneUrlForProtocol("http://git.example.com:80/owner/repo.git", "ssh")).toBe(
      "git@git.example.com:owner/repo.git",
    );
    expect(cloneUrlForProtocol("SSH://git@ssh.github.com:443/pingdotgg/t3code.git", "https")).toBe(
      "https://github.com/pingdotgg/t3code.git",
    );
    expect(cloneUrlForProtocol("HTTPS://github.com:443/pingdotgg/t3code.git", "ssh")).toBe(
      "git@github.com:pingdotgg/t3code.git",
    );
    expect(cloneUrlForProtocol("HTTP://git.example.com:80/owner/repo.git", "ssh")).toBe(
      "git@git.example.com:owner/repo.git",
    );
  });

  it.each([
    ["ssh://git@github.com:2222/pingdotgg/t3code.git", "https"],
    ["ssh://git@github.com:443/pingdotgg/t3code.git", "https"],
    ["ssh://git@ssh.github.com:2222/pingdotgg/t3code.git", "https"],
    ["ssh://git@ssh.bitbucket.org:443/workspace/repo.git", "https"],
    ["https://github.com:8443/pingdotgg/t3code.git", "ssh"],
    ["https://github.com:80/pingdotgg/t3code.git", "ssh"],
    ["http://git.example.com:443/owner/repo.git", "ssh"],
  ] as const)("does not rewrite custom-port URL %s to %s", (url, protocol) => {
    expect(cloneUrlForProtocol(url, protocol)).toBeNull();
  });

  it("switches between scp-style SSH and HTTPS", () => {
    expect(cloneUrlForProtocol("git@github.com:pingdotgg/t3code.git", "https")).toBe(
      "https://github.com/pingdotgg/t3code.git",
    );
    expect(cloneUrlForProtocol("https://github.com/pingdotgg/t3code.git", "ssh")).toBe(
      "git@github.com:pingdotgg/t3code.git",
    );
    expect(cloneUrlForProtocol("ssh://git@gitlab.com/group/sub/repo.git", "https")).toBe(
      "https://gitlab.com/group/sub/repo.git",
    );
    expect(cloneUrlForProtocol("git@[2001:db8::1]:org/repo.git", "https")).toBe(
      "https://[2001:db8::1]/org/repo.git",
    );
    expect(cloneUrlForProtocol("[2001:db8::1]:org/repo.git", "https")).toBe(
      "https://[2001:db8::1]/org/repo.git",
    );
    expect(cloneUrlForProtocol("ssh://git@[2001:db8::1]/org/repo.git", "https")).toBe(
      "https://[2001:db8::1]/org/repo.git",
    );
    expect(cloneUrlForProtocol("https://[2001:db8::1]/org/repo.git", "ssh")).toBe(
      "git@[2001:db8::1]:org/repo.git",
    );
    for (const [literal, encoded] of [
      ["my repo.git", "my%20repo.git"],
      ["repo%20name.git", "repo%2520name.git"],
      ["repo#1?.git", "repo%231%3F.git"],
    ]) {
      const scp = `git@host.example:team/${literal}`;
      const https = `https://host.example/team/${encoded}`;
      expect(cloneUrlForProtocol(https, "ssh")).toBe(scp);
      expect(cloneUrlForProtocol(scp, "https")).toBe(https);
      expect(cloneUrlForProtocol(`ssh://git@host.example/team/${encoded}`, "https")).toBe(https);
    }
    expect(cloneUrlForProtocol("ssh://git@host.example/team/repo%20name#1?.git", "https")).toBe(
      "https://host.example/team/repo%20name%231%3F.git",
    );
    expect(cloneUrlForProtocol("ssh://git@host.example/team/my spec#100%.git", "https")).toBe(
      "https://host.example/team/my%20spec%23100%25.git",
    );
  });

  it.each([
    "git@host.example:~/repo",
    "git@host.example:~git/repo.git",
    "git@git.sr.ht:../other/repo.git",
    "ssh://git@host.example/~git/repo.git",
    "ssh://git@host.example/%7Egit/repo.git",
  ])("does not rewrite the home-relative path of %s to HTTPS", (url) => {
    expect(cloneUrlForProtocol(url, "https")).toBeNull();
  });

  it.each([
    ["git@git.example.org:~owner/repo", "https://git.example.org/~owner/repo"],
    [
      "ssh://me@git.launchpad.net/~owner/project/+git/repo",
      "https://git.launchpad.net/~owner/project/+git/repo",
    ],
  ])("still rewrites the ~owner path of %s to HTTPS", (url, expected) => {
    expect(cloneUrlForProtocol(url, "https")).toBe(expected);
  });

  it("keeps the URL as is for its own protocol and drops HTTPS credentials on switch", () => {
    expect(cloneUrlForProtocol("https://token@github.com/a/b.git", "https")).toBe(
      "https://token@github.com/a/b.git",
    );
    expect(cloneUrlForProtocol("https://token@github.com/a/b.git", "ssh")).toBe(
      "git@github.com:a/b.git",
    );
  });
});

describe("cloneUrlRepositoryPath", () => {
  it("derives portable clone folders from URI and SCP paths", () => {
    for (const segment of [
      "CON",
      "nul.txt",
      "COM1",
      "LPT0",
      "com¹",
      "CONIN$",
      "conout$",
      "aux .txt",
      "repo.",
      "repo ",
    ]) {
      expect(cloneUrlRepositoryPath(`https://github.com/${segment}/repo.git`)).toBeNull();
      expect(cloneUrlRepositoryPath(`https://${segment}/owner/repo.git`)).toBeNull();
      expect(cloneUrlRepositoryPath(`https://github.com/owner/${segment}.git`)).toBeNull();
    }
    expect(cloneUrlRepositoryPath("https://github.com/acme/repo.git")).toBe("github.com/acme/repo");
    expect(cloneUrlRepositoryPath("ssh://git@gitlab.com:2222/group/sub/repo.git")).toBe(
      "gitlab.com/group/sub/repo",
    );
    expect(cloneUrlRepositoryPath("C:/repos/project.git")).toBeNull();
    for (const prefix of ["https://host.example/", "ssh://git@host.example/"]) {
      expect(cloneUrlRepositoryPath(`${prefix}Research%20Tools/r%C3%A9sum%C3%A9.git`)).toBe(
        "host.example/Research Tools/résumé",
      );
      expect(cloneUrlRepositoryPath(`${prefix}team/repo%2520name.git`)).toBe(
        "host.example/team/repo%20name",
      );
      expect(cloneUrlRepositoryPath(`${prefix}team/%2e%2e/repo.git`)).toBeNull();
      expect(cloneUrlRepositoryPath(`${prefix}team/repo%20.git`)).toBeNull();
      expect(cloneUrlRepositoryPath(`${prefix}team/bad%FF.git`)).toBeNull();
    }
    expect(cloneUrlRepositoryPath("git@forge.example:team#1/spec#2026.git")).toBe(
      "forge.example/team#1/spec#2026",
    );
    expect(cloneUrlRepositoryPath("ssh://git@forge.example/team#1/spec#2026.git")).toBe(
      "forge.example/team#1/spec#2026",
    );
    expect(
      cloneUrlRepositoryPath("ssh://git@forge.example:2222/team#1/spec#2026.git?ref=main"),
    ).toBe("forge.example/team#1/spec#2026");
    expect(cloneUrlRepositoryPath("ssh://git@forge.example/team/spec#100%.git")).toBe(
      "forge.example/team/spec#100%",
    );
    expect(cloneUrlRepositoryPath("https://forge.example/team/spec.git#readme")).toBe(
      "forge.example/team/spec",
    );
    expect(cloneUrlRepositoryPath("git@host.example:team/repo%20name.git")).toBe(
      "host.example/team/repo%20name",
    );
  });
});
