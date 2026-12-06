// @effect-diagnostics nodeBuiltinImport:off - Runs the swap script in a real shell.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { DESKTOP_APP_ID } from "@t3tools/shared/productIdentity";
import { macUpdateSignedMessage } from "@t3tools/shared/macUpdateSignature";
import * as NodeCrypto from "node:crypto";

import {
  SWAP_BUNDLE_SCRIPT,
  checkStagedBundle,
  isAdHocOrUnsigned,
  resolveMacUpdateArchitecture,
  verifyUpdateArchive,
} from "./macBundleUpdate.ts";

const directories: Array<string> = [];
afterEach(() => {
  for (const directory of directories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

// Git for Windows supplies a POSIX shell even when sh is absent from PATH.
const shellArgs = ["-c", "alias.run-shell=!sh", "run-shell", "-c"];

function setup(options: { readonly stageNewBundle: boolean; readonly failRelaunch?: boolean }) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-bundle-swap-"));
  directories.push(root);
  const app = NodePath.join(root, "T3CodeJP.app");
  NodeFS.mkdirSync(app);
  NodeFS.writeFileSync(NodePath.join(app, "version"), "old");
  const stage = NodePath.join(root, ".T3CodeJP.app-update-x");
  const staged = NodePath.join(stage, "T3CodeJP.app");
  NodeFS.mkdirSync(stage);
  if (options.stageNewBundle) {
    NodeFS.mkdirSync(staged);
    NodeFS.writeFileSync(NodePath.join(staged, "version"), "new");
  }
  const exited = NodeChildProcess.spawnSync("git", [...shellArgs, "exit 0"]);
  const script = options.failRelaunch
    ? 'open() { version=$(cat "$1/version"); echo "$version"; [ "$version" = old ]; }\n' +
      SWAP_BUNDLE_SCRIPT
    : SWAP_BUNDLE_SCRIPT;
  const result = NodeChildProcess.spawnSync(
    "git",
    [
      ...shellArgs,
      script,
      "t3-update",
      String(exited.pid),
      stage,
      staged,
      app,
      options.failRelaunch ? "1" : "0",
    ],
    { encoding: "utf8" },
  );
  return { app, stage, status: result.status, stdout: result.stdout };
}

describe("SWAP_BUNDLE_SCRIPT", () => {
  it("replaces the bundle and removes the staging directory", () => {
    const { app, stage, status } = setup({ stageNewBundle: true });
    expect(status).toBe(0);
    expect(NodeFS.readFileSync(NodePath.join(app, "version"), "utf8")).toBe("new");
    expect(NodeFS.existsSync(stage)).toBe(false);
  });

  it("restores the installed bundle when the new one cannot move into place", () => {
    const { app, status } = setup({ stageNewBundle: false });
    expect(status).toBe(1);
    expect(NodeFS.readFileSync(NodePath.join(app, "version"), "utf8")).toBe("old");
  });

  it("restores and relaunches the installed bundle if opening the new bundle fails", () => {
    const { app, stage, status, stdout } = setup({ stageNewBundle: true, failRelaunch: true });
    expect(NodeFS.readFileSync(NodePath.join(app, "version"), "utf8")).toBe("old");
    expect(stdout.trim().split(/\r?\n/)).toEqual(["new", "old"]);
    expect(status).toBe(1);
    expect(NodeFS.existsSync(stage)).toBe(false);
  });
});

describe("resolveMacUpdateArchitecture", () => {
  it.each([
    { name: "T3CodeJP-arm64.zip", arch: "arm64", rosetta: false, expected: "arm64" },
    { name: "T3CodeJP-x64.zip", arch: "x64", rosetta: false, expected: "x64" },
    { name: "T3CodeJP-arm64.zip", arch: "x64", rosetta: true, expected: "arm64" },
  ])(
    "verifies the selected ZIP on $arch (Rosetta: $rosetta)",
    ({ name, arch, rosetta, expected }) => {
      expect(resolveMacUpdateArchitecture(name, arch, rosetta)).toBe(expected);
    },
  );

  it.each([
    { name: "T3CodeJP-arm64.zip", arch: "x64" },
    { name: "T3CodeJP-x64.zip", arch: "arm64" },
    { name: "T3CodeJP.zip", arch: "arm64" },
  ])("rejects $name on $arch", ({ name, arch }) => {
    expect(() => resolveMacUpdateArchitecture(name, arch, false)).toThrow();
  });
});

describe("verifyUpdateArchive", () => {
  const keys = NodeCrypto.generateKeyPairSync("ed25519");
  const publicKey = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64");

  function signedArchive() {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-update-archive-"));
    directories.push(root);
    const zipPath = NodePath.join(root, "update.zip");
    NodeFS.writeFileSync(zipPath, "archive");
    const sha512 = NodeCrypto.createHash("sha512").update("archive").digest("base64");
    const message = macUpdateSignedMessage({ version: "1.2.0", arch: "arm64", sha512 });
    const signature = NodeCrypto.sign(null, Buffer.from(message), keys.privateKey);
    return { zipPath, signature: signature.toString("base64") };
  }

  it("accepts the signed archive", async () => {
    const { zipPath, signature } = signedArchive();
    await expect(
      verifyUpdateArchive({ zipPath, version: "1.2.0", arch: "arm64", signature, publicKey }),
    ).resolves.toBeUndefined();
  });

  it.each([
    { case: "another version", version: "1.3.0", arch: "arm64", tamper: false, sign: true },
    { case: "another CPU", version: "1.2.0", arch: "x64", tamper: false, sign: true },
    { case: "altered bytes", version: "1.2.0", arch: "arm64", tamper: true, sign: true },
    { case: "no signature", version: "1.2.0", arch: "arm64", tamper: false, sign: false },
  ])("rejects $case", async ({ version, arch, tamper, sign }) => {
    const { zipPath, signature } = signedArchive();
    if (tamper) NodeFS.appendFileSync(zipPath, "!");
    await expect(
      verifyUpdateArchive({
        zipPath,
        version,
        arch,
        signature: sign ? signature : undefined,
        publicKey,
      }),
    ).rejects.toThrow();
  });
});

describe("checkStagedBundle", () => {
  const expected = { version: "1.2.0", arch: "arm64" };
  const armExecutable = "Mach-O 64-bit executable arm64";
  const intelExecutable = "Mach-O 64-bit executable x86_64";

  it.each([
    armExecutable,
    `Mach-O universal binary with 2 architectures: [x86_64: ${intelExecutable}] [arm64: ${armExecutable}]`,
  ])("accepts this app at the expected version and CPU (%s)", (executableDescription) => {
    expect(() =>
      checkStagedBundle(
        { bundleId: DESKTOP_APP_ID, version: "1.2.0", executableDescription },
        expected,
      ),
    ).not.toThrow();
  });

  it.each([
    { bundleId: "com.example.other", version: "1.2.0", executableDescription: armExecutable },
    { bundleId: DESKTOP_APP_ID, version: "1.1.0", executableDescription: armExecutable },
    { bundleId: DESKTOP_APP_ID, version: "1.2.0", executableDescription: intelExecutable },
    {
      bundleId: DESKTOP_APP_ID,
      version: "1.2.0",
      executableDescription: "Mach-O 64-bit object arm64",
    },
  ])("rejects %o", (staged) => {
    expect(() => checkStagedBundle(staged, expected)).toThrow();
  });
});

describe("isAdHocOrUnsigned", () => {
  it.each([
    { stderr: "Executable=/A.app/Contents/MacOS/A\nSignature=adhoc\n", status: 0, expected: true },
    { stderr: "/A.app: code object is not signed at all\n", status: 1, expected: true },
    {
      stderr: "Authority=Developer ID Application: Example (TEAM123)\nTeamIdentifier=TEAM123\n",
      status: 0,
      expected: false,
    },
    { stderr: "Signature size=4202\n", status: 0, expected: false },
  ])("reads codesign output %#", ({ stderr, status, expected }) => {
    expect(isAdHocOrUnsigned({ status, stderr })).toBe(expected);
  });

  it.each([
    { status: null, stderr: "" },
    { status: 1, stderr: "/A.app: bundle format unrecognized, invalid, or unsuitable\n" },
    { status: 1, stderr: "Signature=adhoc\n" },
    { status: 0, stderr: "Executable=/A.app/Contents/MacOS/A\n" },
  ])("rejects an indeterminate signature %#", (codesign) => {
    expect(() => isAdHocOrUnsigned(codesign)).toThrow(
      "Could not determine the macOS code signature",
    );
  });
});
