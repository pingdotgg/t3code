import * as Cause from "effect/Cause";
import { EnvironmentId, FilesystemBrowseError } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  defaultNewProjectsDirectoryPlaceholder,
  extractBrowseRepositoryStatus,
  getInitialProjectDirectoryBrowseQuery,
  getProjectDirectoryGitCheckPath,
  normalizeSelectedProjectDirectory,
  resolveFolderBrowserInitialEnvironmentId,
  validateProjectDirectorySetting,
} from "./projectDirectories.ts";

describe("projectDirectories", () => {
  it("formats default newProjectsDirectory placeholder relative to host home even when customized", () => {
    expect(defaultNewProjectsDirectoryPlaceholder(null)).toBe("~/.agentvela/projects");
    expect(
      defaultNewProjectsDirectoryPlaceholder({
        homeDirectory: "/home/alice",
        newProjectsRoot: "/home/alice/.agentvela/projects",
        settings: { newProjectsDirectory: "" },
      }),
    ).toBe("~/.agentvela/projects");
    expect(
      defaultNewProjectsDirectoryPlaceholder({
        homeDirectory: "/home/alice",
        newProjectsRoot: "/data/custom-repos",
        keybindingsConfigPath: "/home/alice/.agentvela/keybindings.json",
        settings: { newProjectsDirectory: "/data/custom-repos" },
      }),
    ).toBe("~/.agentvela/projects");
    expect(
      defaultNewProjectsDirectoryPlaceholder({
        homeDirectory: "C:\\Users\\Alice",
        newProjectsRoot: "c:\\users\\alice\\.agentvela\\projects",
        settings: { newProjectsDirectory: "" },
      }),
    ).toBe("~\\.agentvela\\projects");
    expect(
      defaultNewProjectsDirectoryPlaceholder({
        homeDirectory: "/home/alice",
        newProjectsRoot: "/srv/agentvela/projects",
      }),
    ).toBe("/srv/agentvela/projects");
  });

  it("computes initial browse queries for newProjectsDirectory and addProjectBaseDirectory", () => {
    expect(
      getInitialProjectDirectoryBrowseQuery({
        settingKey: "newProjectsDirectory",
        currentSetting: "",
      }),
    ).toBe("~/");
    expect(
      getInitialProjectDirectoryBrowseQuery({
        settingKey: "newProjectsDirectory",
        currentSetting: "~/codes",
      }),
    ).toBe("~/codes/");
    expect(
      getInitialProjectDirectoryBrowseQuery({
        settingKey: "newProjectsDirectory",
        currentSetting: "/data/projects/",
      }),
    ).toBe("/data/projects/");
    expect(
      getInitialProjectDirectoryBrowseQuery({
        settingKey: "addProjectBaseDirectory",
        currentSetting: "Desktop/dev",
      }),
    ).toBe("~/Desktop/dev/");
  });

  it("validates newProjectsDirectory and addProjectBaseDirectory inputs", () => {
    expect(
      validateProjectDirectorySetting({
        settingKey: "newProjectsDirectory",
        value: "  ~/codes/  ",
        platform: "Linux",
      }),
    ).toEqual({ ok: true, value: "~/codes" });
    expect(
      validateProjectDirectorySetting({
        settingKey: "newProjectsDirectory",
        value: "   ",
        platform: "Linux",
      }),
    ).toEqual({ ok: true, value: "" });
    expect(
      validateProjectDirectorySetting({
        settingKey: "newProjectsDirectory",
        value: "foo/bar",
        platform: "Linux",
      }),
    ).toEqual({
      ok: false,
      error: "Enter an absolute path or a path starting with ~.",
    });
    expect(
      validateProjectDirectorySetting({
        settingKey: "newProjectsDirectory",
        value: "C:\\Projects",
        platform: "Linux",
      }),
    ).toEqual({
      ok: false,
      error: "Windows-style paths are only supported on Windows environments.",
    });
    expect(
      validateProjectDirectorySetting({
        settingKey: "newProjectsDirectory",
        value: "~\\codes",
        platforms: ["Linux", "Win32"],
      }),
    ).toEqual({
      ok: false,
      error: "Windows-style paths are only supported on Windows environments.",
    });
    expect(
      validateProjectDirectorySetting({
        settingKey: "newProjectsDirectory",
        value: "/Users/dev/codes",
        platforms: ["Linux", "Win32"],
      }),
    ).toEqual({
      ok: false,
      error: "POSIX root paths are not supported on Windows environments. Use ~/ or a drive path.",
    });
    expect(
      validateProjectDirectorySetting({
        settingKey: "newProjectsDirectory",
        value: "C:\\Projects\\",
        platform: "Win32",
      }),
    ).toEqual({ ok: true, value: "C:\\Projects" });
    expect(
      validateProjectDirectorySetting({
        settingKey: "addProjectBaseDirectory",
        value: "~/",
        platform: "Linux",
      }),
    ).toEqual({ ok: true, value: "" });
    expect(normalizeSelectedProjectDirectory("~/")).toBe("~");
    expect(normalizeSelectedProjectDirectory("~/", "addProjectBaseDirectory")).toBe("");
    expect(normalizeSelectedProjectDirectory("/")).toBe("/");
  });

  it("builds git check paths only for valid host-anchored newProjectsDirectory values", () => {
    expect(getProjectDirectoryGitCheckPath("", "Linux")).toBeNull();
    expect(getProjectDirectoryGitCheckPath("relative/dir", "Linux")).toBeNull();
    expect(getProjectDirectoryGitCheckPath("C:\\Projects", "Linux")).toBeNull();
    expect(getProjectDirectoryGitCheckPath("~/codes", "Linux")).toBe("~/codes/");
    expect(getProjectDirectoryGitCheckPath("/data/repo", "Linux")).toBe("/data/repo/");
  });

  it("extracts repositoryRoot from browse results and missing-path browse errors", () => {
    expect(
      extractBrowseRepositoryStatus({
        data: { parentPath: "/repo", entries: [], repositoryRoot: "/repo" },
        failure: null,
      }),
    ).toEqual({ repositoryRoot: "/repo", pathMissing: false });

    const missingInsideRepo = new FilesystemBrowseError({
      partialPath: "/repo/future/",
      failure: "read_directory_failed",
      parentPath: "/repo/future",
      pathMissing: true,
      repositoryRoot: "/repo",
    });
    expect(
      extractBrowseRepositoryStatus({
        data: null,
        failure: Cause.fail(missingInsideRepo),
      }),
    ).toEqual({ repositoryRoot: "/repo", pathMissing: true });
    expect(
      extractBrowseRepositoryStatus({
        data: null,
        failure: missingInsideRepo,
      }),
    ).toEqual({ repositoryRoot: "/repo", pathMissing: true });
  });

  it("picks preferred environment when available and falls back to first connected host", () => {
    const hostA = EnvironmentId.make("env-a");
    const hostB = EnvironmentId.make("env-b");
    const hosts = [{ environmentId: hostA }, { environmentId: hostB }];
    expect(resolveFolderBrowserInitialEnvironmentId(hosts, hostB)).toBe(hostB);
    expect(resolveFolderBrowserInitialEnvironmentId(hosts, EnvironmentId.make("env-c"))).toBe(
      hostA,
    );
    expect(resolveFolderBrowserInitialEnvironmentId([], hostA)).toBeNull();
  });
});
