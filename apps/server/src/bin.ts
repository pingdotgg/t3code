// oxlint-disable effecttsgo/node-builtin-import -- The service launcher starts before the CLI runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeSea from "node:sea";
import * as NodeURL from "node:url";

import { isEntrypoint } from "./entrypoint.ts";

// Loads the CLI outside the launcher's module graph. Packaged builds embed it as a raw asset.
async function loadCliMain(): Promise<typeof import("./binMain.ts")> {
  if (!NodeSea.isSea()) return import("./binMain.ts");

  // Keep the executable's module URL so the CLI finds the web client and native packages beside it.
  const require = NodeModule.createRequire(import.meta.url);
  // require() resolves links in the executable path, such as a Windows junction.
  const cliUrl = NodeURL.pathToFileURL(require.resolve(process.execPath)).href;
  // The CLI's chunks are assets that appear to sit beside the executable. The hooks stay
  // registered because the CLI imports most of its chunks lazily.
  const assets = new Map([[cliUrl, "binMain.mjs"]]);
  for (const key of NodeSea.getAssetKeys()) {
    if (key !== "binMain.mjs") assets.set(new URL(key, cliUrl).href, key);
  }
  NodeModule.registerHooks({
    resolve(specifier, context, next) {
      const { parentURL } = context;
      const url =
        parentURL !== undefined && assets.has(parentURL) && specifier.startsWith("./")
          ? new URL(specifier, parentURL).href
          : undefined;
      if (url === undefined || !assets.has(url)) return next(specifier, context);
      return { url, format: "module", shortCircuit: true };
    },
    load(url, context, next) {
      const asset = assets.get(url);
      if (asset === undefined) return next(url, context);
      return {
        format: "module",
        source: new Uint8Array(NodeSea.getRawAsset(asset)),
        shortCircuit: true,
      };
    },
  });
  return require(process.execPath) as typeof import("./binMain.ts");
}

function ignoreOutputError(): void {}

if (
  isEntrypoint({
    moduleUrl: import.meta.url,
    entryPath: process.argv[1],
    runtimeMain: import.meta.main,
  })
) {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- The bootstrap runs before the CLI runtime.
  if (process.platform === "linux") {
    // Write /proc/self/comm instead of setting process.title so /proc/self/cmdline and
    // `ps -ww -o args=` keep the full command line for SSH tunnel checks and monitors.
    try {
      NodeFS.writeFileSync("/proc/self/comm", "t3");
    } catch {}
  }

  // A file open can hold a libuv thread until someone answers a macOS privacy prompt, and the
  // default 4 are too few to keep one free. Windows has no prompts and commits 8 MiB per thread.
  // oxlint-disable-next-line t3code/no-global-process-runtime -- The bootstrap runs before the CLI runtime.
  if (process.platform !== "win32" && process.env.UV_THREADPOOL_SIZE === undefined) {
    process.env.UV_THREADPOOL_SIZE = "8";
    // libuv reads the size once, on first use. Use it now so child processes don't inherit it.
    NodeCrypto.randomBytes(1, () => {});
    delete process.env.UV_THREADPOOL_SIZE;
  }

  // Logs go to stdout and stderr, which may be a closed desktop launcher pipe or a log file on
  // a full disk. Node emits a failed write as an unhandled stream error that crashes the process
  // and skips shutdown, so drop the line instead.
  process.stdout.on("error", ignoreOutputError);
  process.stderr.on("error", ignoreOutputError);

  // The launcher owns shutdown until its child exits, so it bypasses the Effect CLI runtime.
  // A service unit passes nothing, or on Windows the launcher's own flags; help and anything
  // else go through the full CLI.
  const launcher =
    process.argv[2] === "__service-launcher" ? await import("./cli/serviceLauncher.ts") : undefined;
  const launcherOptions = launcher?.parseServiceLauncherArgs(process.argv.slice(3));
  if (launcher !== undefined && launcherOptions !== undefined) {
    await launcher.runServiceLauncherCli(launcherOptions);
  } else if (process.argv[2] === "__process-launcher") {
    // Single executables host the launcher here; other builds run it with `node -e`.
    const { run } = await import("@effect/platform-node-shared/NodeChildProcessProxy");
    run();
  } else {
    const { runCliCommand } = await loadCliMain();
    await runCliCommand();
  }
}
