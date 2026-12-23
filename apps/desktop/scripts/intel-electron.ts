import { downloadArtifact } from "@electron/get";

export const intelElectronSha256 =
  "618940061b52a2e11e402440c434c0f2973e16d63cc4e220de32824916ae3a72";

export function downloadIntelElectron(version: string) {
  if (version !== "44.12.2")
    throw new Error(`No verified Intel Metal build for Electron ${version}`);
  return downloadArtifact({
    version,
    artifactName: "electron",
    platform: "darwin",
    arch: "x64",
    mirrorOptions: {
      mirror: "https://github.com/Saikrishna1876/electron-intel-metal-build/releases/download/",
      customDir: `v${version}-intel-metal.1`,
    },
    checksums: { [`electron-v${version}-darwin-x64.zip`]: intelElectronSha256 },
  });
}
