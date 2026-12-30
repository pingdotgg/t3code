import { describe, expect, it } from "vite-plus/test";

import {
  acceptsTrackSwitchRelease,
  cliArchiveTarCommand,
  newestCliReleaseVersion,
  parseChecksums,
  publishedCliReleaseChannelOf,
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
      { tag_name: "v1.2.4-pr.12345.1" },
      { tag_name: "v1.2.4-rc.1" },
      { tag_name: "v1.2.4-beta.1" },
      { tag_name: "v1.2.4-nightly.1" },
      { tag_name: "v1.2.4", prerelease: true },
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
    expect(newestCliReleaseVersion([{ tag_name: "v1.2.4-pr.12345.1" }], "stable")).toBeUndefined();
    expect(newestCliReleaseVersion([{ tag_name: "v1.2.4-pr.12345.1" }], "preview")).toBeUndefined();
    expect(newestCliReleaseVersion([{ tag_name: "v1.2.4-pr.12345.1" }], "nightly")).toBeUndefined();
  });

  it("classifies published CLI release channels strictly and rejects unrecognized prereleases on track switches", () => {
    expect(publishedCliReleaseChannelOf("1.2.3")).toBe("stable");
    expect(publishedCliReleaseChannelOf("1.2.4-nightly.20260912.7")).toBe("nightly");
    expect(publishedCliReleaseChannelOf("1.2.4-preview.20260912.8")).toBe("preview");
    expect(publishedCliReleaseChannelOf("1.2.4-pr.12345.1")).toBeUndefined();
    expect(publishedCliReleaseChannelOf("1.2.4-rc.1")).toBeUndefined();
    expect(publishedCliReleaseChannelOf("1.2.4-beta.1")).toBeUndefined();
    expect(publishedCliReleaseChannelOf("1.2.4+build.1")).toBeUndefined();
    expect(acceptsTrackSwitchRelease("1.2.4", "latest", "1.2.3")).toBe(true);
    expect(acceptsTrackSwitchRelease("1.2.4-pr.12345.1", "latest", "1.2.3")).toBe(false);
    expect(acceptsTrackSwitchRelease("1.2.4-rc.1", "latest", "1.2.3")).toBe(false);
    expect(
      acceptsTrackSwitchRelease("1.2.4-nightly.20260912.7", "nightly", "1.2.4-nightly.20260912.1"),
    ).toBe(true);
  });
});
