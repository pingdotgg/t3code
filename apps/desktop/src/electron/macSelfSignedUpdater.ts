// oxlint-disable effecttsgo/node-builtin-import -- Invokes macOS codesign, ditto, plutil, and detached swap helpers for electron-updater.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import type { MacUpdater } from "electron-updater";

export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type CommandRunner = (
  command: string,
  args: ReadonlyArray<string>,
  options?: { readonly env?: NodeJS.ProcessEnv },
) => Promise<CommandResult>;

export type MacAppSignature =
  | {
      readonly kind: "apple";
      readonly teamIdentifier: string | null;
      readonly authorities: ReadonlyArray<string>;
    }
  | {
      readonly kind: "self-signed";
      readonly authority: string;
      readonly authorities: ReadonlyArray<string>;
      readonly leafCertSha256: string;
    }
  | { readonly kind: "ad-hoc" }
  | { readonly kind: "unsigned"; readonly reason: string };

export type MacUpdaterMode =
  | { readonly mode: "passthrough" }
  | {
      readonly mode: "self-signed";
      readonly appBundlePath: string;
      readonly identity: Extract<MacAppSignature, { readonly kind: "self-signed" }>;
    }
  | { readonly mode: "unsupported"; readonly reason: string };

export interface StagedMacUpdate {
  readonly stagingDir: string;
  readonly stagedAppPath: string;
  readonly targetAppPath: string;
  readonly version: string;
}

export interface MacUpdaterDownloadEvent {
  readonly version: string;
  readonly downloadedFile: string;
}

export interface MacUpdaterInternals {
  readonly channel: string | null;
  readonly app: {
    readonly version: string;
    readonly isPackaged: boolean;
    quit: () => void;
  };
  readonly downloadedUpdateHelper: {
    readonly file: string | null;
  } | null;
  updateDownloaded: (
    zipFileInfo: unknown,
    event: MacUpdaterDownloadEvent,
  ) => Promise<Array<string>>;
  dispatchUpdateDownloaded: (event: MacUpdaterDownloadEvent) => void;
  quitAndInstall: (isSilent?: boolean, isForceRunAfter?: boolean) => void;
}

export interface MacSelfSignedDependencies {
  readonly execPath?: string;
  readonly parentPid?: number;
  readonly runCommand?: CommandRunner;
  readonly spawnHelper?: (
    input: SpawnReplaceHelperInput,
  ) => Promise<(() => void) | void> | (() => void) | void;
}

export interface SpawnReplaceHelperInput {
  readonly parentPid: number;
  readonly targetAppPath: string;
  readonly stagedAppPath: string;
  readonly stagingDir: string;
  readonly relaunch: boolean;
  readonly expectedCertSha256: string;
}

const APPLE_EXACT_AUTHORITIES: ReadonlySet<string> = new Set([
  "Apple Root CA",
  "Apple Worldwide Developer Relations Certification Authority",
  "Developer ID Certification Authority",
  "Apple Code Signing Certification Authority",
  "Software Signing",
  "macOS Software Signing",
]);

const APPLE_AUTHORITY_PREFIXES: ReadonlyArray<string> = [
  "Developer ID Application:",
  "Apple Development:",
  "Apple Distribution:",
  "3rd Party Mac Developer Application:",
  "Mac Developer:",
];

export const MAC_SELF_SIGNED_REPLACE_SCRIPT = [
  "set -eu",
  'parent_pid="$1"',
  'target_app="$2"',
  'staged_app="$3"',
  'staging_dir="$4"',
  'relaunch="$5"',
  'expected_cert_sha256="$6"',
  'backup_app="$staging_dir/previous.app"',
  "",
  "relaunch_app() {",
  '  if [ "$relaunch" = "1" ] && [ -d "$target_app" ] && [ ! -L "$target_app" ]; then',
  "    sleep 0.2",
  '    open "$target_app" || (sleep 1 && open -n "$target_app") || true',
  "  fi",
  "}",
  "",
  "fail_and_relaunch() {",
  '  rm -rf "$staging_dir" || true',
  "  relaunch_app",
  "  exit 1",
  "}",
  "",
  "attempts=0",
  'while kill -0 "$parent_pid" 2>/dev/null; do',
  "  attempts=$((attempts + 1))",
  '  if [ "$attempts" -ge 300 ]; then',
  '    rm -rf "$staging_dir" || true',
  "    exit 1",
  "  fi",
  "  sleep 0.2",
  "done",
  "",
  'if [ ! -d "$staged_app" ] || [ -L "$staged_app" ] || [ -L "$target_app" ]; then',
  "  fail_and_relaunch",
  "fi",
  "",
  'if ! codesign --verify --deep --strict "$staged_app" 2>/dev/null; then',
  "  fail_and_relaunch",
  "fi",
  "",
  'verify_prefix="$staging_dir/reverify-cert-"',
  'if ! codesign -d --extract-certificates="$verify_prefix" "$staged_app" 2>/dev/null || [ ! -s "${verify_prefix}0" ]; then',
  "  fail_and_relaunch",
  "fi",
  "",
  "if command -v shasum >/dev/null 2>&1; then",
  '  actual_sha256="$(shasum -a 256 "${verify_prefix}0" | awk \'{ print tolower($1) }\')"',
  "else",
  '  actual_sha256="$(sha256sum "${verify_prefix}0" | awk \'{ print tolower($1) }\')"',
  "fi",
  'if [ "$actual_sha256" != "$expected_cert_sha256" ]; then',
  "  fail_and_relaunch",
  "fi",
  "",
  "backed_up=false",
  'if [ -e "$target_app" ]; then',
  '  if ! mv "$target_app" "$backup_app"; then',
  "    fail_and_relaunch",
  "  fi",
  "  backed_up=true",
  "fi",
  "",
  'if ! mv "$staged_app" "$target_app"; then',
  '  if [ "$backed_up" = true ] && [ ! -e "$target_app" ] && [ -e "$backup_app" ]; then',
  '    if mv "$backup_app" "$target_app"; then',
  '      rm -rf "$staging_dir" || true',
  "      relaunch_app",
  "    fi",
  "  else",
  '    rm -rf "$staging_dir" || true',
  "  fi",
  "  exit 1",
  "fi",
  "",
  'rm -rf "$staging_dir" || true',
  "relaunch_app",
].join("\n");

const defaultCommandRunner: CommandRunner = (command, args, options) =>
  new Promise<CommandResult>((resolve, reject) => {
    const child = NodeChildProcess.spawn(command, args, {
      env: options?.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("error", reject);
    child.once("close", (code) => {
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });

export function resolveMacAppBundlePath(execPath: string): string | null {
  const normalized = NodePath.resolve(execPath);
  const macOsDir = NodePath.dirname(normalized);
  if (NodePath.basename(macOsDir) !== "MacOS") return null;
  const contentsDir = NodePath.dirname(macOsDir);
  if (NodePath.basename(contentsDir) !== "Contents") return null;
  const bundlePath = NodePath.dirname(contentsDir);
  return bundlePath.endsWith(".app") ? bundlePath : null;
}

function isAppleSigningAuthority(authority: string): boolean {
  return (
    APPLE_EXACT_AUTHORITIES.has(authority) ||
    APPLE_AUTHORITY_PREFIXES.some((prefix) => authority.startsWith(prefix))
  );
}

function parseCodesignDetails(stderr: string): {
  readonly isAdhoc: boolean;
  readonly teamIdentifier: string | null;
  readonly authorities: ReadonlyArray<string>;
} {
  let isAdhoc = false;
  let teamIdentifier: string | null = null;
  const authorities: Array<string> = [];

  for (const rawLine of stderr.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line === "Signature=adhoc" || /^CodeDirectory\b.*\badhoc\b/u.test(line)) {
      isAdhoc = true;
      continue;
    }
    if (line.startsWith("TeamIdentifier=")) {
      const value = line.slice("TeamIdentifier=".length).trim();
      teamIdentifier = value && value !== "not set" ? value : null;
      continue;
    }
    if (line.startsWith("Authority=")) {
      const value = line.slice("Authority=".length).trim();
      if (value) authorities.push(value);
    }
  }

  return { isAdhoc, teamIdentifier, authorities };
}

export function compareMacOsVersions(installed: string, minimum: string): number {
  const parseParts = (raw: string): ReadonlyArray<number> | null => {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const parts = trimmed.split(".");
    const numbers: Array<number> = [];
    for (const part of parts) {
      if (!/^\d+$/u.test(part)) return null;
      numbers.push(Number(part));
    }
    return numbers;
  };
  const current = parseParts(installed);
  const required = parseParts(minimum);
  if (current === null || required === null) return -1;
  const length = Math.max(current.length, required.length);
  for (let index = 0; index < length; index += 1) {
    const left = current[index] ?? 0;
    const right = required[index] ?? 0;
    if (left !== right) return left > right ? 1 : -1;
  }
  return 0;
}

export async function inspectMacAppSignature(
  appPath: string,
  runCommand: CommandRunner = defaultCommandRunner,
): Promise<MacAppSignature> {
  const display = await runCommand("codesign", ["-dvvv", appPath]);
  if (display.exitCode !== 0) {
    const detail = display.stderr.trim() || display.stdout.trim() || "codesign -dvvv failed";
    return { kind: "unsigned", reason: detail };
  }
  const details = parseCodesignDetails(display.stderr);
  if (details.isAdhoc) {
    return { kind: "ad-hoc" };
  }
  if (
    details.teamIdentifier !== null ||
    details.authorities.some((authority) => isAppleSigningAuthority(authority))
  ) {
    return {
      kind: "apple",
      teamIdentifier: details.teamIdentifier,
      authorities: details.authorities,
    };
  }
  if (details.authorities.length === 0) {
    return { kind: "unsigned", reason: "Code signature does not declare a signing authority." };
  }

  const tempDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-mac-cert-"));
  try {
    const prefix = NodePath.join(tempDir, "cert-");
    const extract = await runCommand("codesign", [
      "-d",
      `--extract-certificates=${prefix}`,
      appPath,
    ]);
    if (extract.exitCode !== 0) {
      const detail = extract.stderr.trim() || "codesign --extract-certificates failed";
      return { kind: "unsigned", reason: detail };
    }
    const leafPath = `${prefix}0`;
    let leafBytes: Buffer;
    try {
      leafBytes = await NodeFSP.readFile(leafPath);
    } catch {
      return { kind: "unsigned", reason: "Missing leaf signing certificate in code signature." };
    }
    if (leafBytes.length === 0) {
      return { kind: "unsigned", reason: "Empty leaf signing certificate in code signature." };
    }
    const leafCertSha256 = NodeCrypto.createHash("sha256").update(leafBytes).digest("hex");
    return {
      kind: "self-signed",
      authority: details.authorities[0]!,
      authorities: details.authorities,
      leafCertSha256,
    };
  } finally {
    await NodeFSP.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function readPlistString(
  plistPath: string,
  key: string,
  runCommand: CommandRunner,
  optional = false,
): Promise<string | null> {
  const result = await runCommand("plutil", ["-extract", key, "raw", "-o", "-", plistPath]);
  if (result.exitCode !== 0) {
    if (optional) return null;
    throw new Error(`Could not read ${key} from ${plistPath}.`);
  }
  const value = result.stdout.trim();
  if (!value) {
    if (optional) return null;
    throw new Error(`Empty ${key} in ${plistPath}.`);
  }
  return value;
}

async function validateTargetAppPath(appBundlePath: string): Promise<void> {
  if (appBundlePath.includes("/AppTranslocation/")) {
    throw new Error(
      "Cannot update in place while running from App Translocation. Move the app to /Applications and reopen it.",
    );
  }
  if (appBundlePath.startsWith("/Volumes/")) {
    throw new Error(
      "Cannot update in place while running from a mounted disk image. Copy the app to /Applications and reopen it.",
    );
  }
  const stat = await NodeFSP.lstat(appBundlePath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(
      `Refusing to replace a symbolic link or non-directory app at ${appBundlePath}.`,
    );
  }
  const installDir = NodePath.dirname(appBundlePath);
  try {
    await NodeFSP.access(installDir, NodeFS.constants.W_OK);
  } catch {
    throw new Error(`Cannot write to ${installDir} to replace the installed app.`);
  }
  try {
    await NodeFSP.access(appBundlePath, NodeFS.constants.W_OK);
  } catch {
    throw new Error(`Cannot replace ${appBundlePath} because it is not writable.`);
  }
}

export async function stageAndVerifyMacSelfSignedUpdate(input: {
  readonly currentAppPath: string;
  readonly currentVersion: string;
  readonly currentIdentity: Extract<MacAppSignature, { readonly kind: "self-signed" }>;
  readonly downloadedZipPath: string;
  readonly expectedVersion?: string | undefined;
  readonly runCommand?: CommandRunner;
}): Promise<StagedMacUpdate> {
  const runCommand = input.runCommand ?? defaultCommandRunner;

  if (desktopUpdateChannelOf(input.currentVersion) !== "nightly") {
    throw new Error("Self-signed macOS automatic updates are only supported for nightly builds.");
  }
  if (
    input.expectedVersion !== undefined &&
    desktopUpdateChannelOf(input.expectedVersion) !== "nightly"
  ) {
    throw new Error("Self-signed macOS automatic updates are only supported for nightly builds.");
  }

  let zipStat: NodeFS.Stats;
  try {
    zipStat = await NodeFSP.stat(input.downloadedZipPath);
  } catch {
    throw new Error(`Downloaded update archive does not exist at ${input.downloadedZipPath}.`);
  }
  if (!zipStat.isFile()) {
    throw new Error(`Downloaded update archive is not a regular file: ${input.downloadedZipPath}.`);
  }

  await validateTargetAppPath(input.currentAppPath);
  const currentInfoPlist = NodePath.join(input.currentAppPath, "Contents", "Info.plist");
  const currentBundleId = await readPlistString(currentInfoPlist, "CFBundleIdentifier", runCommand);

  const installDir = NodePath.dirname(input.currentAppPath);
  const stagingDir = await NodeFSP.mkdtemp(NodePath.join(installDir, ".t3-update-"));

  try {
    const extractDir = NodePath.join(stagingDir, "extract");
    await NodeFSP.mkdir(extractDir, { recursive: true });

    const extract = await runCommand("ditto", ["-xk", input.downloadedZipPath, extractDir]);
    if (extract.exitCode !== 0) {
      throw new Error(
        `Failed to extract update archive with ditto: ${extract.stderr.trim() || `exit ${extract.exitCode}`}`,
      );
    }

    const extractedEntries = (await NodeFSP.readdir(extractDir)).filter(
      (entry) => entry !== "__MACOSX" && !entry.startsWith("."),
    );
    const appEntries = extractedEntries.filter((entry) => entry.endsWith(".app"));
    if (appEntries.length !== 1) {
      throw new Error(
        `Expected exactly one .app bundle in the update archive, found ${appEntries.length}.`,
      );
    }

    const stagedAppPath = NodePath.join(extractDir, appEntries[0]!);
    const stagedStat = await NodeFSP.lstat(stagedAppPath);
    if (stagedStat.isSymbolicLink() || !stagedStat.isDirectory()) {
      throw new Error("The extracted update .app bundle is not a regular directory.");
    }

    const stagedInfoPlist = NodePath.join(stagedAppPath, "Contents", "Info.plist");
    const stagedBundleId = await readPlistString(stagedInfoPlist, "CFBundleIdentifier", runCommand);
    if (stagedBundleId !== currentBundleId) {
      throw new Error(
        `Update bundle identifier mismatch: expected ${currentBundleId}, got ${stagedBundleId}.`,
      );
    }

    const stagedVersion =
      (await readPlistString(stagedInfoPlist, "CFBundleShortVersionString", runCommand)) ?? "";
    if (desktopUpdateChannelOf(stagedVersion) !== "nightly") {
      throw new Error(
        `Self-signed macOS automatic updates only accept nightly builds, got ${stagedVersion}.`,
      );
    }
    if (input.expectedVersion !== undefined && stagedVersion !== input.expectedVersion) {
      throw new Error(
        `Update version mismatch: expected ${input.expectedVersion}, got ${stagedVersion}.`,
      );
    }

    const stagedExecutable = await readPlistString(
      stagedInfoPlist,
      "CFBundleExecutable",
      runCommand,
    );
    const stagedExecutablePath = NodePath.join(
      stagedAppPath,
      "Contents",
      "MacOS",
      stagedExecutable!,
    );
    let executableStat: NodeFS.Stats;
    try {
      executableStat = await NodeFSP.lstat(stagedExecutablePath);
    } catch {
      throw new Error(`Missing executable ${stagedExecutable} inside the staged app bundle.`);
    }
    if (executableStat.isSymbolicLink() || !executableStat.isFile()) {
      throw new Error(`Invalid executable ${stagedExecutable} inside the staged app bundle.`);
    }

    const minimumSystemVersion = await readPlistString(
      stagedInfoPlist,
      "LSMinimumSystemVersion",
      runCommand,
      true,
    );
    if (minimumSystemVersion !== null) {
      const swVers = await runCommand("sw_vers", ["-productVersion"], {
        env: { ...process.env, SYSTEM_VERSION_COMPAT: "0" },
      });
      if (swVers.exitCode !== 0) {
        throw new Error("Could not determine the installed macOS version.");
      }
      const installedSystemVersion = swVers.stdout.trim();
      if (compareMacOsVersions(installedSystemVersion, minimumSystemVersion) < 0) {
        throw new Error(
          `This update requires macOS ${minimumSystemVersion} or newer; this Mac runs ${installedSystemVersion}.`,
        );
      }
    }

    const verify = await runCommand("codesign", ["--verify", "--deep", "--strict", stagedAppPath]);
    if (verify.exitCode !== 0) {
      throw new Error(
        `Staged app signature verification failed: ${verify.stderr.trim() || `exit ${verify.exitCode}`}`,
      );
    }

    const stagedSignature = await inspectMacAppSignature(stagedAppPath, runCommand);
    if (
      stagedSignature.kind !== "self-signed" ||
      stagedSignature.leafCertSha256 !== input.currentIdentity.leafCertSha256
    ) {
      throw new Error(
        "The downloaded update is not signed with the same self-signed certificate as the installed app.",
      );
    }

    // Best-effort cleanup so a manually downloaded archive never carries quarantine into place.
    await runCommand("xattr", ["-dr", "com.apple.quarantine", stagedAppPath]).catch(
      () => undefined,
    );

    return {
      stagingDir,
      stagedAppPath,
      targetAppPath: input.currentAppPath,
      version: stagedVersion,
    };
  } catch (error) {
    await NodeFSP.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

function spawnMacSelfSignedReplaceHelper(input: SpawnReplaceHelperInput): Promise<() => void> {
  return new Promise<() => void>((resolve, reject) => {
    const child = NodeChildProcess.spawn(
      "/bin/sh",
      [
        "-c",
        MAC_SELF_SIGNED_REPLACE_SCRIPT,
        "t3-macos-updater",
        String(input.parentPid),
        input.targetAppPath,
        input.stagedAppPath,
        input.stagingDir,
        input.relaunch ? "1" : "0",
        input.expectedCertSha256,
      ],
      {
        detached: true,
        stdio: "ignore",
        env: { ...process.env },
      },
    );
    child.once("error", reject);
    child.once("spawn", () => {
      child.removeListener("error", reject);
      child.on("error", () => undefined);
      child.unref();
      resolve(() => {
        try {
          if (child.pid !== undefined) {
            process.kill(child.pid, "SIGTERM");
          }
        } catch {
          // Helper already exited.
        }
      });
    });
  });
}

interface MacUpdaterState {
  modePromise?: Promise<MacUpdaterMode>;
  patchedDownload: boolean;
  installing: boolean;
  downloaded?: MacUpdaterDownloadEvent;
}

const updaterStates = new WeakMap<object, MacUpdaterState>();

function getUpdaterState(updater: object): MacUpdaterState {
  let state = updaterStates.get(updater);
  if (!state) {
    state = { patchedDownload: false, installing: false };
    updaterStates.set(updater, state);
  }
  return state;
}

export function resolveMacUpdaterMode(
  updater: MacUpdaterInternals,
  deps: MacSelfSignedDependencies = {},
): Promise<MacUpdaterMode> {
  const state = getUpdaterState(updater);
  if (!state.modePromise) {
    state.modePromise = (async (): Promise<MacUpdaterMode> => {
      if (!updater.app.isPackaged) {
        return { mode: "passthrough" };
      }
      const execPath = deps.execPath ?? process.execPath;
      const appBundlePath = resolveMacAppBundlePath(execPath);
      if (appBundlePath === null) {
        return { mode: "passthrough" };
      }
      const signature = await inspectMacAppSignature(appBundlePath, deps.runCommand);
      switch (signature.kind) {
        case "apple":
          return { mode: "passthrough" };
        case "self-signed":
          return { mode: "self-signed", appBundlePath, identity: signature };
        case "ad-hoc":
          return {
            mode: "unsupported",
            reason:
              "Ad-hoc signed macOS builds do not support in-place automatic updates. Install a self-signed nightly build or update manually.",
          };
        case "unsigned":
          return {
            mode: "unsupported",
            reason: `Cannot use in-place macOS updates for an unsigned build: ${signature.reason}`,
          };
      }
    })().catch((error) => {
      delete state.modePromise;
      throw error;
    });
  }
  return state.modePromise;
}

function assertNightlySelfSignedCheck(updater: MacUpdaterInternals): void {
  if (desktopUpdateChannelOf(updater.app.version) !== "nightly") {
    throw new Error("Self-signed macOS automatic updates are only supported for nightly builds.");
  }
  if (updater.channel !== "nightly") {
    throw new Error(
      "Self-signed macOS automatic updates are only supported on the nightly channel.",
    );
  }
}

function installMacDownloadInterceptor(
  updater: MacUpdaterInternals,
  deps: MacSelfSignedDependencies = {},
): void {
  const state = getUpdaterState(updater);
  if (state.patchedDownload) return;
  state.patchedDownload = true;

  const originalUpdateDownloaded = updater.updateDownloaded.bind(updater);
  updater.updateDownloaded = async (zipFileInfo, event) => {
    const resolved = await resolveMacUpdaterMode(updater, deps);
    if (resolved.mode === "passthrough") {
      return originalUpdateDownloaded(zipFileInfo, event);
    }
    if (resolved.mode === "unsupported") {
      throw new Error(resolved.reason);
    }
    if (
      desktopUpdateChannelOf(updater.app.version) !== "nightly" ||
      desktopUpdateChannelOf(event.version) !== "nightly"
    ) {
      throw new Error("Self-signed macOS automatic updates are only supported for nightly builds.");
    }
    state.downloaded = {
      version: event.version,
      downloadedFile: event.downloadedFile,
    };
    updater.dispatchUpdateDownloaded(event);
    return [];
  };
}

async function prepareMacUpdater(
  updater: MacUpdater | MacUpdaterInternals,
  deps: MacSelfSignedDependencies = {},
): Promise<void> {
  const internals = updater as unknown as MacUpdaterInternals;
  installMacDownloadInterceptor(internals, deps);
  const resolved = await resolveMacUpdaterMode(internals, deps);
  if (resolved.mode === "unsupported") {
    throw new Error(resolved.reason);
  }
  if (resolved.mode === "self-signed") {
    assertNightlySelfSignedCheck(internals);
  }
}

export async function prepareMacCheckForUpdates(
  updater: MacUpdater | MacUpdaterInternals,
  deps: MacSelfSignedDependencies = {},
): Promise<void> {
  return prepareMacUpdater(updater, deps);
}

export async function prepareMacDownloadUpdate(
  updater: MacUpdater | MacUpdaterInternals,
  deps: MacSelfSignedDependencies = {},
): Promise<void> {
  return prepareMacUpdater(updater, deps);
}

export async function installMacUpdate(
  updater: MacUpdater | MacUpdaterInternals,
  isSilent: boolean,
  isForceRunAfter: boolean,
  deps: MacSelfSignedDependencies = {},
): Promise<void> {
  const internals = updater as unknown as MacUpdaterInternals;
  const resolved = await resolveMacUpdaterMode(internals, deps);
  if (resolved.mode === "passthrough") {
    internals.quitAndInstall(isSilent, isForceRunAfter);
    return;
  }
  if (resolved.mode === "unsupported") {
    throw new Error(resolved.reason);
  }
  assertNightlySelfSignedCheck(internals);

  const state = getUpdaterState(internals);
  if (state.installing) return;

  const downloadedZipPath =
    state.downloaded?.downloadedFile ?? internals.downloadedUpdateHelper?.file ?? null;
  if (!downloadedZipPath) {
    throw new Error("No downloaded macOS update archive is available to install.");
  }

  state.installing = true;
  let staged: StagedMacUpdate | undefined;
  let cancelHelper: (() => void) | undefined;
  try {
    staged = await stageAndVerifyMacSelfSignedUpdate({
      currentAppPath: resolved.appBundlePath,
      currentVersion: internals.app.version,
      currentIdentity: resolved.identity,
      downloadedZipPath,
      expectedVersion: state.downloaded?.version,
      ...(deps.runCommand ? { runCommand: deps.runCommand } : {}),
    });
    const spawnHelper = deps.spawnHelper ?? spawnMacSelfSignedReplaceHelper;
    const cancel = await spawnHelper({
      parentPid: deps.parentPid ?? process.pid,
      targetAppPath: staged.targetAppPath,
      stagedAppPath: staged.stagedAppPath,
      stagingDir: staged.stagingDir,
      relaunch: isForceRunAfter,
      expectedCertSha256: resolved.identity.leafCertSha256,
    });
    if (typeof cancel === "function") {
      cancelHelper = cancel;
    }
    internals.app.quit();
  } catch (error) {
    state.installing = false;
    cancelHelper?.();
    if (staged) {
      await NodeFSP.rm(staged.stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  }
}
