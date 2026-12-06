// @effect-diagnostics nodeBuiltinImport:off - Runs macOS tools outside Electron's updater.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

export function macAppBundlePath(executablePath: string): string | null {
  const bundle = NodePath.dirname(NodePath.dirname(NodePath.dirname(executablePath)));
  return bundle.endsWith(".app") ? bundle : null;
}

// Squirrel.Mac installs only an update that satisfies the running app's designated requirement.
// An ad hoc signature pins the exact build, so no later build can pass that check.
export function isAdHocOrUnsigned(codesign: { status: number | null; stderr: string }): boolean {
  return codesign.status !== 0 || /^Signature=adhoc$/m.test(codesign.stderr);
}

export function needsBundleSwap(bundlePath: string): boolean {
  const result = NodeChildProcess.spawnSync("/usr/bin/codesign", ["-dv", bundlePath], {
    encoding: "utf8",
  });
  return isAdHocOrUnsigned({ status: result.status, stderr: result.stderr ?? "" });
}

// Waits for the app to exit, swaps the bundle, and restores the old one if the move fails.
export const SWAP_BUNDLE_SCRIPT = [
  "pid=$1; stage=$2; staged=$3; app=$4; relaunch=$5",
  'while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done',
  'if mv "$app" "$stage/previous.app"; then',
  '  mv "$staged" "$app" || mv "$stage/previous.app" "$app"',
  "fi",
  '[ -d "$app" ] && rm -rf "$stage"',
  '[ "$relaunch" = 1 ] && open "$app"',
  "exit 0",
].join("\n");

/**
 * Extracts the downloaded update next to the installed bundle, so a failure surfaces before the
 * app quits and the final move stays on one volume, then hands the swap to a detached shell.
 */
export async function stageBundleSwap(input: {
  readonly zipPath: string;
  readonly bundlePath: string;
  readonly relaunch: boolean;
}): Promise<void> {
  const stage = await NodeFSP.mkdtemp(
    NodePath.join(
      NodePath.dirname(input.bundlePath),
      `.${NodePath.basename(input.bundlePath)}-update-`,
    ),
  );
  try {
    await execFile("/usr/bin/ditto", ["-x", "-k", input.zipPath, stage]);
    const staged = (await NodeFSP.readdir(stage)).find((entry) => entry.endsWith(".app"));
    if (staged === undefined) throw new Error(`No app bundle in ${input.zipPath}.`);
    const child = NodeChildProcess.spawn(
      "/bin/sh",
      [
        "-c",
        SWAP_BUNDLE_SCRIPT,
        "t3-update",
        String(process.pid),
        stage,
        NodePath.join(stage, staged),
        input.bundlePath,
        input.relaunch ? "1" : "0",
      ],
      { detached: true, stdio: "ignore" },
    );
    child.unref();
  } catch (error) {
    await NodeFSP.rm(stage, { recursive: true, force: true });
    throw error;
  }
}
