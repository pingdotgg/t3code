#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const requireFromScripts = NodeModule.createRequire(
  new URL("../scripts/package.json", import.meta.url),
);
const Effect = await import(
  NodeURL.pathToFileURL(requireFromScripts.resolve("effect/Effect")).href
);
const NodeServices = await import(
  NodeURL.pathToFileURL(requireFromScripts.resolve("@effect/platform-node/NodeServices")).href
);
const Schema = await import(
  NodeURL.pathToFileURL(requireFromScripts.resolve("effect/Schema")).href
);
import { fromYaml } from "../packages/shared/src/schemaYaml.ts";

import rootPackageJson from "../package.json" with { type: "json" };
import desktopPackageJson from "../apps/desktop/package.json" with { type: "json" };
import serverPackageJson from "../apps/server/package.json" with { type: "json" };
import { resolveCatalogDependencies } from "../scripts/lib/resolve-catalog.ts";
import {
  STAGE_INSTALL_ARGS,
  createStagePatchedDependencies,
  createStageWorkspaceConfig,
  readWorkspaceConfig,
  resolveDesktopRuntimeDependencies,
  resolveMergedStageDependencies,
} from "../scripts/build-desktop-artifact.ts";

const repoRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const cliArgs = process.argv.slice(2);
const cacheRoot = NodePath.resolve(
  cliArgs[0] ?? NodePath.join(NodeOS.homedir(), ".cache/t3code-mac-pnpm"),
);
const appVersion = cliArgs[1] ?? serverPackageJson.version;

const cacheDir = NodePath.join(cacheRoot, "cache");
const storeDir = NodePath.join(cacheRoot, "store");

function runCmd(
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  extraEnv: NodeJS.ProcessEnv,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(command, args, {
      cwd,
      stdio: "inherit",
      env: {
        ...process.env,
        ...extraEnv,
      },
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(" ")} exited with code ${code}`));
    });
  });
}

async function prewarmMacPnpmEngine(cacheRootDir: string, tmpParentDir: string): Promise<void> {
  const pm = rootPackageJson.packageManager ?? "";
  if (!pm.startsWith("pnpm@")) return;
  const pnpmVersion = pm.slice("pnpm@".length).split("+")[0]?.trim();
  if (!pnpmVersion) return;

  const targetDir = NodePath.join(cacheRootDir, "pnpm-engine", pnpmVersion);
  const nativeDest = NodePath.join(targetDir, "pnpm", "bin", "pnpm.native");
  if (
    await NodeFSP.access(nativeDest).then(
      () => true,
      () => false,
    )
  ) {
    return;
  }

  const lockfileRaw = await NodeFSP.readFile(NodePath.join(repoRoot, "pnpm-lock.yaml"), "utf8");
  const escapedVer = pnpmVersion.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pkgCandidates: ReadonlyArray<{ scopePkg: string; tarballName: string }> = [
    { scopePkg: "@pnpm/exe.darwin-arm64", tarballName: "exe.darwin-arm64" },
    { scopePkg: "@pnpm/macos-arm64", tarballName: "macos-arm64" },
  ];
  let matchedPkg: { scopePkg: string; tarballName: string; integrity: string } | undefined;
  for (const candidate of pkgCandidates) {
    const escapedPkg = candidate.scopePkg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(
      `'${escapedPkg}@${escapedVer}':\\s*\\n\\s*resolution:\\s*\\{integrity:\\s*(sha512-[A-Za-z0-9+/=]+)\\}`,
    );
    const m = re.exec(lockfileRaw);
    if (m?.[1]) {
      matchedPkg = { ...candidate, integrity: m[1] };
      break;
    }
  }
  if (!matchedPkg) {
    throw new Error(
      `[prewarm-mac-stage] Could not find pinned darwin-arm64 integrity for pnpm@${pnpmVersion} in pnpm-lock.yaml`,
    );
  }

  const tarballUrl = `https://registry.npmjs.org/${matchedPkg.scopePkg}/-/${matchedPkg.tarballName}-${pnpmVersion}.tgz`;
  console.log(
    `[prewarm-mac-stage] 0/2 Prewarming darwin-arm64 ${matchedPkg.scopePkg}@${pnpmVersion} (lockfile sha512 verified)...`,
  );
  const response = await fetch(tarballUrl);
  if (!response.ok) {
    throw new Error(
      `[prewarm-mac-stage] Failed to download ${tarballUrl}: HTTP ${response.status}`,
    );
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const actualIntegrity = `sha512-${NodeCrypto.createHash("sha512").update(bytes).digest("base64")}`;
  if (actualIntegrity !== matchedPkg.integrity) {
    throw new Error(
      `[prewarm-mac-stage] Integrity mismatch for ${tarballUrl}: expected ${matchedPkg.integrity}, got ${actualIntegrity}`,
    );
  }

  const extractTmp = await NodeFSP.mkdtemp(NodePath.join(tmpParentDir, "pnpm-engine-"));
  try {
    const tgzPath = NodePath.join(extractTmp, "engine.tgz");
    await NodeFSP.writeFile(tgzPath, bytes);
    await runCmd("tar", ["-xzf", tgzPath, "-C", extractTmp], extractTmp, {});
    const extractedBinary = NodePath.join(extractTmp, "package", "pnpm");
    const stageEngineDir = NodePath.join(extractTmp, "stage-engine");
    const binDir = NodePath.join(stageEngineDir, "pnpm", "bin");
    await NodeFSP.mkdir(binDir, { recursive: true });
    await NodeFSP.copyFile(extractedBinary, NodePath.join(binDir, "pnpm.native"));
    await NodeFSP.chmod(NodePath.join(binDir, "pnpm.native"), 0o755);
    const pnpmShim = [
      "#!/bin/sh",
      'basedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")',
      'exec "$basedir/pnpm.native" "$@"',
      "",
    ].join("\n");
    const pnpxShim = [
      "#!/bin/sh",
      'basedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")',
      'exec "$basedir/pnpm.native" dlx "$@"',
      "",
    ].join("\n");
    await NodeFSP.writeFile(NodePath.join(binDir, "pnpm"), pnpmShim, { mode: 0o755 });
    await NodeFSP.writeFile(NodePath.join(binDir, "pnpx"), pnpxShim, { mode: 0o755 });
    await NodeFSP.chmod(NodePath.join(binDir, "pnpm"), 0o755);
    await NodeFSP.chmod(NodePath.join(binDir, "pnpx"), 0o755);
    await NodeFSP.mkdir(NodePath.dirname(targetDir), { recursive: true });
    await NodeFSP.rm(targetDir, { recursive: true, force: true });
    await NodeFSP.rename(stageEngineDir, targetDir);
  } finally {
    await NodeFSP.rm(extractTmp, { recursive: true, force: true }).catch(() => {});
  }
}

async function main(): Promise<void> {
  const tmpParent = NodePath.join(cacheRoot, "_tmp");
  await NodeFSP.mkdir(cacheDir, { recursive: true });
  await NodeFSP.mkdir(storeDir, { recursive: true });
  await NodeFSP.mkdir(tmpParent, { recursive: true });

  const pnpmEnv: NodeJS.ProcessEnv = {
    pnpm_config_cache_dir: cacheDir,
    pnpm_config_store_dir: storeDir,
    npm_config_userconfig: "/dev/null",
    npm_config_globalconfig: "/dev/null",
    pnpm_config_userconfig: "/dev/null",
    pnpm_config_globalconfig: "/dev/null",
    CI: "true",
  };

  const wsTmp = await NodeFSP.mkdtemp(NodePath.join(tmpParent, "ws-"));
  const stageTmp = await NodeFSP.mkdtemp(NodePath.join(tmpParent, "stage-"));

  try {
    await prewarmMacPnpmEngine(cacheRoot, tmpParent);
    console.log(
      `[prewarm-mac-stage] 1/2 Prewarming darwin-arm64 workspace lockfile into ${cacheRoot}...`,
    );
    await runCmd("git", ["worktree", "add", "--detach", "--force", wsTmp, "HEAD"], repoRoot, {});
    const rawWs = await NodeFSP.readFile(NodePath.join(wsTmp, "pnpm-workspace.yaml"), "utf8");
    const darwinArchBlock = [
      "",
      "supportedArchitectures:",
      "  os:",
      "    - darwin",
      "  cpu:",
      "    - arm64",
      "",
    ].join("\n");
    await NodeFSP.writeFile(
      NodePath.join(wsTmp, "pnpm-workspace.yaml"),
      `${rawWs}\n${darwinArchBlock}`,
      "utf8",
    );
    await runCmd("vp", ["install", "--frozen-lockfile", "--ignore-scripts"], wsTmp, pnpmEnv);

    console.log(
      `[prewarm-mac-stage] 2/2 Prewarming darwin-arm64 desktop stage dependencies into ${cacheRoot}...`,
    );
    const workspaceConfig = await Effect.runPromise(
      readWorkspaceConfig().pipe(Effect.provide(NodeServices.layer)),
    );
    const workspaceCatalog = workspaceConfig.catalog ?? {};
    const workspaceOverrides = workspaceConfig.overrides ?? {};
    const workspacePatchedDependencies = workspaceConfig.patchedDependencies ?? {};
    const workspaceAllowBuilds = workspaceConfig.allowBuilds;

    const resolvedOverrides = resolveCatalogDependencies(
      workspaceOverrides,
      workspaceCatalog,
      "apps/desktop",
    );
    const resolvedServerDependencies = resolveCatalogDependencies(
      serverPackageJson.dependencies,
      workspaceCatalog,
      "apps/server",
    );
    const resolvedDesktopRuntimeDependencies = resolveDesktopRuntimeDependencies(
      desktopPackageJson.dependencies,
      workspaceCatalog,
    );
    const stageDependencies = resolveMergedStageDependencies({
      platform: "mac",
      serverDependencies: resolvedServerDependencies,
      desktopDependencies: resolvedDesktopRuntimeDependencies,
      arch: "arm64",
      fffNodeVersion: serverPackageJson.dependencies["@ff-labs/fff-node"],
    });
    const stagePatchedDependencies = createStagePatchedDependencies(
      workspacePatchedDependencies,
      stageDependencies,
    );
    const stageWorkspaceConfig = createStageWorkspaceConfig({
      platform: "mac",
      arch: "arm64",
      allowBuilds: workspaceAllowBuilds,
      patchedDependencies: stagePatchedDependencies,
      overrides: resolvedOverrides,
    });
    const encodeYaml = Schema.encodeSync(fromYaml(Schema.Unknown));
    const stageWorkspaceYaml = encodeYaml(stageWorkspaceConfig);

    const stagePackageJson = {
      name: "t3code",
      version: appVersion,
      private: true,
      packageManager: rootPackageJson.packageManager,
      dependencies: stageDependencies,
      devDependencies: {
        electron: desktopPackageJson.dependencies.electron,
      },
    };

    await NodeFSP.writeFile(
      NodePath.join(stageTmp, "package.json"),
      `${JSON.stringify(stagePackageJson, null, 2)}\n`,
      "utf8",
    );
    await NodeFSP.writeFile(
      NodePath.join(stageTmp, "pnpm-workspace.yaml"),
      stageWorkspaceYaml,
      "utf8",
    );
    if (Object.keys(stagePatchedDependencies).length > 0) {
      await NodeFSP.cp(NodePath.join(repoRoot, "patches"), NodePath.join(stageTmp, "patches"), {
        recursive: true,
      });
    }

    await runCmd("vp", [...STAGE_INSTALL_ARGS, "--ignore-scripts"], stageTmp, pnpmEnv);
    console.log(`[prewarm-mac-stage] Done. darwin-arm64 cache & store ready at ${cacheRoot}`);
  } finally {
    await runCmd("git", ["worktree", "remove", "--force", wsTmp], repoRoot, {}).catch(() => {});
    await NodeFSP.rm(wsTmp, { recursive: true, force: true }).catch(() => {});
    await NodeFSP.rm(stageTmp, { recursive: true, force: true }).catch(() => {});
  }
}

await main();
