// oxlint-disable effecttsgo/node-builtin-import -- Exercises macOS self-signed updater helpers and shell swap script directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "vite-plus/test";

import {
  compareMacOsVersions,
  inspectMacAppSignature,
  installMacUpdate,
  MAC_SELF_SIGNED_REPLACE_SCRIPT,
  prepareMacCheckForUpdates,
  prepareMacDownloadUpdate,
  resolveMacAppBundlePath,
  stageAndVerifyMacSelfSignedUpdate,
  type CommandRunner,
  type MacUpdaterInternals,
  type SpawnReplaceHelperInput,
} from "./macSelfSignedUpdater.ts";

const CERT_A = Buffer.from("mock-self-signed-cert-a");
const CERT_B = Buffer.from("mock-self-signed-cert-b");
const CERT_A_SHA256 = NodeCrypto.createHash("sha256").update(CERT_A).digest("hex");

function makeSelfSignedCodesignStderr(authority = "T3 Code Fork Nightly"): string {
  return [
    "Executable=/Applications/T3 Code (Nightly).app/Contents/MacOS/T3 Code (Nightly)",
    "Identifier=com.t3tools.t3code",
    "CodeDirectory v=20400 size=256 flags=0x0(none) hashes=5+2 location=embedded",
    `Authority=${authority}`,
    "TeamIdentifier=not set",
  ].join("\n");
}

function makeAppleCodesignStderr(): string {
  return [
    "Executable=/Applications/T3 Code.app/Contents/MacOS/T3 Code",
    "Identifier=com.t3tools.t3code",
    "CodeDirectory v=20500 size=256 flags=0x10000(runtime) hashes=5+2 location=embedded",
    "Authority=Developer ID Application: T3 Tools (ABC1234567)",
    "Authority=Developer ID Certification Authority",
    "Authority=Apple Root CA",
    "TeamIdentifier=ABC1234567",
  ].join("\n");
}

function makeAdHocCodesignStderr(): string {
  return [
    "Executable=/Applications/T3 Code.app/Contents/MacOS/T3 Code",
    "Identifier=com.t3tools.t3code",
    "CodeDirectory v=20400 size=256 flags=0x2(adhoc) hashes=5+2 location=embedded",
    "Signature=adhoc",
    "TeamIdentifier=not set",
  ].join("\n");
}

async function createMockAppBundle(
  appDir: string,
  info: {
    readonly bundleId?: string;
    readonly version?: string;
    readonly executable?: string;
    readonly minimumSystemVersion?: string;
    readonly marker?: string;
  } = {},
): Promise<string> {
  const executable = info.executable ?? "T3 Code (Nightly)";
  await NodeFSP.mkdir(NodePath.join(appDir, "Contents", "MacOS"), { recursive: true });
  await NodeFSP.writeFile(
    NodePath.join(appDir, "Contents", "Info.plist"),
    JSON.stringify({
      CFBundleIdentifier: info.bundleId ?? "com.t3tools.t3code",
      CFBundleShortVersionString: info.version ?? "0.2.8-nightly.20261216.1",
      CFBundleExecutable: executable,
      ...(info.minimumSystemVersion ? { LSMinimumSystemVersion: info.minimumSystemVersion } : {}),
    }),
  );
  await NodeFSP.writeFile(NodePath.join(appDir, "Contents", "MacOS", executable), "#!/bin/sh\n", {
    mode: 0o755,
  });
  if (info.marker) {
    await NodeFSP.writeFile(NodePath.join(appDir, "marker.txt"), info.marker);
  }
  return NodePath.join(appDir, "Contents", "MacOS", executable);
}

function createFakeMacRunner(options: {
  readonly currentAppPath: string;
  readonly currentCert?: Buffer;
  readonly currentCodesignStderr?: string;
  readonly stagedAppName?: string;
  readonly stagedAppInfo?: {
    readonly bundleId?: string;
    readonly version?: string;
    readonly executable?: string;
    readonly minimumSystemVersion?: string;
    readonly marker?: string;
  };
  readonly stagedCert?: Buffer;
  readonly stagedCodesignStderr?: string;
  readonly stagedVerifyExitCode?: number;
  readonly systemMacOsVersion?: string;
}): {
  readonly calls: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }>;
  readonly runCommand: CommandRunner;
} {
  const calls: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> = [];
  const runCommand: CommandRunner = async (command, args) => {
    calls.push({ command, args });
    if (command === "codesign") {
      if (args[0] === "-dvvv") {
        const target = args[1] ?? "";
        const stderr =
          target === options.currentAppPath
            ? (options.currentCodesignStderr ?? makeSelfSignedCodesignStderr())
            : (options.stagedCodesignStderr ?? makeSelfSignedCodesignStderr());
        return { exitCode: 0, stdout: "", stderr };
      }
      if (args[0] === "-d" && args[1]?.startsWith("--extract-certificates=")) {
        const prefix = args[1].slice("--extract-certificates=".length);
        const target = args[2] ?? "";
        const certBytes =
          target === options.currentAppPath
            ? (options.currentCert ?? CERT_A)
            : (options.stagedCert ?? CERT_A);
        await NodeFSP.writeFile(`${prefix}0`, certBytes);
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "--verify") {
        const exitCode = options.stagedVerifyExitCode ?? 0;
        return {
          exitCode,
          stdout: "",
          stderr: exitCode === 0 ? "" : "code signature invalid",
        };
      }
    }
    if (command === "plutil") {
      const key = args[1] ?? "";
      const plistPath = args.at(-1) ?? "";
      const doc = JSON.parse(await NodeFSP.readFile(plistPath, "utf8")) as Record<string, string>;
      const value = doc[key];
      if (typeof value !== "string") {
        return { exitCode: 1, stdout: "", stderr: `missing ${key}` };
      }
      return { exitCode: 0, stdout: `${value}\n`, stderr: "" };
    }
    if (command === "sw_vers") {
      return { exitCode: 0, stdout: `${options.systemMacOsVersion ?? "15.2"}\n`, stderr: "" };
    }
    if (command === "ditto") {
      const extractDir = args[2]!;
      const appName = options.stagedAppName ?? "T3 Code (Nightly).app";
      await createMockAppBundle(NodePath.join(extractDir, appName), {
        version: "0.2.8-nightly.20261216.2",
        marker: "new-app",
        ...options.stagedAppInfo,
      });
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (command === "xattr") {
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
  };
  return { calls, runCommand };
}

function createFakeUpdater(overrides: Partial<MacUpdaterInternals> = {}) {
  const events: Array<{ readonly version: string; readonly downloadedFile: string }> = [];
  let originalUpdateDownloadedCalls = 0;
  let originalQuitAndInstallCalls = 0;
  let appQuitCalls = 0;

  const updater: MacUpdaterInternals = {
    channel: "nightly",
    app: {
      version: "0.2.8-nightly.20261216.1",
      isPackaged: true,
      quit: () => {
        appQuitCalls += 1;
      },
    },
    downloadedUpdateHelper: null,
    updateDownloaded: async () => {
      originalUpdateDownloadedCalls += 1;
      return [];
    },
    dispatchUpdateDownloaded: (event) => {
      events.push(event);
    },
    quitAndInstall: () => {
      originalQuitAndInstallCalls += 1;
    },
    ...overrides,
  };

  return {
    updater,
    events,
    counts: () => ({
      originalUpdateDownloadedCalls,
      originalQuitAndInstallCalls,
      appQuitCalls,
    }),
  };
}

describe("macSelfSignedUpdater", () => {
  it("resolves .app bundle paths and compares macOS versions", () => {
    expect(
      resolveMacAppBundlePath(
        "/Applications/T3 Code (Nightly).app/Contents/MacOS/T3 Code (Nightly)",
      ),
    ).toBe("/Applications/T3 Code (Nightly).app");
    expect(resolveMacAppBundlePath("/usr/local/bin/t3")).toBeNull();

    expect(compareMacOsVersions("13.10", "13.9.8")).toBeGreaterThan(0);
    expect(compareMacOsVersions("15.0", "15.0.0")).toBe(0);
    expect(compareMacOsVersions("13.0.1", "13.0.2")).toBeLessThan(0);
    expect(compareMacOsVersions("15.0", "invalid")).toBeLessThan(0);
  });

  it("classifies Apple Developer ID, system Apple, ad-hoc, self-signed, and unsigned signatures", async () => {
    const runner = (stderr: string, exitCode = 0, cert?: Buffer): CommandRunner => {
      return async (_cmd, args) => {
        if (args[0] === "-dvvv") {
          return { exitCode, stdout: "", stderr };
        }
        if (args[0] === "-d" && args[1]?.startsWith("--extract-certificates=")) {
          const prefix = args[1].slice("--extract-certificates=".length);
          if (cert) {
            await NodeFSP.writeFile(`${prefix}0`, cert);
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected" };
      };
    };

    const apple = await inspectMacAppSignature("/app", runner(makeAppleCodesignStderr()));
    expect(apple.kind).toBe("apple");

    const appleSystem = await inspectMacAppSignature(
      "/bin/ls",
      runner("Authority=macOS Software Signing\nAuthority=Apple Root CA\nTeamIdentifier=not set"),
    );
    expect(appleSystem.kind).toBe("apple");

    const adHoc = await inspectMacAppSignature("/app", runner(makeAdHocCodesignStderr()));
    expect(adHoc).toEqual({ kind: "ad-hoc" });

    const selfSigned = await inspectMacAppSignature(
      "/app",
      runner(makeSelfSignedCodesignStderr("T3 Code Fork Nightly"), 0, CERT_A),
    );
    expect(selfSigned).toEqual({
      kind: "self-signed",
      authority: "T3 Code Fork Nightly",
      authorities: ["T3 Code Fork Nightly"],
      leafCertSha256: CERT_A_SHA256,
    });

    const unsigned = await inspectMacAppSignature("/app", runner("code object is not signed", 1));
    expect(unsigned.kind).toBe("unsigned");
  });

  it("passes through Apple Developer ID builds and blocks ad-hoc or non-nightly self-signed updates", async () => {
    const execPath = "/Applications/T3 Code (Nightly).app/Contents/MacOS/T3 Code (Nightly)";
    const appPath = "/Applications/T3 Code (Nightly).app";

    // Apple Developer ID: delegates cleanly without interception.
    const appleMock = createFakeUpdater({
      channel: "latest",
      app: { version: "0.2.8", isPackaged: true, quit: () => undefined },
    });
    const appleRunner = createFakeMacRunner({
      currentAppPath: appPath,
      currentCodesignStderr: makeAppleCodesignStderr(),
    }).runCommand;
    await prepareMacCheckForUpdates(appleMock.updater, { execPath, runCommand: appleRunner });
    await appleMock.updater.updateDownloaded(
      {},
      { version: "0.2.9", downloadedFile: "/tmp/update.zip" },
    );
    await installMacUpdate(appleMock.updater, true, true, { execPath, runCommand: appleRunner });
    expect(appleMock.counts()).toEqual({
      originalUpdateDownloadedCalls: 1,
      originalQuitAndInstallCalls: 1,
      appQuitCalls: 0,
    });

    // Ad-hoc build: refuses check, download, and install.
    const adHocMock = createFakeUpdater();
    const adHocRunner = createFakeMacRunner({
      currentAppPath: appPath,
      currentCodesignStderr: makeAdHocCodesignStderr(),
    }).runCommand;
    await expect(
      prepareMacCheckForUpdates(adHocMock.updater, { execPath, runCommand: adHocRunner }),
    ).rejects.toThrow(/Ad-hoc signed macOS builds/u);
    await expect(
      prepareMacDownloadUpdate(adHocMock.updater, { execPath, runCommand: adHocRunner }),
    ).rejects.toThrow(/Ad-hoc signed macOS builds/u);
    await expect(
      installMacUpdate(adHocMock.updater, true, true, { execPath, runCommand: adHocRunner }),
    ).rejects.toThrow(/Ad-hoc signed macOS builds/u);

    // Self-signed build on stable channel: rejected across check, download, and install (nightly-only).
    const selfSignedStableChannel = createFakeUpdater({ channel: "latest" });
    const selfSignedRunner = createFakeMacRunner({ currentAppPath: appPath }).runCommand;
    await expect(
      prepareMacCheckForUpdates(selfSignedStableChannel.updater, {
        execPath,
        runCommand: selfSignedRunner,
      }),
    ).rejects.toThrow(/only supported on the nightly channel/u);
    await expect(
      installMacUpdate(selfSignedStableChannel.updater, true, true, {
        execPath,
        runCommand: selfSignedRunner,
      }),
    ).rejects.toThrow(/only supported on the nightly channel/u);

    // Self-signed non-nightly app version: rejected (nightly-only).
    const selfSignedStableBuild = createFakeUpdater({
      channel: "nightly",
      app: { version: "0.2.8", isPackaged: true, quit: () => undefined },
    });
    await expect(
      prepareMacCheckForUpdates(selfSignedStableBuild.updater, {
        execPath,
        runCommand: selfSignedRunner,
      }),
    ).rejects.toThrow(/only supported for nightly builds/u);
  });

  it("rejects unsafe target paths, certificate mismatches, and non-nightly staged bundles", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-mac-updater-reject-"));
    try {
      const zipPath = NodePath.join(root, "update.zip");
      await NodeFSP.writeFile(zipPath, "zip-bytes");
      const currentIdentity = {
        kind: "self-signed" as const,
        authority: "T3 Code Fork Nightly",
        authorities: ["T3 Code Fork Nightly"],
        leafCertSha256: CERT_A_SHA256,
      };

      // Mounted DMG / AppTranslocation paths are refused before staging.
      await expect(
        stageAndVerifyMacSelfSignedUpdate({
          currentAppPath: "/Volumes/T3 Code/T3 Code (Nightly).app",
          currentVersion: "0.2.8-nightly.20261216.1",
          currentIdentity,
          downloadedZipPath: zipPath,
        }),
      ).rejects.toThrow(/mounted disk image/u);
      await expect(
        stageAndVerifyMacSelfSignedUpdate({
          currentAppPath: "/private/var/folders/xx/AppTranslocation/abc/d/T3 Code (Nightly).app",
          currentVersion: "0.2.8-nightly.20261216.1",
          currentIdentity,
          downloadedZipPath: zipPath,
        }),
      ).rejects.toThrow(/App Translocation/u);

      const appsDir = NodePath.join(root, "Applications");
      await NodeFSP.mkdir(appsDir);
      const currentAppPath = NodePath.join(appsDir, "T3 Code (Nightly).app");
      await createMockAppBundle(currentAppPath, {
        version: "0.2.8-nightly.20261216.1",
        marker: "old-app",
      });

      // Symlinked target .app must be refused before staging.
      const symlinkAppPath = NodePath.join(appsDir, "Linked.app");
      await NodeFSP.symlink(currentAppPath, symlinkAppPath);
      await expect(
        stageAndVerifyMacSelfSignedUpdate({
          currentAppPath: symlinkAppPath,
          currentVersion: "0.2.8-nightly.20261216.1",
          currentIdentity,
          downloadedZipPath: zipPath,
        }),
      ).rejects.toThrow(/symbolic link/u);
      await NodeFSP.unlink(symlinkAppPath);

      // Mismatched leaf certificate SHA-256 must fail and clean up staging directory.
      const certMismatchRunner = createFakeMacRunner({
        currentAppPath,
        stagedCert: CERT_B,
      });
      await expect(
        stageAndVerifyMacSelfSignedUpdate({
          currentAppPath,
          currentVersion: "0.2.8-nightly.20261216.1",
          currentIdentity,
          downloadedZipPath: zipPath,
          expectedVersion: "0.2.8-nightly.20261216.2",
          runCommand: certMismatchRunner.runCommand,
        }),
      ).rejects.toThrow(/same self-signed certificate/u);
      expect(await NodeFSP.readdir(appsDir)).toEqual(["T3 Code (Nightly).app"]);

      // Non-nightly version inside staged Info.plist must fail.
      const stableStagedRunner = createFakeMacRunner({
        currentAppPath,
        stagedAppInfo: { version: "0.2.8" },
      });
      await expect(
        stageAndVerifyMacSelfSignedUpdate({
          currentAppPath,
          currentVersion: "0.2.8-nightly.20261216.1",
          currentIdentity,
          downloadedZipPath: zipPath,
          runCommand: stableStagedRunner.runCommand,
        }),
      ).rejects.toThrow(/only accept nightly builds/u);

      // Incompatible minimum macOS version must fail.
      const oldMacOsRunner = createFakeMacRunner({
        currentAppPath,
        stagedAppInfo: { minimumSystemVersion: "16.0" },
        systemMacOsVersion: "15.2",
      });
      await expect(
        stageAndVerifyMacSelfSignedUpdate({
          currentAppPath,
          currentVersion: "0.2.8-nightly.20261216.1",
          currentIdentity,
          downloadedZipPath: zipPath,
          runCommand: oldMacOsRunner.runCommand,
        }),
      ).rejects.toThrow(/requires macOS 16\.0/u);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("intercepts download completion, verifies staged nightly update, spawns helper, and quits", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-mac-updater-flow-"));
    try {
      const appsDir = NodePath.join(root, "Applications");
      await NodeFSP.mkdir(appsDir);
      const currentAppPath = NodePath.join(appsDir, "T3 Code (Nightly).app");
      const execPath = await createMockAppBundle(currentAppPath, {
        version: "0.2.8-nightly.20261216.1",
        marker: "old-app",
      });
      const zipPath = NodePath.join(root, "T3-Code-0.2.8-nightly.20261216.2-arm64.zip");
      await NodeFSP.writeFile(zipPath, "zip-bytes");

      const fakeRunner = createFakeMacRunner({
        currentAppPath,
        stagedAppInfo: { version: "0.2.8-nightly.20261216.2", minimumSystemVersion: "14.0" },
        systemMacOsVersion: "15.2",
      });
      const spawned: Array<SpawnReplaceHelperInput> = [];
      const mock = createFakeUpdater();

      await prepareMacDownloadUpdate(mock.updater, {
        execPath,
        runCommand: fakeRunner.runCommand,
      });
      await mock.updater.updateDownloaded(
        {},
        { version: "0.2.8-nightly.20261216.2", downloadedFile: zipPath },
      );

      expect(mock.events).toEqual([
        { version: "0.2.8-nightly.20261216.2", downloadedFile: zipPath },
      ]);
      expect(mock.counts().originalUpdateDownloadedCalls).toBe(0);

      await installMacUpdate(mock.updater, true, true, {
        execPath,
        parentPid: 999_999,
        runCommand: fakeRunner.runCommand,
        spawnHelper: (input) => {
          spawned.push(input);
        },
      });

      expect(mock.counts()).toEqual({
        originalUpdateDownloadedCalls: 0,
        originalQuitAndInstallCalls: 0,
        appQuitCalls: 1,
      });
      expect(spawned).toHaveLength(1);
      expect(spawned[0]?.targetAppPath).toBe(currentAppPath);
      expect(spawned[0]?.relaunch).toBe(true);
      expect(spawned[0]?.expectedCertSha256).toBe(CERT_A_SHA256);
      expect(NodePath.dirname(spawned[0]!.stagingDir)).toBe(appsDir);
      expect(
        fakeRunner.calls.some(
          (call) =>
            call.command === "codesign" &&
            call.args[0] === "--verify" &&
            call.args[1] === "--deep" &&
            call.args[2] === "--strict",
        ),
      ).toBe(true);
      expect(
        fakeRunner.calls.some(
          (call) =>
            call.command === "xattr" &&
            call.args[0] === "-dr" &&
            call.args[1] === "com.apple.quarantine",
        ),
      ).toBe(true);

      // If app.quit() throws synchronously, cancel helper, clean staging, and allow retry.
      const quitFailure = createFakeUpdater({
        app: {
          version: "0.2.8-nightly.20261216.1",
          isPackaged: true,
          quit: () => {
            throw new Error("quit blocked");
          },
        },
        downloadedUpdateHelper: { file: zipPath },
      });
      let cancelled = 0;
      let stagedDirOnFailure = "";
      await expect(
        installMacUpdate(quitFailure.updater, true, true, {
          execPath,
          parentPid: 999_999,
          runCommand: fakeRunner.runCommand,
          spawnHelper: (input) => {
            stagedDirOnFailure = input.stagingDir;
            return () => {
              cancelled += 1;
            };
          },
        }),
      ).rejects.toThrow(/quit blocked/u);
      expect(cancelled).toBe(1);
      await expect(NodeFSP.access(stagedDirOnFailure)).rejects.toThrow();
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
    "rejects a non-writable target .app bundle before staging",
    async () => {
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-mac-updater-ro-"));
      const appsDir = NodePath.join(root, "Applications");
      const currentAppPath = NodePath.join(appsDir, "T3 Code (Nightly).app");
      try {
        const zipPath = NodePath.join(root, "update.zip");
        await NodeFSP.writeFile(zipPath, "zip-bytes");
        await NodeFSP.mkdir(appsDir);
        await createMockAppBundle(currentAppPath, {
          version: "0.2.8-nightly.20261216.1",
          marker: "old-app",
        });
        await NodeFSP.chmod(currentAppPath, 0o555);

        const fakeRunner = createFakeMacRunner({ currentAppPath });
        await expect(
          stageAndVerifyMacSelfSignedUpdate({
            currentAppPath,
            currentVersion: "0.2.8-nightly.20261216.1",
            currentIdentity: {
              kind: "self-signed",
              authority: "T3 Code Fork Nightly",
              authorities: ["T3 Code Fork Nightly"],
              leafCertSha256: CERT_A_SHA256,
            },
            downloadedZipPath: zipPath,
            runCommand: fakeRunner.runCommand,
          }),
        ).rejects.toThrow(/not writable/u);
        expect(fakeRunner.calls).toEqual([]);
        expect(await NodeFSP.readdir(appsDir)).toEqual(["T3 Code (Nightly).app"]);
      } finally {
        await NodeFSP.chmod(currentAppPath, 0o755).catch(() => undefined);
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    },
  );

  describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "MAC_SELF_SIGNED_REPLACE_SCRIPT",
    () => {
      async function writeFakeCodesignStub(
        binDir: string,
        options: { readonly verifyExitCode?: number; readonly certBytes?: Buffer } = {},
      ) {
        const certFile = NodePath.join(binDir, "stub-cert.der");
        await NodeFSP.writeFile(certFile, options.certBytes ?? CERT_A);
        await NodeFSP.writeFile(
          NodePath.join(binDir, "codesign"),
          [
            "#!/bin/sh",
            `if [ "$1" = "--verify" ]; then exit ${options.verifyExitCode ?? 0}; fi`,
            'if [ "$1" = "-d" ]; then',
            '  prefix="${2#--extract-certificates=}"',
            `  cp '${certFile}' "\${prefix}0"`,
            "  exit 0",
            "fi",
            "exit 1",
            "",
          ].join("\n"),
          { mode: 0o755 },
        );
      }

      it("atomically replaces the target .app, re-verifies signature, cleans staging, and relaunches", async () => {
        const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-mac-swap-ok-"));
        try {
          const appsDir = NodePath.join(root, "Applications");
          const binDir = NodePath.join(root, "bin");
          const openLog = NodePath.join(root, "open.log");
          await NodeFSP.mkdir(appsDir);
          await NodeFSP.mkdir(binDir);
          await writeFakeCodesignStub(binDir);
          await NodeFSP.writeFile(
            NodePath.join(binDir, "open"),
            `#!/bin/sh\nprintf '%s\\n' "$*" >> '${openLog}'\n`,
            { mode: 0o755 },
          );

          const targetApp = NodePath.join(appsDir, "T3 Code (Nightly).app");
          await createMockAppBundle(targetApp, { marker: "old-app" });

          const stagingDir = NodePath.join(appsDir, ".t3-update-stage");
          const stagedApp = NodePath.join(stagingDir, "extract", "T3 Code (Nightly).app");
          await createMockAppBundle(stagedApp, {
            version: "0.2.8-nightly.20261216.2",
            marker: "new-app",
          });

          // Spawn a short-lived process whose PID exits immediately so kill -0 returns non-zero.
          const exited = NodeChildProcess.spawnSync("/bin/sh", ["-c", "exit 0"]);
          const result = NodeChildProcess.spawnSync(
            "/bin/sh",
            [
              "-c",
              MAC_SELF_SIGNED_REPLACE_SCRIPT,
              "t3-macos-updater",
              String(exited.pid),
              targetApp,
              stagedApp,
              stagingDir,
              "1",
              CERT_A_SHA256,
            ],
            {
              env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
              encoding: "utf8",
            },
          );

          expect(result.status, result.stdout + result.stderr).toBe(0);
          expect(await NodeFSP.readFile(NodePath.join(targetApp, "marker.txt"), "utf8")).toBe(
            "new-app",
          );
          expect(await NodeFSP.readdir(appsDir)).toEqual(["T3 Code (Nightly).app"]);
          expect((await NodeFSP.readFile(openLog, "utf8")).trim()).toBe(targetApp);
        } finally {
          await NodeFSP.rm(root, { recursive: true, force: true });
        }
      });

      it.skipIf(process.getuid?.() === 0)(
        "still swaps and relaunches when staging cleanup fails on a read-only backup directory",
        async () => {
          const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-mac-swap-ro-"));
          const lockedContentDir = NodePath.join(
            root,
            "Applications",
            "T3 Code (Nightly).app",
            "Contents",
            "Resources",
            "locked",
          );
          const lockedDir = NodePath.join(
            root,
            "Applications",
            ".t3-update-stage",
            "previous.app",
            "Contents",
            "Resources",
            "locked",
          );
          try {
            const appsDir = NodePath.join(root, "Applications");
            const binDir = NodePath.join(root, "bin");
            const openLog = NodePath.join(root, "open.log");
            await NodeFSP.mkdir(appsDir);
            await NodeFSP.mkdir(binDir);
            await writeFakeCodesignStub(binDir);
            await NodeFSP.writeFile(
              NodePath.join(binDir, "open"),
              `#!/bin/sh\nprintf '%s\\n' "$*" >> '${openLog}'\n`,
              { mode: 0o755 },
            );

            const targetApp = NodePath.join(appsDir, "T3 Code (Nightly).app");
            await createMockAppBundle(targetApp, { marker: "old-app" });
            await NodeFSP.mkdir(lockedContentDir, { recursive: true });
            await NodeFSP.writeFile(NodePath.join(lockedContentDir, "note.txt"), "locked");
            await NodeFSP.chmod(lockedContentDir, 0o555);

            const stagingDir = NodePath.join(appsDir, ".t3-update-stage");
            const stagedApp = NodePath.join(stagingDir, "extract", "T3 Code (Nightly).app");
            await createMockAppBundle(stagedApp, {
              version: "0.2.8-nightly.20261216.2",
              marker: "new-app",
            });

            const exited = NodeChildProcess.spawnSync("/bin/sh", ["-c", "exit 0"]);
            const result = NodeChildProcess.spawnSync(
              "/bin/sh",
              [
                "-c",
                MAC_SELF_SIGNED_REPLACE_SCRIPT,
                "t3-macos-updater",
                String(exited.pid),
                targetApp,
                stagedApp,
                stagingDir,
                "1",
                CERT_A_SHA256,
              ],
              {
                env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
                encoding: "utf8",
              },
            );

            expect(result.status, result.stdout + result.stderr).toBe(0);
            expect(await NodeFSP.readFile(NodePath.join(targetApp, "marker.txt"), "utf8")).toBe(
              "new-app",
            );
            expect((await NodeFSP.readFile(openLog, "utf8")).trim()).toBe(targetApp);
            // Cleanup failed as intended, leaving the read-only backup behind.
            expect(await NodeFSP.stat(lockedDir)).toBeDefined();
          } finally {
            await NodeFSP.chmod(lockedContentDir, 0o755).catch(() => undefined);
            await NodeFSP.chmod(lockedDir, 0o755).catch(() => undefined);
            await NodeFSP.rm(root, { recursive: true, force: true });
          }
        },
      );

      it("rejects symlinked or tampered staged bundles before swapping and relaunches the previous app", async () => {
        const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-mac-swap-toctou-"));
        try {
          const appsDir = NodePath.join(root, "Applications");
          const binDir = NodePath.join(root, "bin");
          const openLog = NodePath.join(root, "open.log");
          await NodeFSP.mkdir(appsDir);
          await NodeFSP.mkdir(binDir);
          await writeFakeCodesignStub(binDir, { certBytes: CERT_B });
          await NodeFSP.writeFile(
            NodePath.join(binDir, "open"),
            `#!/bin/sh\nprintf '%s\\n' "$*" >> '${openLog}'\n`,
            { mode: 0o755 },
          );

          const targetApp = NodePath.join(appsDir, "T3 Code (Nightly).app");
          await createMockAppBundle(targetApp, { marker: "old-app" });

          const stagingDir = NodePath.join(appsDir, ".t3-update-stage");
          const stagedApp = NodePath.join(stagingDir, "extract", "T3 Code (Nightly).app");
          await createMockAppBundle(stagedApp, { marker: "tampered-app" });

          const exited = NodeChildProcess.spawnSync("/bin/sh", ["-c", "exit 0"]);
          const mismatch = NodeChildProcess.spawnSync(
            "/bin/sh",
            [
              "-c",
              MAC_SELF_SIGNED_REPLACE_SCRIPT,
              "t3-macos-updater",
              String(exited.pid),
              targetApp,
              stagedApp,
              stagingDir,
              "1",
              CERT_A_SHA256,
            ],
            {
              env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
              encoding: "utf8",
            },
          );

          expect(mismatch.status).not.toBe(0);
          expect(await NodeFSP.readFile(NodePath.join(targetApp, "marker.txt"), "utf8")).toBe(
            "old-app",
          );
          expect(await NodeFSP.readdir(appsDir)).toEqual(["T3 Code (Nightly).app"]);
          expect((await NodeFSP.readFile(openLog, "utf8")).trim()).toBe(targetApp);

          // Also verify symlinked staged_app is refused even if codesign would pass.
          await writeFakeCodesignStub(binDir, { certBytes: CERT_A });
          const realDir = NodePath.join(root, "elsewhere.app");
          await createMockAppBundle(realDir, { marker: "symlinked-app" });
          await NodeFSP.mkdir(NodePath.join(stagingDir, "extract"), { recursive: true });
          await NodeFSP.symlink(realDir, stagedApp);
          const symlinkResult = NodeChildProcess.spawnSync(
            "/bin/sh",
            [
              "-c",
              MAC_SELF_SIGNED_REPLACE_SCRIPT,
              "t3-macos-updater",
              String(exited.pid),
              targetApp,
              stagedApp,
              stagingDir,
              "1",
              CERT_A_SHA256,
            ],
            {
              env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
              encoding: "utf8",
            },
          );
          expect(symlinkResult.status).not.toBe(0);
          expect(await NodeFSP.readFile(NodePath.join(targetApp, "marker.txt"), "utf8")).toBe(
            "old-app",
          );
        } finally {
          await NodeFSP.rm(root, { recursive: true, force: true });
        }
      });

      it("rolls back and relaunches the previous .app when moving the staged bundle fails", async () => {
        const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-mac-swap-rollback-"));
        try {
          const appsDir = NodePath.join(root, "Applications");
          const binDir = NodePath.join(root, "bin");
          const openLog = NodePath.join(root, "open.log");
          await NodeFSP.mkdir(appsDir);
          await NodeFSP.mkdir(binDir);
          await writeFakeCodesignStub(binDir);
          await NodeFSP.writeFile(
            NodePath.join(binDir, "open"),
            `#!/bin/sh\nprintf '%s\\n' "$*" >> '${openLog}'\n`,
            { mode: 0o755 },
          );

          const targetApp = NodePath.join(appsDir, "T3 Code (Nightly).app");
          await createMockAppBundle(targetApp, { marker: "old-app" });

          const stagingDir = NodePath.join(appsDir, ".t3-update-stage");
          const stagedApp = NodePath.join(stagingDir, "extract", "T3 Code (Nightly).app");
          await createMockAppBundle(stagedApp, { marker: "new-app" });

          // Fail only the move of staged_app -> target_app; allow backup and rollback moves.
          await NodeFSP.writeFile(
            NodePath.join(binDir, "mv"),
            [
              "#!/bin/sh",
              `if [ "$1" = '${stagedApp}' ] && [ "$2" = '${targetApp}' ]; then`,
              "  exit 1",
              "fi",
              'exec /bin/mv "$@"',
              "",
            ].join("\n"),
            { mode: 0o755 },
          );

          const exited = NodeChildProcess.spawnSync("/bin/sh", ["-c", "exit 0"]);
          const result = NodeChildProcess.spawnSync(
            "/bin/sh",
            [
              "-c",
              MAC_SELF_SIGNED_REPLACE_SCRIPT,
              "t3-macos-updater",
              String(exited.pid),
              targetApp,
              stagedApp,
              stagingDir,
              "1",
              CERT_A_SHA256,
            ],
            {
              env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
              encoding: "utf8",
            },
          );

          expect(result.status).not.toBe(0);
          expect(await NodeFSP.readFile(NodePath.join(targetApp, "marker.txt"), "utf8")).toBe(
            "old-app",
          );
          expect(await NodeFSP.readdir(appsDir)).toEqual(["T3 Code (Nightly).app"]);
          expect((await NodeFSP.readFile(openLog, "utf8")).trim()).toBe(targetApp);
        } finally {
          await NodeFSP.rm(root, { recursive: true, force: true });
        }
      });
    },
  );
});
