import { describe, expect, it } from "vite-plus/test";

import {
  CLI_INSTALL_POWERSHELL_URL,
  CLI_INSTALL_SCRIPT_URL,
  CLI_RELEASES_PAGE_URL,
  cliArchiveTarCommand,
  cliInstallVersionCommand,
  cliReleaseAssetUrl,
  cliReleaseIndexPageUrl,
  cliReleaseTagVersion,
  desktopDownloadPage,
  isForkOrPrBuildVersion,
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

  it("points release URLs at mneves75/mncode and accepts marcus-v tags", () => {
    expect(CLI_RELEASES_PAGE_URL).toBe("https://github.com/mneves75/mncode/releases");
    expect(desktopDownloadPage("latest")).toBe(
      "https://github.com/mneves75/mncode/releases/latest",
    );
    expect(desktopDownloadPage("nightly")).toBe("https://github.com/mneves75/mncode/releases");
    expect(cliReleaseIndexPageUrl(1)).toBe(
      "https://api.github.com/repos/mneves75/mncode/releases?per_page=100&page=1",
    );
    expect(cliReleaseAssetUrl("0.1.15-pr.16076.50", "SHA256SUMS")).toBe(
      "https://github.com/mneves75/mncode/releases/download/v0.1.15-pr.16076.50/SHA256SUMS",
    );
    expect(cliReleaseTagVersion("v0.1.15-pr.16076.50")).toBe("0.1.15-pr.16076.50");
    expect(cliReleaseTagVersion("marcus-v0.1.14-pr.16076.47")).toBe("0.1.14-pr.16076.47");
    expect(cliReleaseTagVersion("desktop-preview")).toBeUndefined();
    expect(
      newestCliReleaseVersion(
        [{ tag_name: "marcus-v0.1.14-pr.16076.47" }, { tag_name: "desktop-preview" }],
        "stable",
      ),
    ).toBe("0.1.14-pr.16076.47");
    expect(newestCliReleaseVersion([{ tag_name: "v0.1.15-pr.16076.50" }], "stable")).toBe(
      "0.1.15-pr.16076.50",
    );
  });

  it("identifies fork/PR builds and builds GitHub installer commands", () => {
    expect(CLI_INSTALL_SCRIPT_URL).toBe(
      "https://raw.githubusercontent.com/mneves75/mncode/main/scripts/install.sh",
    );
    expect(CLI_INSTALL_POWERSHELL_URL).toBe(
      "https://raw.githubusercontent.com/mneves75/mncode/main/scripts/install.ps1",
    );
    expect(isForkOrPrBuildVersion("0.1.17-pr.16076.71")).toBe(true);
    expect(isForkOrPrBuildVersion("0.1.12-mvn.20261124210000.gabcdef123")).toBe(true);
    expect(isForkOrPrBuildVersion("0.1.17")).toBe(false);
    expect(isForkOrPrBuildVersion("0.1.17-nightly.20261219.6451")).toBe(false);
    expect(isForkOrPrBuildVersion("0.1.17-preview.20261219.1")).toBe(false);

    expect(cliInstallVersionCommand("0.1.17-pr.16076.71")).toBe(
      "curl -fsSL https://raw.githubusercontent.com/mneves75/mncode/main/scripts/install.sh | T3CODE_VERSION=0.1.17-pr.16076.71 sh",
    );
    expect(cliInstallVersionCommand("0.1.17-pr.16076.71", { platform: "win32" })).toBe(
      '$env:T3CODE_VERSION="0.1.17-pr.16076.71"; irm https://raw.githubusercontent.com/mneves75/mncode/main/scripts/install.ps1 | iex',
    );
    expect(cliInstallVersionCommand("0.1.17'$(id)")).toBe(
      "curl -fsSL https://raw.githubusercontent.com/mneves75/mncode/main/scripts/install.sh | T3CODE_VERSION='0.1.17'\\''$(id)' sh",
    );
    expect(cliInstallVersionCommand('0.1.17`$"a"', { platform: "win32" })).toBe(
      '$env:T3CODE_VERSION="0.1.17```$""a"""; irm https://raw.githubusercontent.com/mneves75/mncode/main/scripts/install.ps1 | iex',
    );
  });
});
