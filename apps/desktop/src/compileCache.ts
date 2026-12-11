// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import { enablePreparedServerCache } from "../../../scripts/lib/server-compile-cache.ts";

function resolveAppImageCompileCacheKey(appImagePath: string): string {
  const versionPart = process.versions.electron || process.version;
  try {
    const stat = NodeFS.statSync(appImagePath);
    return NodeZlib.crc32(`${appImagePath}:${stat.size}:${stat.mtimeMs}:${versionPart}`).toString(
      16,
    );
  } catch {
    return NodeZlib.crc32(`${appImagePath}:${versionPart}`).toString(16);
  }
}

// Linux /tmp is shared; macOS and Windows temp dirs are per user.
// Key AppImage caches by binary identity + Electron version with portable mode enabled so
// different AppImage versions never collide while main-process bytecode stays warm across launches.
try {
  const cacheRoot =
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Loads before any Effect runtime.
    process.platform === "linux"
      ? process.env.XDG_CACHE_HOME || NodePath.join(NodeOS.homedir(), ".cache")
      : NodeOS.tmpdir();
  const directory = NodePath.join(cacheRoot, "t3code", "compile-cache");
  const prepared =
    process.env.ELECTRON_RUN_AS_NODE === "1" &&
    enablePreparedServerCache(process.argv[1] ?? "", directory);
  if (!prepared) {
    const appImagePath = process.env.APPIMAGE;
    const targetDirectory = appImagePath
      ? NodePath.join(directory, "appimage", resolveAppImageCompileCacheKey(appImagePath))
      : directory;
    NodeModule.enableCompileCache({
      directory: targetDirectory,
      portable: true,
    });
  }
} catch {}
