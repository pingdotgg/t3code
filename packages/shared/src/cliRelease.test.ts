import { describe, expect, it } from "vite-plus/test";

import {
  CLI_RELEASE_CHECKSUMS_FILE,
  cliArchiveFileName,
  cliArchiveTarCommand,
  cliReleaseAssetUrl,
  cliSelfUpdateUnsupportedReason,
  latestStableCliReleaseVersion,
  parseChecksums,
} from "./cliRelease.ts";

describe("cliRelease", () => {
  it("downloads the Linux x64 CLI and checksums from the fork release", () => {
    const archive = cliArchiveFileName("1.0.0", "linux-x64");
    expect(cliReleaseAssetUrl("1.0.0", archive)).toBe(
      "https://github.com/luinbytes/l3code/releases/download/v1.0.0/l3-1.0.0-linux-x64.tar.gz",
    );
    expect(cliReleaseAssetUrl("1.0.0", CLI_RELEASE_CHECKSUMS_FILE)).toBe(
      "https://github.com/luinbytes/l3code/releases/download/v1.0.0/SHA256SUMS",
    );
  });

  it("parses sha256sum output including binary-mode markers", () => {
    const checksums = parseChecksums(
      [
        `${"a".repeat(64)}  l3-1.2.3-linux-x64.tar.gz`,
        `${"B".repeat(64)} *l3-1.2.3-win32-x64.zip`,
        "not a checksum line",
        "",
      ].join("\n"),
    );
    expect(checksums.get("l3-1.2.3-linux-x64.tar.gz")).toBe("a".repeat(64));
    expect(checksums.get("l3-1.2.3-win32-x64.zip")).toBe("b".repeat(64));
    expect(checksums.size).toBe(2);
  });

  it("extracts with the System32 bsdtar on Windows and plain tar elsewhere", () => {
    expect(cliArchiveTarCommand("linux", {})).toBe("tar");
    expect(cliArchiveTarCommand("win32", { SystemRoot: "D:\\Win" })).toBe(
      "D:\\Win\\System32\\tar.exe",
    );
    expect(cliArchiveTarCommand("win32", {})).toBe("C:\\Windows\\System32\\tar.exe");
  });

  it("picks the newest stable release, skipping drafts, prereleases and older versions", () => {
    const releases = [
      { tag_name: "v1.3.0", draft: true },
      { tag_name: "v1.2.9", prerelease: true },
      { tag_name: "v1.2.4-nightly.20260912.7" },
      { tag_name: "desktop-preview" },
      { tag_name: "v1.2.3" },
      { tag_name: "v1.10.0" },
      { tag_name: "v1.2.10" },
    ];
    expect(latestStableCliReleaseVersion(releases)).toBe("1.10.0");
    expect(latestStableCliReleaseVersion(releases.slice(0, 4))).toBeUndefined();
    expect(latestStableCliReleaseVersion([])).toBeUndefined();
  });

  it("self-updates only Linux x64 and tells other hosts to update manually", () => {
    expect(cliSelfUpdateUnsupportedReason("linux", "x64")).toBeUndefined();
    for (const [platform, arch] of [
      ["linux", "arm64"],
      ["darwin", "arm64"],
      ["win32", "x64"],
    ] as const) {
      expect(cliSelfUpdateUnsupportedReason(platform, arch)).toContain("Update it manually");
    }
  });
});
