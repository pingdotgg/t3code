// The single owner of which desktop and CLI targets each fork release distribution ships.
// Pure data with no dependencies: preflight requires it before `node_modules` exists.
const TARGETS = [
  {
    id: "mac-arm64",
    platform: "mac",
    arch: "arm64",
    rust_target: "aarch64-apple-darwin",
    resource_key: "darwin-arm64",
    desktop: {
      label: "macOS arm64",
      runner: "macos-26",
      target: "dmg",
      launch_check: true,
      installers: [".dmg", ".zip"],
      manifest: "mac",
    },
    cli: { runner: "macos-26" },
  },
  {
    id: "mac-x64",
    platform: "mac",
    arch: "x64",
    rust_target: "x86_64-apple-darwin",
    resource_key: "darwin-x64",
    desktop: {
      label: "macOS x64",
      runner: "macos-26-intel",
      target: "dmg",
      launch_check: true,
      installers: [".dmg", ".zip"],
      manifest: "mac-x64",
    },
  },
  {
    id: "linux-x64",
    platform: "linux",
    arch: "x64",
    rust_target: "x86_64-unknown-linux-gnu",
    resource_key: "linux-x64",
    desktop: {
      label: "Linux x64",
      runner: "ubuntu-24.04",
      target: "AppImage",
      launch_check: true,
      installers: [".AppImage", ".deb"],
      manifest: "linux",
    },
    cli: { runner: "ubuntu-24.04" },
  },
  {
    id: "linux-arm64",
    platform: "linux",
    arch: "arm64",
    rust_target: "aarch64-unknown-linux-gnu",
    resource_key: "linux-arm64",
    desktop: {
      label: "Linux arm64",
      runner: "ubuntu-24.04-arm",
      target: "AppImage",
      launch_check: true,
      installers: [".AppImage", ".deb"],
      manifest: "linux-arm64",
    },
    cli: { runner: "ubuntu-24.04-arm" },
  },
  {
    id: "win-x64",
    platform: "win",
    arch: "x64",
    rust_target: "x86_64-pc-windows-msvc",
    resource_key: "win32-x64",
    desktop: {
      label: "Windows x64",
      runner: "ubuntu-24.04",
      verify_runner: "windows-2025",
      target: "nsis",
      launch_check: false,
      installers: [".exe"],
      manifest: "win-x64",
    },
    cli: { runner: "windows-2025" },
  },
  {
    id: "win-arm64",
    platform: "win",
    arch: "arm64",
    rust_target: "aarch64-pc-windows-msvc",
    resource_key: "win32-arm64",
    desktop: {
      label: "Windows arm64",
      runner: "ubuntu-24.04",
      verify_runner: "windows-11-arm",
      target: "nsis",
      launch_check: false,
      installers: [".exe"],
      manifest: "win-arm64",
    },
    cli: { runner: "windows-11-arm" },
  },
];

// Windows desktop embeds the Linux CLI archives for WSL, so a Windows-only release ships them too.
const DISTRIBUTIONS = {
  all: { desktop: () => true, cli: () => true },
  windows: {
    desktop: ({ platform }) => platform === "win",
    cli: ({ platform }) => platform !== "mac",
  },
  "windows-mac-arm64": {
    desktop: ({ platform, id }) => platform === "win" || id === "mac-arm64",
    cli: ({ platform, id }) => platform !== "mac" || id === "mac-arm64",
  },
  cli: { desktop: () => false, cli: () => true },
};

function forkReleaseTargets(distribution) {
  const selected = Object.hasOwn(DISTRIBUTIONS, distribution) && DISTRIBUTIONS[distribution];
  if (!selected) throw new Error("Invalid release distribution.");
  return {
    desktop: TARGETS.filter(selected.desktop),
    cli: TARGETS.filter((target) => target.cli && selected.cli(target)),
  };
}

function cliArchiveKey(target) {
  return target.resource_key + (target.platform === "win" ? ".zip" : ".tar.gz");
}

module.exports = { cliArchiveKey, forkReleaseTargets };
