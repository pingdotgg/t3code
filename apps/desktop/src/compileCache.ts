// oxlint-disable effecttsgo/node-builtin-import -- enables Node's module compile cache at process start, before any Effect runtime exists
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { enableRuntimeCompileCache } from "../../../scripts/lib/compile-cache.ts";
import { enablePreparedServerCache } from "../../../scripts/lib/server-compile-cache.ts";

// Linux /tmp is shared; macOS and Windows temp dirs are per user.
// AppImage mounts change paths each launch, so Node's path-keyed cache would miss and accumulate copies.
try {
  if (!process.env.APPIMAGE || process.env.ELECTRON_RUN_AS_NODE === "1") {
    const xdgCacheHome = process.env.XDG_CACHE_HOME;
    const cacheRoot =
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Loads before any Effect runtime.
      process.platform === "linux"
        ? // The XDG spec ignores relative paths.
          xdgCacheHome && NodePath.isAbsolute(xdgCacheHome)
          ? xdgCacheHome
          : NodePath.join(NodeOS.homedir(), ".cache")
        : NodeOS.tmpdir();
    const directory = NodePath.join(cacheRoot, "cabricode", "compile-cache");
    const prepared =
      process.env.ELECTRON_RUN_AS_NODE === "1" &&
      enablePreparedServerCache(process.argv[1] ?? "", directory);
    if (!prepared && !process.env.APPIMAGE) {
      enableRuntimeCompileCache(directory);
    }
  }
} catch {}
