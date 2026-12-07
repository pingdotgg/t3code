// @effect-diagnostics nodeBuiltinImport:off - Writes release fixtures and checks real signatures.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { macUpdateSignedMessage } from "@t3tools/shared/macUpdateSignature";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { parseUpdateManifest } from "./lib/update-manifest.ts";
import { signMacUpdateManifests } from "./sign-mac-update-manifests.ts";

const directories: Array<string> = [];
afterEach(() => {
  for (const directory of directories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

const keys = NodeCrypto.generateKeyPairSync("ed25519");
const privateKeyPem = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const publicKey = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const sha512 = (contents: string) =>
  NodeCrypto.createHash("sha512").update(contents).digest("base64");

function releaseAssets(options: { readonly zipSha512?: string }) {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sign-mac-"));
  directories.push(directory);
  NodeFS.writeFileSync(NodePath.join(directory, "T3CodeJP-1.2.0-arm64.zip"), "zip");
  NodeFS.writeFileSync(
    NodePath.join(directory, "nightly-mac.yml"),
    `version: 1.2.0
files:
  - url: T3CodeJP-1.2.0-arm64.zip
    sha512: ${options.zipSha512 ?? sha512("zip")}
    size: 3
  - url: T3CodeJP-1.2.0-arm64.dmg
    sha512: dmg
    size: 3
path: T3CodeJP-1.2.0-arm64.zip
releaseDate: '2026-12-06T00:00:00.000Z'
`,
  );
  return directory;
}

describe("signMacUpdateManifests", () => {
  it("rejects a private key that does not match the app's public key", async () => {
    const directory = releaseAssets({});
    await expect(signMacUpdateManifests(directory, privateKeyPem)).rejects.toThrow(
      "does not match the app's public key",
    );
  });

  it("signs each ZIP so the app's public key verifies it", async () => {
    const directory = releaseAssets({});
    expect(await signMacUpdateManifests(directory, privateKeyPem, publicKey)).toEqual([
      "nightly-mac.yml",
    ]);

    const manifestPath = NodePath.join(directory, "nightly-mac.yml");
    const manifest = parseUpdateManifest(
      NodeFS.readFileSync(manifestPath, "utf8"),
      manifestPath,
      "macOS",
    );
    const [zip, dmg] = manifest.files;
    expect(dmg?.signature).toBeUndefined();
    const message = macUpdateSignedMessage({
      version: "1.2.0",
      arch: "arm64",
      sha512: sha512("zip"),
    });
    expect(
      NodeCrypto.verify(
        null,
        Buffer.from(message),
        keys.publicKey,
        Buffer.from(zip?.signature ?? "", "base64"),
      ),
    ).toBe(true);
  });

  it("refuses a ZIP that does not match its manifest", async () => {
    const directory = releaseAssets({ zipSha512: sha512("other") });
    await expect(signMacUpdateManifests(directory, privateKeyPem, publicKey)).rejects.toThrow(
      "does not match",
    );
  });
});
