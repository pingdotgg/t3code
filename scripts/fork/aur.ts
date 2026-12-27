#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- standalone AUR packaging helper
// oxlint-disable effecttsgo/global-console -- standalone CLI output

import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../..");
const AUR_ROOT = NodePath.join(REPO_ROOT, "packaging", "aur");

function parseArgs(argv: readonly string[]) {
  let version = "";
  let pkgrel = "1";
  let push = false;
  let releaseDir = "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--version" && argv[i + 1]) {
      version = argv[++i]!;
    } else if (arg === "--pkgrel" && argv[i + 1]) {
      pkgrel = argv[++i]!;
    } else if (arg === "--release-dir" && argv[i + 1]) {
      releaseDir = argv[++i]!;
    } else if (arg === "--push") {
      push = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/fork/aur.ts --version <ver> [--pkgrel <n>] [--release-dir <dir>] [--push]",
      );
      process.exit(0);
    }
  }
  if (!version) {
    console.error("Missing required --version (e.g. --version 0.1.18-fork.2)");
    process.exit(1);
  }
  return { version, pkgrel, push, releaseDir };
}

function sha256File(filePath: string): string {
  const hash = NodeCrypto.createHash("sha256");
  hash.update(NodeFS.readFileSync(filePath));
  return hash.digest("hex");
}

function readReleaseChecksums(dir: string): Map<string, string> {
  const map = new Map<string, string>();
  const sumsPath = NodePath.join(dir, "SHA256SUMS");
  if (!NodeFS.existsSync(sumsPath)) return map;
  for (const line of NodeFS.readFileSync(sumsPath, "utf8").split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line.trim());
    if (match) map.set(match[2]!, match[1]!);
  }
  return map;
}

function toArchPkgver(upstreamVer: string): string {
  return upstreamVer.replaceAll("-", ".");
}

function updatePkgbuild(
  pkgbuildPath: string,
  updates: {
    readonly upstreamVer: string;
    readonly pkgver: string;
    readonly pkgrel: string;
    readonly primarySha256: string;
  },
) {
  let text = NodeFS.readFileSync(pkgbuildPath, "utf8");
  text = text.replace(/^_upstream_ver=.+$/m, `_upstream_ver=${updates.upstreamVer}`);
  text = text.replace(/^pkgver=.+$/m, `pkgver=${updates.pkgver}`);
  text = text.replace(/^pkgrel=.+$/m, `pkgrel=${updates.pkgrel}`);
  text = text.replace(/sha256sums=\(\n\s*'[^']+'/, `sha256sums=(\n  '${updates.primarySha256}'`);
  NodeFS.writeFileSync(pkgbuildPath, text, "utf8");
}

function writeSrcinfo(pkgDir: string) {
  const srcinfo = NodeChildProcess.execFileSync("makepkg", ["--printsrcinfo"], {
    cwd: pkgDir,
    encoding: "utf8",
  });
  NodeFS.writeFileSync(NodePath.join(pkgDir, ".SRCINFO"), srcinfo, "utf8");
}

function pushToAur(pkgName: string, pkgDir: string, version: string) {
  const remoteUrl = `ssh://aur@aur.archlinux.org/${pkgName}.git`;
  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), `akcode-aur-${pkgName}-`));
  try {
    NodeChildProcess.execFileSync("git", ["clone", remoteUrl, tmpDir], { stdio: "inherit" });
    for (const entry of NodeFS.readdirSync(pkgDir)) {
      if (entry === ".git") continue;
      NodeFS.copyFileSync(NodePath.join(pkgDir, entry), NodePath.join(tmpDir, entry));
    }
    NodeChildProcess.execFileSync("git", ["add", "."], { cwd: tmpDir, stdio: "inherit" });
    const status = NodeChildProcess.execFileSync("git", ["status", "--porcelain"], {
      cwd: tmpDir,
      encoding: "utf8",
    }).trim();
    if (!status) {
      console.log(`[aur] ${pkgName}: already up to date at ${version}`);
      return;
    }
    NodeChildProcess.execFileSync("git", ["commit", "-m", `Update ${pkgName} to ${version}`], {
      cwd: tmpDir,
      stdio: "inherit",
    });
    NodeChildProcess.execFileSync("git", ["push", "-u", "origin", "HEAD:master"], {
      cwd: tmpDir,
      stdio: "inherit",
    });
    console.log(`[aur] Pushed ${pkgName} ${version} to ${remoteUrl}`);
  } finally {
    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const args = parseArgs(process.argv.slice(2));
const pkgver = toArchPkgver(args.version);
const relDir = args.releaseDir || NodePath.join(REPO_ROOT, "release", `personal-${args.version}`);
const checksums = readReleaseChecksums(relDir);

const appImageFile = `AK-Code-${args.version}-x86_64.AppImage`;
const cliTarballFile = `t3-${args.version}-linux-x64.tar.gz`;

const appImageSha =
  checksums.get(appImageFile) ??
  (NodeFS.existsSync(NodePath.join(relDir, appImageFile))
    ? sha256File(NodePath.join(relDir, appImageFile))
    : null);
const cliTarballSha =
  checksums.get(cliTarballFile) ??
  (NodeFS.existsSync(NodePath.join(relDir, cliTarballFile))
    ? sha256File(NodePath.join(relDir, cliTarballFile))
    : null);

if (!appImageSha || !cliTarballSha) {
  console.error(
    `Missing SHA-256 checksums in ${relDir} for ${appImageFile} and/or ${cliTarballFile}.`,
  );
  process.exit(1);
}

const desktopDir = NodePath.join(AUR_ROOT, "akcode-bin");
const cliDir = NodePath.join(AUR_ROOT, "akcode-cli-bin");

updatePkgbuild(NodePath.join(desktopDir, "PKGBUILD"), {
  upstreamVer: args.version,
  pkgver,
  pkgrel: args.pkgrel,
  primarySha256: appImageSha,
});
updatePkgbuild(NodePath.join(cliDir, "PKGBUILD"), {
  upstreamVer: args.version,
  pkgver,
  pkgrel: args.pkgrel,
  primarySha256: cliTarballSha,
});

writeSrcinfo(desktopDir);
writeSrcinfo(cliDir);
console.log(
  `Updated AUR packages (akcode-bin, akcode-cli-bin) to pkgver=${pkgver} (release ${args.version}).`,
);

if (args.push) {
  pushToAur("akcode-bin", desktopDir, args.version);
  pushToAur("akcode-cli-bin", cliDir, args.version);
}
