#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- standalone Arch pacman repository builder/publisher
// oxlint-disable effecttsgo/global-console -- standalone CLI output

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type BuildLaneHandle, createBuildProgressReporter } from "./progress.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../..");
const AUR_ROOT = NodePath.join(REPO_ROOT, "packaging", "aur");
const REPO_SLUG = "akshaynexus/akcode";
const PACMAN_RELEASE_TAG = "pacman-repo";
const REPO_DB_NAME = "akcode";

function parseArgs(argv: readonly string[]) {
  let version = "";
  let pkgrel = "1";
  let releaseDir = "";
  let publish = false;
  let repo = REPO_SLUG;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--version" && argv[i + 1]) {
      version = argv[++i]!;
    } else if (arg === "--pkgrel" && argv[i + 1]) {
      pkgrel = argv[++i]!;
    } else if (arg === "--release-dir" && argv[i + 1]) {
      releaseDir = argv[++i]!;
    } else if (arg === "--repo" && argv[i + 1]) {
      repo = argv[++i]!;
    } else if (arg === "--publish") {
      publish = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/fork/pacman-repo.ts --version <ver> [--pkgrel <n>] [--release-dir <dir>] [--repo <owner/name>] [--publish]",
      );
      process.exit(0);
    }
  }
  if (!version) {
    console.error("Missing required --version (e.g. --version 0.1.18-fork.3)");
    process.exit(1);
  }
  return { version, pkgrel, releaseDir, publish, repo };
}

function run(
  cmd: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly lane?: BuildLaneHandle;
  } = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(cmd, [...args], {
      cwd: options.cwd ?? REPO_ROOT,
      env: options.env ?? process.env,
      stdio: options.lane ? ["inherit", "pipe", "pipe"] : "inherit",
    });
    const pid = child.pid ?? null;
    if (options.lane && pid) {
      options.lane.update({ state: "normal", pid, immediate: true });
    }
    if (options.lane && child.stdout && child.stderr) {
      child.stdout.on("data", (chunk: Buffer) => {
        process.stdout.write(chunk);
        options.lane!.ingestLogChunk(chunk.toString("utf8"), pid);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        process.stderr.write(chunk);
        options.lane!.ingestLogChunk(chunk.toString("utf8"), pid);
      });
    }
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} exited with ${code ?? signal ?? "unknown"}`));
    });
  });
}

async function buildPackage(input: {
  readonly pkgName: "akcode-bin" | "akcode-cli-bin";
  readonly version: string;
  readonly releaseDir: string;
  readonly outDir: string;
  readonly lane: BuildLaneHandle;
}): Promise<string> {
  const pkgSrcDir = NodePath.join(AUR_ROOT, input.pkgName);
  const workDir = NodeFS.mkdtempSync(
    NodePath.join(NodeOS.tmpdir(), `akcode-pkg-${input.pkgName}-`),
  );
  try {
    input.lane.update({
      state: "normal",
      percent: 10,
      detail: "Staging sources & PKGBUILD",
      immediate: true,
    });
    for (const entry of NodeFS.readdirSync(pkgSrcDir)) {
      if (entry === ".git" || entry === ".SRCINFO") continue;
      const src = NodePath.join(pkgSrcDir, entry);
      if (NodeFS.statSync(src).isFile()) {
        NodeFS.copyFileSync(src, NodePath.join(workDir, entry));
      }
    }

    // Seed local build artifacts & static files so makepkg verifies SHA-256 without re-downloading.
    NodeFS.copyFileSync(NodePath.join(REPO_ROOT, "LICENSE"), NodePath.join(workDir, "LICENSE"));
    if (input.pkgName === "akcode-bin") {
      const appImageName = `AK-Code-${input.version}-x86_64.AppImage`;
      const appImageSrc = NodePath.join(input.releaseDir, appImageName);
      if (NodeFS.existsSync(appImageSrc)) {
        NodeFS.copyFileSync(appImageSrc, NodePath.join(workDir, appImageName));
      }
      NodeFS.copyFileSync(
        NodePath.join(REPO_ROOT, "assets", "prod", "t3-black-web-icon-512x512.png"),
        NodePath.join(workDir, "ak-code.png"),
      );
    } else {
      const cliTarName = `t3-${input.version}-linux-x64.tar.gz`;
      const cliTarSrc = NodePath.join(input.releaseDir, cliTarName);
      if (NodeFS.existsSync(cliTarSrc)) {
        NodeFS.copyFileSync(cliTarSrc, NodePath.join(workDir, cliTarName));
      }
    }

    const makepkgConf = NodePath.join(workDir, "makepkg.local.conf");
    const baseConf = NodeFS.existsSync("/etc/makepkg.conf")
      ? NodeFS.readFileSync("/etc/makepkg.conf", "utf8")
      : "";
    NodeFS.writeFileSync(
      makepkgConf,
      [baseConf, "PKGEXT='.pkg.tar.zst'", "COMPRESSZST=(zstd -c -T0 -3 -)"].join("\n"),
      "utf8",
    );

    input.lane.update({
      state: "normal",
      percent: 30,
      detail: `makepkg ${input.pkgName}`,
      immediate: true,
    });
    await run("makepkg", ["--config", makepkgConf, "--noconfirm", "--nodeps", "-f"], {
      cwd: workDir,
      env: { ...process.env, PKGDEST: input.outDir },
      lane: input.lane,
    });

    const built = NodeFS.readdirSync(input.outDir)
      .filter((f) => f.startsWith(`${input.pkgName}-`) && f.endsWith(".pkg.tar.zst"))
      .sort()
      .at(-1);
    if (!built) {
      throw new Error(
        `makepkg succeeded but no .pkg.tar.zst found for ${input.pkgName} in ${input.outDir}`,
      );
    }
    input.lane.update({
      state: "completed",
      percent: 100,
      etaSeconds: 0,
      detail: built,
      immediate: true,
    });
    return NodePath.join(input.outDir, built);
  } catch (error) {
    input.lane.update({
      state: "error",
      detail: error instanceof Error ? error.message.slice(0, 120) : "makepkg failed",
      immediate: true,
    });
    throw error;
  } finally {
    NodeFS.rmSync(workDir, { recursive: true, force: true });
  }
}

function materializeRegularFile(path: string, fallbackTarget: string) {
  const stat = NodeFS.lstatSync(path);
  if (stat.isSymbolicLink()) {
    NodeFS.unlinkSync(path);
    NodeFS.copyFileSync(fallbackTarget, path);
  }
}

function releaseExists(repo: string, tag: string): boolean {
  const result = NodeChildProcess.spawnSync("gh", ["release", "view", tag, "--repo", repo], {
    stdio: "ignore",
  });
  return result.status === 0;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const releaseDir = args.releaseDir
    ? NodePath.resolve(args.releaseDir)
    : NodePath.join(REPO_ROOT, "release", `personal-${args.version}`);
  const versionTag = `personal-${args.version}`;
  const outDir = NodePath.join(releaseDir, "pacman");

  const progress = createBuildProgressReporter({
    id: `akcode-pacman:${args.version}`,
    label: `AK Code Pacman Repo ${args.version}`,
    groupId: "akcode-pacman",
  });
  progress.registerLanes([
    { id: "sync", label: "Sync PKGBUILDs", detail: "Queued" },
    { id: "akcode-bin", label: "akcode-bin (.pkg.tar.zst)", detail: "Queued" },
    { id: "akcode-cli-bin", label: "akcode-cli-bin (.pkg.tar.zst)", detail: "Queued" },
    { id: "repo-db", label: "Generate akcode.db", detail: "Queued" },
    ...(args.publish
      ? [{ id: "publish", label: "Publish GitHub Releases", detail: "Queued" }]
      : []),
  ]);

  try {
    const syncLane = progress.lane("sync", "Sync PKGBUILDs");
    syncLane.update({
      state: "normal",
      percent: 20,
      detail: "Updating PKGBUILDs & .SRCINFO",
      immediate: true,
    });
    console.log(`[pacman-repo] Syncing PKGBUILDs & .SRCINFO for ${args.version}...`);
    await run(
      "node",
      [
        NodePath.join(REPO_ROOT, "scripts", "fork", "aur.ts"),
        "--version",
        args.version,
        "--pkgrel",
        args.pkgrel,
        "--release-dir",
        releaseDir,
      ],
      { lane: syncLane },
    );
    syncLane.update({
      state: "completed",
      percent: 100,
      etaSeconds: 0,
      detail: "PKGBUILDs synced",
      immediate: true,
    });

    NodeFS.rmSync(outDir, { recursive: true, force: true });
    NodeFS.mkdirSync(outDir, { recursive: true });

    console.log("[pacman-repo] Building akcode-bin (.pkg.tar.zst)...");
    const desktopPkg = await buildPackage({
      pkgName: "akcode-bin",
      version: args.version,
      releaseDir,
      outDir,
      lane: progress.lane("akcode-bin", "akcode-bin (.pkg.tar.zst)"),
    });
    console.log(`[pacman-repo] Built ${NodePath.basename(desktopPkg)}`);

    console.log("[pacman-repo] Building akcode-cli-bin (.pkg.tar.zst)...");
    const cliPkg = await buildPackage({
      pkgName: "akcode-cli-bin",
      version: args.version,
      releaseDir,
      outDir,
      lane: progress.lane("akcode-cli-bin", "akcode-cli-bin (.pkg.tar.zst)"),
    });
    console.log(`[pacman-repo] Built ${NodePath.basename(cliPkg)}`);

    const dbLane = progress.lane("repo-db", "Generate akcode.db");
    dbLane.update({ state: "normal", percent: 25, detail: "Running repo-add", immediate: true });
    console.log(`[pacman-repo] Generating ${REPO_DB_NAME}.db and ${REPO_DB_NAME}.files...`);
    const dbTar = NodePath.join(outDir, `${REPO_DB_NAME}.db.tar.gz`);
    const dbAlias = NodePath.join(outDir, `${REPO_DB_NAME}.db`);
    const filesTar = NodePath.join(outDir, `${REPO_DB_NAME}.files.tar.gz`);
    const filesAlias = NodePath.join(outDir, `${REPO_DB_NAME}.files`);

    await run("repo-add", [dbTar, desktopPkg, cliPkg], { cwd: outDir, lane: dbLane });
    materializeRegularFile(dbAlias, dbTar);
    materializeRegularFile(filesAlias, filesTar);
    dbLane.update({
      state: "completed",
      percent: 100,
      etaSeconds: 0,
      detail: "akcode.db ready",
      immediate: true,
    });

    const repoFiles = [dbAlias, dbTar, filesAlias, filesTar, desktopPkg, cliPkg];
    console.log(`[pacman-repo] Ready in ${outDir}:`);
    for (const file of repoFiles) {
      const mb = (NodeFS.statSync(file).size / (1024 * 1024)).toFixed(1);
      console.log(`  - ${NodePath.basename(file)} (${mb} MiB)`);
    }

    if (!args.publish) {
      console.log("[pacman-repo] Dry build complete. Pass --publish to upload to GitHub Releases.");
      await progress.finish("completed", "Local Pacman repo ready");
      return;
    }

    const publishLane = progress.lane("publish", "Publish GitHub Releases");
    if (releaseExists(args.repo, versionTag)) {
      publishLane.update({
        state: "normal",
        percent: 15,
        detail: `Uploading packages to ${versionTag}`,
        immediate: true,
      });
      console.log(`[pacman-repo] Uploading Arch packages to versioned release ${versionTag}...`);
      await run(
        "gh",
        ["release", "upload", versionTag, "--repo", args.repo, "--clobber", desktopPkg, cliPkg],
        { lane: publishLane },
      );
    } else {
      console.log(
        `[pacman-repo] Note: versioned release ${versionTag} does not exist yet; skipping versioned upload.`,
      );
    }

    const notes = [
      `# AK Code Arch Linux Pacman Repository`,
      ``,
      `Latest packaged version: **${args.version}** (\`pkgver=${args.version.replaceAll("-", ".")}-${args.pkgrel}\`)`,
      ``,
      `## Add to \`/etc/pacman.conf\``,
      ``,
      "```ini",
      `[${REPO_DB_NAME}]`,
      `SigLevel = Optional TrustAll`,
      `Server = https://github.com/${args.repo}/releases/download/${PACMAN_RELEASE_TAG}`,
      "```",
      ``,
      `## Install & Auto-Update`,
      ``,
      "```bash",
      `sudo pacman -Syu akcode-bin      # Desktop AppImage + GNOME/Hyprland launcher`,
      `sudo pacman -Syu akcode-cli-bin  # Headless akcode CLI + systemd user service`,
      "```",
    ].join("\n");
    const notesFile = NodePath.join(outDir, "PACMAN_REPO_NOTES.md");
    NodeFS.writeFileSync(notesFile, notes, "utf8");

    if (!releaseExists(args.repo, PACMAN_RELEASE_TAG)) {
      publishLane.update({
        state: "normal",
        percent: 55,
        detail: `Creating ${PACMAN_RELEASE_TAG} release`,
        immediate: true,
      });
      console.log(
        `[pacman-repo] Creating rolling release ${PACMAN_RELEASE_TAG} (--latest=false)...`,
      );
      await run(
        "gh",
        [
          "release",
          "create",
          PACMAN_RELEASE_TAG,
          "--repo",
          args.repo,
          "--target",
          "main",
          "--latest=false",
          "--title",
          "Arch Linux Pacman Repository (akcode)",
          "--notes-file",
          notesFile,
          ...repoFiles,
        ],
        { lane: publishLane },
      );
    } else {
      publishLane.update({
        state: "normal",
        percent: 55,
        detail: `Updating ${PACMAN_RELEASE_TAG} packages & DB`,
        immediate: true,
      });
      console.log(`[pacman-repo] Updating rolling release ${PACMAN_RELEASE_TAG}...`);
      await run("gh", [
        "release",
        "edit",
        PACMAN_RELEASE_TAG,
        "--repo",
        args.repo,
        "--latest=false",
        "--notes-file",
        notesFile,
      ]);
      // Upload new packages before updating DB indexes, then prune superseded packages so pacman never sees 404s.
      await run(
        "gh",
        [
          "release",
          "upload",
          PACMAN_RELEASE_TAG,
          "--repo",
          args.repo,
          "--clobber",
          desktopPkg,
          cliPkg,
        ],
        { lane: publishLane },
      );
      await run(
        "gh",
        [
          "release",
          "upload",
          PACMAN_RELEASE_TAG,
          "--repo",
          args.repo,
          "--clobber",
          dbAlias,
          dbTar,
          filesAlias,
          filesTar,
        ],
        { lane: publishLane },
      );
      const existingAssets = NodeChildProcess.execFileSync(
        "gh",
        [
          "release",
          "view",
          PACMAN_RELEASE_TAG,
          "--repo",
          args.repo,
          "--json",
          "assets",
          "--jq",
          ".assets[].name",
        ],
        { encoding: "utf8" },
      )
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const keepNames = new Set(repoFiles.map((f) => NodePath.basename(f)));
      for (const asset of existingAssets) {
        if (asset.endsWith(".pkg.tar.zst") && !keepNames.has(asset)) {
          await run("gh", [
            "release",
            "delete-asset",
            PACMAN_RELEASE_TAG,
            asset,
            "--repo",
            args.repo,
            "--yes",
          ]);
        }
      }
    }

    publishLane.update({
      state: "completed",
      percent: 100,
      etaSeconds: 0,
      detail: `Published ${versionTag} & ${PACMAN_RELEASE_TAG}`,
      immediate: true,
    });
    await progress.finish("completed", `Published Pacman repo for ${args.version}`);

    console.log(`\n[pacman-repo] Published! Add this to /etc/pacman.conf on Arch/CachyOS:`);
    console.log(`[${REPO_DB_NAME}]`);
    console.log(`SigLevel = Optional TrustAll`);
    console.log(`Server = https://github.com/${args.repo}/releases/download/${PACMAN_RELEASE_TAG}`);
  } catch (error) {
    await progress.finish(
      "error",
      error instanceof Error ? error.message.slice(0, 120) : "Pacman repo build failed",
    );
    throw error;
  }
}

await main();
