// @effect-diagnostics nodeBuiltinImport:off - Test helper probes local filesystem for a Playwright-compatible Chromium binary.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { chromium } from "playwright-core";
import { VERSION } from "./PreviewBrowser.ts";

function chromePlatform(platform: NodeJS.Platform, arch: string): string | null {
  switch (platform) {
    case "linux":
      return arch === "x64" ? "linux64" : arch === "arm64" ? "linux-arm64" : null;
    case "darwin":
      return arch === "arm64" ? "mac-arm64" : arch === "x64" ? "mac-x64" : null;
    case "win32":
      return arch === "ia32" ? "win32" : arch === "x64" || arch === "arm64" ? "win64" : null;
    default:
      return null;
  }
}

function resolveTestChromiumExecutablePath(): string | undefined {
  const envPath =
    process.env.T3CODE_CHROME_EXECUTABLE_PATH?.trim() ||
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim();
  if (envPath && NodeFS.existsSync(envPath)) return envPath;

  const playwrightExecutable = chromium.executablePath();
  if (playwrightExecutable && NodeFS.existsSync(playwrightExecutable)) {
    return undefined;
  }

  const hostPlatform = HostProcess.Platform.defaultValue();
  const platform = chromePlatform(hostPlatform, HostProcess.Architecture.defaultValue());
  if (platform !== null) {
    const exeName =
      hostPlatform === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell";
    const home = NodeOS.homedir();
    for (const base of [NodePath.join(home, ".agentvela"), NodePath.join(home, ".t3")]) {
      const pinned = NodePath.join(
        base,
        "tools",
        "chrome-headless-shell",
        platform,
        VERSION,
        exeName,
      );
      if (NodeFS.existsSync(pinned)) return pinned;
    }
  }
  return undefined;
}

export function testChromiumLaunchOptions(): { readonly executablePath?: string } {
  const executablePath = resolveTestChromiumExecutablePath();
  return executablePath === undefined ? {} : { executablePath };
}
