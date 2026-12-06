#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - Streams release archives through node:crypto.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeStreamPromises from "node:stream/promises";

import {
  MAC_UPDATE_PUBLIC_KEY,
  macUpdateArchiveArchitecture,
  macUpdateSignedMessage,
} from "@t3tools/shared/macUpdateSignature";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";

import { parseUpdateManifest, serializeUpdateManifest } from "./lib/update-manifest.ts";

export async function sha512Base64(filePath: string): Promise<string> {
  const hash = NodeCrypto.createHash("sha512");
  await NodeStreamPromises.pipeline(NodeFS.createReadStream(filePath), hash);
  return hash.digest("base64");
}

/** Adds an Ed25519 signature to every ZIP entry of every `*-mac.yml` in `directory`. */
export async function signMacUpdateManifests(
  directory: string,
  privateKeyPem: string,
  publicKey: string = MAC_UPDATE_PUBLIC_KEY,
): Promise<ReadonlyArray<string>> {
  const privateKey = NodeCrypto.createPrivateKey(privateKeyPem);
  const derivedPublicKey = NodeCrypto.createPublicKey(privateKey)
    .export({ type: "spki", format: "der" })
    .toString("base64");
  if (privateKey.asymmetricKeyType !== "ed25519" || derivedPublicKey !== publicKey) {
    throw new Error("T3CODEJP_MAC_UPDATE_SIGNING_KEY does not match the app's public key.");
  }
  const manifests = (await NodeFSP.readdir(directory)).filter((name) => name.endsWith("-mac.yml"));
  for (const name of manifests) {
    const manifestPath = NodePath.join(directory, name);
    const manifest = parseUpdateManifest(
      await NodeFSP.readFile(manifestPath, "utf8"),
      manifestPath,
      "macOS",
    );
    const files = await Promise.all(
      manifest.files.map(async (file) => {
        if (!file.url.endsWith(".zip")) return file;
        const arch = macUpdateArchiveArchitecture(file.url);
        if (arch === undefined) throw new Error(`Cannot tell the CPU of ${file.url}.`);
        const sha512 = await sha512Base64(NodePath.join(directory, file.url));
        if (sha512 !== file.sha512) throw new Error(`${file.url} does not match ${name}.`);
        const message = macUpdateSignedMessage({ version: manifest.version, arch, sha512 });
        const signature = NodeCrypto.sign(null, Buffer.from(message), privateKey);
        return { ...file, signature: signature.toString("base64") };
      }),
    );
    await NodeFSP.writeFile(
      manifestPath,
      serializeUpdateManifest({ ...manifest, files }, { platformLabel: "macOS" }),
    );
  }
  return manifests;
}

if (import.meta.main) {
  const directory = process.argv[2];
  const privateKeyPem = process.env.T3CODEJP_MAC_UPDATE_SIGNING_KEY ?? "";
  if (directory === undefined) throw new Error("Usage: sign-mac-update-manifests.ts <assets-dir>");
  const hasManifests = (await NodeFSP.readdir(directory)).some((name) => name.endsWith("-mac.yml"));
  if (hasManifests && privateKeyPem.trim() === "") {
    throw new Error("T3CODEJP_MAC_UPDATE_SIGNING_KEY is required to publish macOS updates.");
  }
  const signed = hasManifests ? await signMacUpdateManifests(directory, privateKeyPem) : [];
  Effect.runSync(
    Console.log(signed.length > 0 ? `Signed ${signed.join(", ")}.` : "No macOS update manifests."),
  );
}
