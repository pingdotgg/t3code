/**
 * The Cua Driver release T3 bundles and downloads. The catalog's SDK may trail it; it checks only
 * contract and protocol versions. To bump, copy each size and SHA-256 from the release assets.
 */
export const CUA_DRIVER_VERSION = "0.81.1";

const ARCHIVES = {
  "darwin-universal": {
    archiveName: `cua-driver-rs-${CUA_DRIVER_VERSION}-darwin-universal-binary.tar.gz`,
    bytes: 47_282_311,
    sha256: "34c931d2bc803cdc64ecc989844c1ee2775ab1591d4636aa69697b39211ffe67",
  },
  "linux-x64": {
    archiveName: `cua-driver-rs-${CUA_DRIVER_VERSION}-linux-x86_64-binary.tar.gz`,
    bytes: 32_202_968,
    sha256: "8df5b60b3f552e0f9800d606a029deb08e33cd2ac6d5e05b39f6cc791fd38707",
  },
  "linux-arm64": {
    archiveName: `cua-driver-rs-${CUA_DRIVER_VERSION}-linux-arm64-binary.tar.gz`,
    bytes: 30_037_535,
    sha256: "b0b95ecdee17120b6446a167ac2c54f236549cc8b799bb617f5e7ab545b1a039",
  },
  "win32-x64": {
    archiveName: `cua-driver-rs-${CUA_DRIVER_VERSION}-windows-x86_64-binary.zip`,
    bytes: 34_385_760,
    sha256: "32e385fdd8c4ec0af95bb87bf5f1a4552f5d0d98214fb6f6663124b466641471",
  },
  "win32-arm64": {
    archiveName: `cua-driver-rs-${CUA_DRIVER_VERSION}-windows-arm64-binary.zip`,
    bytes: 32_096_958,
    sha256: "9bcce0b0d2c47970b09934621e175b5301c7f159be47d26074f6957a4d77031e",
  },
} as const;

export interface CuaDriverRelease {
  readonly version: string;
  readonly archiveName: string;
  readonly format: "tar.gz" | "zip";
  readonly url: string;
  readonly bytes: number;
  readonly sha256: string;
  /** Executable name at the archive root. */
  readonly executable: string;
  /** Files the archive must contain for the driver and its SDK to run. */
  readonly requiredFiles: ReadonlyArray<string>;
}

/** The archive for a host, or null where Cua publishes no driver. macOS uses one universal build. */
export function cuaDriverRelease(platform: NodeJS.Platform, arch: string): CuaDriverRelease | null {
  const key =
    platform === "darwin" && (arch === "arm64" || arch === "x64")
      ? "darwin-universal"
      : (platform === "linux" || platform === "win32") && (arch === "x64" || arch === "arm64")
        ? (`${platform}-${arch}` as const)
        : null;
  if (key === null) return null;
  const archive = ARCHIVES[key];
  const windows = platform === "win32";
  return {
    version: CUA_DRIVER_VERSION,
    ...archive,
    format: windows ? "zip" : "tar.gz",
    url: `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${CUA_DRIVER_VERSION}/${archive.archiveName}`,
    executable: windows ? "cua-driver.exe" : "cua-driver",
    requiredFiles: windows
      ? ["cua-driver.exe", "cua-driver-uia.exe", "cua-cursor-theme.exe"]
      : platform === "linux"
        ? ["cua-driver", "cua-cursor-theme", "wayland-helper/winrects@cua/extension.js"]
        : ["cua-driver", "cua-cursor-theme"],
  };
}
