// @effect-diagnostics nodeBuiltinImport:off
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { enablePreparedServerCache } from "../../../scripts/lib/server-compile-cache.ts";

// Linux /tmp is shared; macOS and Windows temp dirs are per user.
// AppImage mounts change paths each launch, so Node's path-keyed cache would miss and accumulate copies.
try {
  if (!process.env.APPIMAGE || process.env.ELECTRON_RUN_AS_NODE === "1") {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Loads before any Effect runtime.
    const platform = process.platform;
    const cacheRoot =
      platform === "linux"
        ? process.env.XDG_CACHE_HOME || NodePath.join(NodeOS.homedir(), ".cache")
        : NodeOS.tmpdir();
    const directory = NodePath.join(
      cacheRoot,
      platform === "darwin" ? "y3code" : "t3code",
      "compile-cache",
    );
    const prepared =
      platform !== "darwin" &&
      process.env.ELECTRON_RUN_AS_NODE === "1" &&
      enablePreparedServerCache(process.argv[1] ?? "", directory);
    if (!prepared && !process.env.APPIMAGE) {
      NodeModule.enableCompileCache(directory);
    }
  }
} catch {}
