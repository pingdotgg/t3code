// @effect-diagnostics nodeBuiltinImport:off - Runs macOS tools outside Electron's updater.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeUtil from "node:util";

import {
  MAC_UPDATE_PUBLIC_KEY,
  macUpdateArchiveArchitecture,
  macUpdateSignedMessage,
} from "@t3tools/shared/macUpdateSignature";
import { DESKTOP_APP_ID } from "@t3tools/shared/productIdentity";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

export function macAppBundlePath(executablePath: string): string | null {
  const bundle = NodePath.dirname(NodePath.dirname(NodePath.dirname(executablePath)));
  return bundle.endsWith(".app") ? bundle : null;
}

// Squirrel.Mac installs only an update that satisfies the running app's designated requirement.
// An ad hoc signature pins the exact build, so no later build can pass that check.
export function isAdHocOrUnsigned(codesign: { status: number | null; stderr: string }): boolean {
  const { status, stderr } = codesign;
  if (status === 0) {
    if (/^(?:Signature size=\d+$|Authority=\S)/m.test(stderr)) return false;
    if (/^Signature=adhoc$/m.test(stderr)) return true;
  } else if (status === 1 && stderr.trimEnd().endsWith(": code object is not signed at all")) {
    return true;
  }
  throw new Error("Could not determine the macOS code signature.", { cause: stderr.trim() });
}

export function needsBundleSwap(bundlePath: string, environment: NodeJS.ProcessEnv): boolean {
  const result = NodeChildProcess.spawnSync("/usr/bin/codesign", ["-dv", bundlePath], {
    encoding: "utf8",
    env: { ...environment, LC_ALL: "C" },
  });
  if (result.error) throw result.error;
  return isAdHocOrUnsigned({ status: result.status, stderr: result.stderr ?? "" });
}

export function resolveMacUpdateArchitecture(
  archiveName: string,
  runningArch: string,
  runningUnderArm64Translation: boolean,
): "arm64" | "x64" {
  const arch = macUpdateArchiveArchitecture(archiveName);
  if (arch === undefined) throw new Error(`Cannot tell the CPU of ${archiveName}.`);
  if (
    arch === runningArch ||
    (arch === "arm64" && runningArch === "x64" && runningUnderArm64Translation)
  ) {
    return arch;
  }
  throw new Error(`The ${arch} update does not run on ${runningArch}.`);
}

export async function verifyUpdateArchive(input: {
  readonly zipPath: string;
  readonly version: string;
  readonly arch: string;
  readonly signature: string | undefined;
  readonly publicKey?: string;
}): Promise<void> {
  if (!input.signature) throw new Error("The update is not signed for this installer.");
  const hash = NodeCrypto.createHash("sha512");
  await NodeStreamPromises.pipeline(NodeFS.createReadStream(input.zipPath), hash);
  const message = macUpdateSignedMessage({
    version: input.version,
    arch: input.arch,
    sha512: hash.digest("base64"),
  });
  const publicKey = NodeCrypto.createPublicKey({
    key: Buffer.from(input.publicKey ?? MAC_UPDATE_PUBLIC_KEY, "base64"),
    format: "der",
    type: "spki",
  });
  if (
    !NodeCrypto.verify(
      null,
      Buffer.from(message),
      publicKey,
      Buffer.from(input.signature, "base64"),
    )
  ) {
    throw new Error("The update signature does not match this product, version, and CPU.");
  }
}

const MACH_O_ARCH: Record<string, string> = { arm64: "arm64", x64: "x86_64" };

export function checkStagedBundle(
  staged: {
    readonly bundleId: string;
    readonly version: string;
    readonly executableDescription: string;
  },
  expected: { readonly version: string; readonly arch: string },
): void {
  if (staged.bundleId !== DESKTOP_APP_ID) {
    throw new Error(`The update is ${staged.bundleId}, not ${DESKTOP_APP_ID}.`);
  }
  if (staged.version !== expected.version) {
    throw new Error(`The update is version ${staged.version}, not ${expected.version}.`);
  }
  const cpu = MACH_O_ARCH[expected.arch];
  const executableArchs = staged.executableDescription.matchAll(
    /Mach-O 64-bit executable (arm64|x86_64)\b/g,
  );
  if (cpu === undefined || !Array.from(executableArchs).some((match) => match[1] === cpu)) {
    throw new Error(
      `The update does not run on ${expected.arch} (${staged.executableDescription.trim()}).`,
    );
  }
}

const plistValue = async (plist: string, key: string) =>
  (await execFile("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", plist])).stdout.trim();

// Keep the previous bundle until LaunchServices accepts the replacement.
export const SWAP_BUNDLE_SCRIPT = [
  "pid=$1; stage=$2; staged=$3; app=$4; relaunch=$5",
  'while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done',
  'previous="$stage/previous.app"',
  'if ! mv "$app" "$previous"; then',
  '  [ "$relaunch" = 1 ] && open "$app"',
  "  exit 1",
  "fi",
  'if mv "$staged" "$app"; then',
  '  if [ "$relaunch" != 1 ] || open "$app"; then',
  '    rm -rf "$stage"',
  "    exit 0",
  "  fi",
  '  mv "$app" "$staged" || exit 1',
  "fi",
  'mv "$previous" "$app" || exit 1',
  'rm -rf "$stage"',
  '[ "$relaunch" = 1 ] && open "$app"',
  "exit 1",
].join("\n");

/**
 * Verifies the downloaded update, extracts it next to the installed bundle so any failure
 * surfaces before the app quits and the final move stays on one volume, checks what it extracted,
 * then hands the swap to a detached shell.
 */
export async function stageBundleSwap(input: {
  readonly zipPath: string;
  readonly bundlePath: string;
  readonly version: string;
  readonly signature: string | undefined;
  readonly arch: string;
  readonly relaunch: boolean;
}): Promise<void> {
  const arch = input.arch;
  await verifyUpdateArchive(input);
  const stage = await NodeFSP.mkdtemp(
    NodePath.join(
      NodePath.dirname(input.bundlePath),
      `.${NodePath.basename(input.bundlePath)}-update-`,
    ),
  );
  try {
    await execFile("/usr/bin/ditto", ["-x", "-k", input.zipPath, stage]);
    const bundles = (await NodeFSP.readdir(stage)).filter((entry) => entry.endsWith(".app"));
    if (bundles.length !== 1) throw new Error(`Expected one app bundle in ${input.zipPath}.`);
    const staged = NodePath.join(stage, bundles[0]!);
    const plist = NodePath.join(staged, "Contents", "Info.plist");
    const executable = await plistValue(plist, "CFBundleExecutable");
    checkStagedBundle(
      {
        bundleId: await plistValue(plist, "CFBundleIdentifier"),
        version: await plistValue(plist, "CFBundleShortVersionString"),
        // lipo requires Xcode or the Command Line Tools.
        executableDescription: (
          await execFile("/usr/bin/file", [
            "-b",
            NodePath.join(staged, "Contents", "MacOS", executable),
          ])
        ).stdout,
      },
      { version: input.version, arch },
    );
    const child = NodeChildProcess.spawn(
      "/bin/sh",
      [
        "-c",
        SWAP_BUNDLE_SCRIPT,
        "t3-update",
        String(process.pid),
        stage,
        staged,
        input.bundlePath,
        input.relaunch ? "1" : "0",
      ],
      { detached: true, stdio: "ignore" },
    );
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.unref();
  } catch (error) {
    await NodeFSP.rm(stage, { recursive: true, force: true });
    throw error;
  }
}
