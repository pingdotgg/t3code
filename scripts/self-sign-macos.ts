// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - electron-builder calls this hook as a plain async function, outside any Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { sign as signApplication } from "@electron/osx-sign";

const security = (...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("security", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

/**
 * The stable fork certificate lets Squirrel.Mac verify that the update
 * satisfies the installed app's designated requirement.
 */
export default async function selfSignMacApp({
  app: appPath,
}: {
  readonly app: string;
}): Promise<void> {
  const p12 = process.env.T3CODE_DESKTOP_MAC_SELF_SIGN_P12?.trim();
  if (!p12) throw new Error("T3CODE_DESKTOP_MAC_SELF_SIGN_P12 is required for fork signing.");

  const workDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-self-sign-"));
  const keychain = NodePath.join(workDir, "signing.keychain-db");
  const keychainPassword = NodeCrypto.randomBytes(16).toString("hex");
  const certPath = NodePath.join(workDir, "signing.p12");
  let keychainCreated = false;
  let previousSearchList: ReadonlyArray<string> | undefined;

  try {
    NodeFS.writeFileSync(certPath, Buffer.from(p12, "base64"), { mode: 0o600 });
    security("create-keychain", "-p", keychainPassword, keychain);
    keychainCreated = true;
    security("set-keychain-settings", "-lut", "21600", keychain);
    security("unlock-keychain", "-p", keychainPassword, keychain);
    security(
      "import",
      certPath,
      "-k",
      keychain,
      "-P",
      process.env.T3CODE_DESKTOP_MAC_SELF_SIGN_PASSWORD ?? "",
      "-T",
      "/usr/bin/codesign",
    );
    security(
      "set-key-partition-list",
      "-S",
      "apple-tool:,apple:",
      "-s",
      "-k",
      keychainPassword,
      keychain,
    );

    // codesign only resolves an identity from keychains on the user search
    // list, even when one is named with --keychain.
    previousSearchList = [...security("list-keychains", "-d", "user").matchAll(/"([^"]+)"/g)].map(
      (match) => match[1]!,
    );
    security("list-keychains", "-d", "user", "-s", keychain, ...previousSearchList);

    // A self-signed certificate is untrusted, so it is absent from the "valid"
    // list and has to be addressed by hash with identity validation off.
    const identity = /\b([0-9A-F]{40})\b/.exec(
      security("find-identity", "-p", "codesigning", keychain),
    )?.[1];
    if (!identity) {
      throw new Error("T3CODE_DESKTOP_MAC_SELF_SIGN_P12 holds no code signing identity.");
    }

    await signApplication({
      app: appPath,
      identity,
      keychain,
      identityValidation: false,
      preAutoEntitlements: false,
      batchCodesignCalls: true,
      optionsForFile: () => ({ hardenedRuntime: false, timestamp: "none" }),
    });
    NodeChildProcess.execFileSync("codesign", ["--verify", "--deep", "--strict", appPath], {
      stdio: "inherit",
    });
    console.log(`[self-sign-macos] Signed ${appPath} with self-signed identity ${identity}.`);
  } finally {
    if (previousSearchList) {
      security("list-keychains", "-d", "user", "-s", ...previousSearchList);
    }
    if (keychainCreated) {
      try {
        security("delete-keychain", keychain);
      } catch {
        // The temp directory removal below takes the keychain file with it.
      }
    }
    NodeFS.rmSync(workDir, { recursive: true, force: true });
  }
}
