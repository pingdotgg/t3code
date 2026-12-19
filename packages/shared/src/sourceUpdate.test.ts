// oxlint-disable effecttsgo/global-date -- Fixed commit dates exercise the native Date input.
import { describe, expect, it } from "vite-plus/test";

import { desktopUpdateChannelOf } from "./cliRelease.ts";
import { compareSemverVersions } from "./semver.ts";
import { commitUrlOfRemote, isSourceBuildVersion, sourceBuildVersion } from "./sourceUpdate.ts";

describe("sourceUpdate", () => {
  it("links a commit on the forge a remote URL points at", () => {
    const sha = "dc69adc309";
    const expected = `https://github.com/TrogonStack/t3code/commit/${sha}`;
    expect(commitUrlOfRemote("https://github.com/TrogonStack/t3code.git", sha)).toBe(expected);
    expect(commitUrlOfRemote("https://github.com/TrogonStack/t3code", sha)).toBe(expected);
    expect(commitUrlOfRemote("git@github.com:TrogonStack/t3code.git", sha)).toBe(expected);
    expect(commitUrlOfRemote("ssh://git@github.com/TrogonStack/t3code.git", sha)).toBe(expected);
    expect(commitUrlOfRemote("/Users/me/remote.git", sha)).toBeUndefined();
  });

  it("names a build after its base version, commit day and history length", () => {
    const version = sourceBuildVersion("0.1.13", new Date("2026-12-04T23:30:00+01:00"), 4821);
    expect(version).toBe("0.1.13-source.20261204.4821");
    expect(isSourceBuildVersion(version)).toBe(true);
    expect(isSourceBuildVersion("0.1.13")).toBe(false);
    expect(isSourceBuildVersion("0.1.13-nightly.20261204.1")).toBe(false);
  });

  it("stays on the stable update channel and sorts by history", () => {
    const older = sourceBuildVersion("0.1.13", new Date("2026-12-01T00:00:00Z"), 4800);
    const newer = sourceBuildVersion("0.1.13", new Date("2026-12-04T00:00:00Z"), 4821);
    expect(desktopUpdateChannelOf(newer)).toBe("latest");
    expect(compareSemverVersions(older, newer)).toBeLessThan(0);
  });
});
