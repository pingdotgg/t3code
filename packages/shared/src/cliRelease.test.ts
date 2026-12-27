import { describe, expect, it } from "vite-plus/test";

import { compareSemverVersions } from "./semver.ts";
import {
  cliReleaseAssetUrl,
  cliReleaseChannelOf,
  cliArchiveTarCommand,
  newestCliReleaseVersion,
  parseChecksums,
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

  it("orders personal releases numerically on stable and preserves mirror credentials", () => {
    const version = "0.1.18-fork.4";
    expect(compareSemverVersions(version, "0.1.18-fork.3")).toBeGreaterThan(0);
    expect(compareSemverVersions("0.1.19-fork.1", "0.1.18-fork.9")).toBeGreaterThan(0);
    expect(cliReleaseChannelOf(`personal-${version}`)).toBe("stable");
    expect(
      newestCliReleaseVersion(
        [
          { tag_name: "pacman-repo" },
          { tag_name: "personal-0.1.18-fork.9" },
          { tag_name: "personal-0.1.18-fork.10" },
          { tag_name: "personal-0.1.18-fork.11", draft: true },
        ],
        "stable",
      ),
    ).toBe("0.1.18-fork.10");
    expect(cliReleaseAssetUrl(version, "SHA256SUMS")).toBe(
      `https://github.com/akshaynexus/akcode/releases/download/personal-${version}/SHA256SUMS`,
    );
    expect(cliReleaseAssetUrl(`v${version}`, "SHA256SUMS", "https://mirror.example/?key=1")).toBe(
      `https://mirror.example/v${version}/SHA256SUMS?key=1`,
    );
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
    expect(newestCliReleaseVersion(releases, "preview", { includeDrafts: true })).toBe(
      "1.2.4-preview.20260912.9",
    );
    expect(newestCliReleaseVersion(releases, "nightly")).toBe("1.2.4-nightly.20260912.7");
    expect(newestCliReleaseVersion(releases, "stable")).toBe("1.2.3");
    expect(newestCliReleaseVersion([{ tag_name: "v1.2.3" }], "preview")).toBeUndefined();
  });
});
