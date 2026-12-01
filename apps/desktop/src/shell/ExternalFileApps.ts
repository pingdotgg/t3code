// @effect-diagnostics nodeBuiltinImport:off -- Launches detached external applications outside Effect's process tree and validates platform paths.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  externalFileAppExtensionForPath,
  type ExternalFileAppResult,
  type ExternalFileApps,
  type OpenExternalFileApp,
} from "@t3tools/contracts";

const windowsDrivePath = /^[a-z]:[\\/]/iu;
const windowsNetworkPath = /^\\\\[^.?\\][^\\]*\\[^\\]/u;

export function isExternalFileAppPath(platform: NodeJS.Platform, path: string): boolean {
  if (path.includes("\0")) return false;
  if (platform === "win32") return windowsDrivePath.test(path) && /\.exe$/iu.test(path);
  if (platform === "darwin") return NodePath.posix.isAbsolute(path) && /\.app$/iu.test(path);
  return platform === "linux" && NodePath.posix.isAbsolute(path);
}

export function resolveExternalFileAppLaunch(
  platform: NodeJS.Platform,
  preferences: ExternalFileApps,
  request: OpenExternalFileApp,
  type: "file" | "directory",
) {
  const { action, path } = request;
  const paths = platform === "win32" ? NodePath.win32 : NodePath.posix;
  const application =
    action === "reveal"
      ? preferences.fileManager
      : type === "file"
        ? preferences.byExtension[externalFileAppExtensionForPath(path)]
        : null;
  if (!application) return null;
  if (!isExternalFileAppPath(platform, application)) return undefined;
  const target = action === "reveal" && type === "file" ? paths.dirname(path) : path;
  return platform === "darwin"
    ? { executable: "/usr/bin/open", args: ["-a", application, target] }
    : { executable: application, args: [target] };
}

export async function launchExternalFileApp(
  platform: NodeJS.Platform,
  preferences: ExternalFileApps,
  request: OpenExternalFileApp,
): Promise<ExternalFileAppResult> {
  const { path, action } = request;
  const configured =
    action === "reveal"
      ? preferences.fileManager
      : preferences.byExtension[externalFileAppExtensionForPath(path)];
  if (!configured) return "unconfigured";
  if (
    path.includes("\0") ||
    (platform === "win32"
      ? !windowsDrivePath.test(path) && !windowsNetworkPath.test(path)
      : !NodePath.posix.isAbsolute(path))
  ) {
    return "failed";
  }
  try {
    const info = await NodeFSP.stat(path);
    if (!info.isFile() && !info.isDirectory()) return "failed";
    const launch = resolveExternalFileAppLaunch(
      platform,
      preferences,
      request,
      info.isDirectory() ? "directory" : "file",
    );
    if (launch === null) return "unconfigured";
    if (launch === undefined) return "failed";
    return await new Promise<ExternalFileAppResult>((resolve) => {
      const child = NodeChildProcess.spawn(launch.executable, launch.args, {
        detached: platform !== "darwin",
        shell: false,
        stdio: "ignore",
        windowsHide: true,
      });
      child.once("error", () => resolve("failed"));
      if (platform === "darwin") {
        child.once("exit", (code) => resolve(code === 0 ? "opened" : "failed"));
        return;
      }
      child.once("spawn", () => {
        child.unref();
        resolve("opened");
      });
    });
  } catch {
    return "failed";
  }
}
