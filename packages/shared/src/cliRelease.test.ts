import { describe, expect, it } from "vite-plus/test";

import {
  cliArchiveFileName,
  cliArchiveTarCommand,
  newestCliReleaseVersion,
  parseChecksums,
  type CliArchivePlatformKey,
} from "./cliRelease.ts";

describe("cliRelease", () => {
  it("parses sha256sum output including binary-mode markers", () => {
    const checksums = parseChecksums(
      [
        `${"a".repeat(64)}  t3-1.2.3-linux-x64.tar.gz`,
        `${"B".repeat(64)} *t3-1.2.3-win32-x64.zip`,
        "not a checksum line",
        "",
      ].join("\n"),
    );
    expect(checksums.get("t3-1.2.3-linux-x64.tar.gz")).toBe("a".repeat(64));
    expect(checksums.get("t3-1.2.3-win32-x64.zip")).toBe("b".repeat(64));
    expect(checksums.size).toBe(2);
  });

  it("extracts with the System32 bsdtar on Windows and plain tar elsewhere", () => {
    expect(cliArchiveTarCommand("linux", {})).toBe("tar");
    expect(cliArchiveTarCommand("win32", { SystemRoot: "D:\\Win" })).toBe(
      "D:\\Win\\System32\\tar.exe",
    );
    expect(cliArchiveTarCommand("win32", {})).toBe("C:\\Windows\\System32\\tar.exe");
  });

  it("picks the newest non-draft release on the requested channel", () => {
    const releases = [
      { tag_name: "v1.2.4-preview.20260912.9", draft: true },
      { tag_name: "v1.2.4-preview.20260912.8" },
      { tag_name: "v1.2.4-nightly.20260912.7" },
      { tag_name: "desktop-preview" },
      { tag_name: "v1.2.3" },
      { tag_name: "v1.2.3-nightly.20260911.2" },
    ];
    expect(newestCliReleaseVersion(releases, "preview")).toBe("1.2.4-preview.20260912.8");
    expect(newestCliReleaseVersion(releases, "nightly")).toBe("1.2.4-nightly.20260912.7");
    expect(newestCliReleaseVersion(releases, "stable")).toBe("1.2.3");
    expect(newestCliReleaseVersion([{ tag_name: "v1.2.3" }], "preview")).toBeUndefined();
  });

  it("skips a newer release without the host's archive", () => {
    const assets = (version: string, keys: ReadonlyArray<CliArchivePlatformKey>) =>
      keys.map((key) => ({ name: cliArchiveFileName(version, key) }));
    // A Windows-only release ships the Linux archives Windows embeds for WSL, but no macOS one.
    const releases = [
      {
        tag_name: "v1.0.1",
        assets: [
          { name: "SHA256SUMS" },
          ...assets("1.0.1", ["win32-x64", "win32-arm64", "linux-x64", "linux-arm64"]),
        ],
      },
      {
        tag_name: "v1.0.0",
        assets: assets("1.0.0", [
          "darwin-arm64",
          "win32-x64",
          "win32-arm64",
          "linux-x64",
          "linux-arm64",
        ]),
      },
    ];
    expect(newestCliReleaseVersion(releases, "stable", "darwin-arm64")).toBe("1.0.0");
    expect(newestCliReleaseVersion(releases, "stable", "win32-x64")).toBe("1.0.1");
    expect(newestCliReleaseVersion(releases, "stable", "linux-arm64")).toBe("1.0.1");
    expect(newestCliReleaseVersion(releases, "stable")).toBe("1.0.1");
    // A release whose assets are unknown cannot prove it has the archive.
    expect(
      newestCliReleaseVersion([{ tag_name: "v1.0.1" }], "stable", "linux-x64"),
    ).toBeUndefined();
  });
});
