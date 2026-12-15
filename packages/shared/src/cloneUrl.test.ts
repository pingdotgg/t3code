import { describe, expect, it } from "vite-plus/test";

import {
  cloneBaseDirectory,
  cloneUrlDestinationPath,
  cloneUrlEndpoint,
  cloneUrlForProtocol,
  cloneUrlProtocol,
  cloneUrlRepositoryPath,
  isSafeAutoCloneUrl,
  normalizeRepositorySubdirectory,
  isRepositoryFolder,
  remoteUrlPort,
  repositorySubdirectory,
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
  it.each(["git@ssh.dev.azure.com:v3/Fabrikam/Project1/fab_repo"])(
    "uses Azure's HTTPS host and repository path for %s",
    (url) => {
      expect(cloneUrlForProtocol(url, "https")).toBe(
        "https://dev.azure.com/Fabrikam/Project1/_git/fab_repo",
      );
    },
  );

  it.each([
    "https://dev.azure.com/Fabrikam/Project1/_git/fab_repo",
    "https://Fabrikam@dev.azure.com/Fabrikam/Project1/_git/fab_repo",
  ])("uses Azure's SSH host and repository path for %s", (url) => {
    expect(cloneUrlForProtocol(url, "ssh")).toBe(
      "git@ssh.dev.azure.com:v3/Fabrikam/Project1/fab_repo",
    );
  });

  it("switches Bitbucket Cloud between its SSH and HTTPS hosts", () => {
    expect(cloneUrlForProtocol("https://bitbucket.org/workspace/repo.git", "ssh")).toBe(
      "git@ssh.bitbucket.org:workspace/repo.git",
    );
    expect(cloneUrlForProtocol("git@ssh.bitbucket.org:workspace/repo.git", "https")).toBe(
      "https://bitbucket.org/workspace/repo.git",
    );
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

describe("isSafeAutoCloneUrl", () => {
  it.each([
    "https://github.com/acme/app.git",
    "https://github.com/acme/app",
    "https://github.com/acme/app/",
    "https://forge.example:8443/team/app.git",
    "https://forge.example/123",
    "https://host.example/Research%20Tools/app.git",
    "ssh://git@github.com/acme/app.git",
    "ssh://git@forge.example:2222/team/app.git",
    "ssh://forge.example/team/app.git",
    "git@github.com:acme/app.git",
    "git@forge.example:/srv/git/app.git",
    "git@[::1]:team/app.git",
  ])("accepts %s", (url) => {
    expect(isSafeAutoCloneUrl(url)).toBe(true);
  });

  it.each([
    ["empty", ""],
    ["surrounding whitespace", " https://github.com/acme/app.git"],
    ["inner whitespace", "https://github.com/acme/my app.git"],
    ["control character", "https://github.com/acme/app\u0007.git"],
    ["newline", "https://github.com/acme/app.git\nhttps://evil"],
    ["transport helper", "ext::sh -c touch% /tmp/pwned"],
    ["fd helper", "fd::17"],
    ["codecommit helper", "codecommit::us-east-1://repo"],
    ["file URL", "file:///srv/git/app.git"],
    ["plain http", "http://github.com/acme/app.git"],
    ["git protocol", "git://github.com/acme/app.git"],
    ["local path", "/srv/git/app.git"],
    ["relative path", "../app.git"],
    ["windows path", "C:/repos/app.git"],
    ["host-only SCP", "github.com:acme/app.git"],
    ["https userinfo", "https://token@github.com/acme/app.git"],
    ["https password", "https://user:secret@github.com/acme/app.git"],
    ["ssh password", "ssh://git:secret@github.com/acme/app.git"],
    ["https query", "https://github.com/acme/app.git?token=1"],
    ["https fragment", "https://github.com/acme/app.git#readme"],
    ["ssh query", "ssh://git@github.com/acme/app.git?x=1"],
    ["ssh fragment", "ssh://git@github.com/acme/app.git#x"],
    ["SCP query", "git@github.com:acme/app.git?ref=main"],
    ["SCP fragment", "git@github.com:acme/app.git#main"],
    ["option as ssh user", "ssh://-oProxyCommand=touch%20x@github.com/acme/app.git"],
    ["option as ssh host", "ssh://-oProxyCommand=touch/acme/app.git"],
    ["option as SCP user", "-oProxyCommand=x@github.com:acme/app.git"],
    ["option as SCP host", "git@-oProxyCommand=x:acme/app.git"],
    ["option as first path segment", "git@github.com:-u/app.git"],
    ["option as first ssh path segment", "ssh://git@github.com/--upload-pack=x/app.git"],
    ["option as first https path segment", "https://github.com/-x/app.git"],
    ["dot segment", "https://github.com/acme/../app.git"],
    ["encoded dot segment", "https://github.com/acme/%2e%2e/app.git"],
    ["encoded slash", "https://github.com/acme%2Fapp.git"],
    ["encoded control", "https://github.com/acme/app%0a.git"],
    ["no path", "https://github.com/"],
    ["empty segment", "https://github.com//app.git"],
    ["bad port", "ssh://git@github.com:0/acme/app.git"],
    ["port out of range", "https://github.com:70000/acme/app.git"],
    ["empty port", "ssh://git@github.com:/acme/app.git"],
    ["escape in SCP path", "git@github.com:acme/app%20x.git"],
  ])("rejects %s", (_name, url) => {
    expect(isSafeAutoCloneUrl(url)).toBe(false);
  });

  it("keeps the port that tells two repositories apart", () => {
    expect(cloneUrlEndpoint("ssh://git@Forge.example:2222/team/app.git")).toEqual({
      protocol: "ssh",
      host: "forge.example",
      port: "2222",
    });
    expect(cloneUrlEndpoint("git@forge.example:team/app.git")).toEqual({
      protocol: "ssh",
      host: "forge.example",
      port: null,
    });
    expect(cloneUrlEndpoint("ext::sh")).toBeNull();
    // A protocol's own port is no port at all, so it matches the address that leaves it out.
    expect(remoteUrlPort("ssh://git@forge.example:22/team/app.git")).toBeNull();
    expect(remoteUrlPort("https://forge.example:443/team/app.git")).toBeNull();
    expect(remoteUrlPort("ssh://git@forge.example:08443/team/app.git")).toBe("8443");
  });

  it("reads an uppercase scheme as every other helper does", () => {
    const https = "HTTPS://forge.test:8443/acme/app.git";
    expect(isSafeAutoCloneUrl(https)).toBe(true);
    expect(cloneUrlEndpoint(https)).toEqual({
      protocol: "https",
      host: "forge.test",
      port: "8443",
    });
    expect(remoteUrlPort(https)).toBe("8443");
    expect(remoteUrlPort("HTTPS://forge.test:443/acme/app.git")).toBeNull();
    expect(remoteUrlPort("HTTP://forge.test:80/acme/app.git")).toBeNull();
    expect(cloneUrlProtocol(https)).toBe("https");
    expect(cloneUrlRepositoryPath(https)).toBe("forge.test/acme/app");

    const ssh = "SSH://git@forge.test:2222/acme/app.git";
    expect(remoteUrlPort(ssh)).toBe("2222");
    expect(remoteUrlPort("SSH://git@forge.test:22/acme/app.git")).toBeNull();
    expect(cloneUrlProtocol(ssh)).toBe("ssh");
    expect(cloneUrlRepositoryPath(ssh)).toBe("forge.test/acme/app");
  });
});

describe("cloneUrlDestinationPath", () => {
  it("never gives an empty folder", () => {
    expect(cloneUrlDestinationPath("https://forge.example/123", false)).toBe("123");
    expect(cloneUrlDestinationPath("https://forge.example/123", true)).toBe("forge.example/123");
    expect(cloneUrlDestinationPath("git@github.com:acme/app.git", false)).toBe("app");
    expect(cloneUrlDestinationPath("git@github.com:acme/app.git", true)).toBe(
      "github.com/acme/app",
    );
    expect(cloneUrlDestinationPath("https://github.com/acme/CON.git", false)).toBeNull();
  });
});

describe("cloneBaseDirectory", () => {
  it.each([
    [null, "~"],
    ["", "~"],
    ["  ", "~"],
    ["~", "~"],
    ["~/dev", "~/dev"],
    ["Desktop/dev", "~/Desktop/dev"],
    ["/srv/code", "/srv/code"],
    ["C:\\code", "C:\\code"],
    ["/", null],
    ["//", null],
    ["C:\\", null],
    ["\\\\server\\share", null],
    ["./code", null],
    ["../code", null],
  ])("reads %j as %j", (setting, expected) => {
    expect(cloneBaseDirectory(setting)).toBe(expected);
  });
});

describe("normalizeRepositorySubdirectory", () => {
  it.each([
    ["apps/web", "apps/web"],
    ["apps\\web", "apps/web"],
    ["apps\\web/src", "apps/web/src"],
    ["apps//web/", "apps/web"],
    ["", ""],
  ])("normalizes %j", (value, expected) => {
    expect(normalizeRepositorySubdirectory(value)).toBe(expected);
  });

  it.each([
    "../x",
    "apps/../..",
    "/etc",
    "\\server\\share",
    "C:\\x",
    "C:x",
    "apps/CON",
    "a\u0000b",
    "a/.",
  ])("rejects %j", (value) => {
    expect(normalizeRepositorySubdirectory(value)).toBeNull();
  });
});

describe("repositorySubdirectory", () => {
  it("reads either separator on either side", () => {
    expect(repositorySubdirectory("C:\\repos\\app", "C:/repos/app/packages\\web")).toBe(
      "packages/web",
    );
    expect(repositorySubdirectory("/repos/app/", "/repos/app")).toBe("");
    expect(repositorySubdirectory("/repos/app", "/repos/apple")).toBeNull();
  });
});

describe("isRepositoryFolder", () => {
  it("matches a project's folder below its repository", () => {
    expect(isRepositoryFolder("/work/app", "/work/app", "")).toBe(true);
    expect(isRepositoryFolder("/work/app", "/work/app/packages/web", "packages/web")).toBe(true);
    expect(isRepositoryFolder("/work/app", "/work/app/packages/web", "")).toBe(false);
    expect(isRepositoryFolder("/work/app", "/work/app", "packages/web")).toBe(false);
  });

  it("matches through a symlinked prefix only by the root's name and the folder", () => {
    expect(
      isRepositoryFolder("/private/var/t/app", "/var/t/app/packages/web", "packages/web"),
    ).toBe(true);
    expect(isRepositoryFolder("/private/var/t/app", "/var/t/app", "")).toBe(true);
    expect(isRepositoryFolder("/private/var/t/app", "/var/t/other", "")).toBe(false);
    expect(isRepositoryFolder("/private/var/t/app", "/var/t/app/packages/web", "packages")).toBe(
      false,
    );
    expect(isRepositoryFolder("C:\\work\\app", "D:/mirror/app/web", "web")).toBe(true);
  });
});
