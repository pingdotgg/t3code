#!/usr/bin/env node
// Pre-publish gate for Windows installers and CLI. Windows packages on Linux, which has
// no Authenticode verifier, so this proves a signature is present, not that it is trusted.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Argument, Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

// DER-encoded OID 1.2.840.113549.1.7.2 (PKCS#7 / CMS id-signedData).
const PKCS7_SIGNED_DATA_OID = [0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x02];
const WIN_CERT_TYPE_PKCS_SIGNED_DATA = 0x0002;

export class MissingAuthenticodeSignatureError extends Schema.TaggedError<MissingAuthenticodeSignatureError>()(
  "MissingAuthenticodeSignatureError",
  { asset: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return `${this.asset} has no Authenticode signature: ${this.reason}`;
  }
}

function startsWithPkcs7SignedData(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 32 || bytes[0] !== 0x30) return false;
  const searchEnd = 32 - PKCS7_SIGNED_DATA_OID.length;
  for (let i = 2; i <= searchEnd; i++) {
    if (PKCS7_SIGNED_DATA_OID.every((byte, j) => bytes[i + j] === byte)) return true;
  }
  return false;
}

/** Checks the PE certificate table holds PKCS#7 SignedData and ends the file. */
export const assertPeHasAuthenticodeSignature = (bytes: Uint8Array, asset: string) =>
  Effect.suspend(() => {
    const fail = (reason: string) =>
      Effect.fail(new MissingAuthenticodeSignatureError({ asset, reason }));
    if (bytes.byteLength < 0x40) return fail("file is too small to be a PE executable.");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint16(0, true) !== 0x5a4d) return fail("missing MZ DOS header.");
    const peOffset = view.getUint32(0x3c, true);
    if (peOffset + 26 > bytes.byteLength || view.getUint32(peOffset, true) !== 0x00004550) {
      return fail("missing PE signature header.");
    }
    const optionalHeader = peOffset + 24;
    const magic = view.getUint16(optionalHeader, true);
    if (magic !== 0x10b && magic !== 0x20b) {
      return fail(`unsupported PE optional header magic 0x${magic.toString(16)}.`);
    }
    const dataDirOffset = optionalHeader + (magic === 0x20b ? 112 : 96);
    if (dataDirOffset + 5 * 8 > bytes.byteLength) return fail("truncated PE data directories.");
    if (view.getUint32(dataDirOffset - 4, true) <= 4) {
      return fail("PE header has no certificate table entry.");
    }
    const certOffset = view.getUint32(dataDirOffset + 4 * 8, true);
    const certSize = view.getUint32(dataDirOffset + 4 * 8 + 4, true);
    if (certOffset === 0 || certSize < 8) return fail("the certificate table is empty.");
    // Signing tools append the table last; bytes after it were added after signing.
    if (certOffset + certSize !== bytes.byteLength) {
      return fail("the certificate table does not end at the end of the file.");
    }
    const length = view.getUint32(certOffset, true);
    if (length < 8 || length > certSize) return fail(`invalid WIN_CERTIFICATE length ${length}.`);
    if (view.getUint16(certOffset + 6, true) !== WIN_CERT_TYPE_PKCS_SIGNED_DATA) {
      return fail("the certificate is not WIN_CERT_TYPE_PKCS_SIGNED_DATA.");
    }
    if (!startsWithPkcs7SignedData(bytes.subarray(certOffset + 8, certOffset + length))) {
      return fail("the certificate table does not hold PKCS#7 SignedData.");
    }
    return Effect.void;
  });

const spawnBytes = Effect.fn("verifyReleaseSignatures.spawnBytes")(function* (
  command: string,
  args: ReadonlyArray<string>,
  asset: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(command, args, { stdout: "pipe", stderr: "pipe" }),
  );
  const [chunks, stderr, exitCode] = yield* Effect.all(
    [
      Stream.runCollect(child.stdout),
      Stream.mkString(Stream.decodeText(child.stderr)),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  );
  if (exitCode !== 0) {
    return yield* new MissingAuthenticodeSignatureError({
      asset,
      reason: `${command} ${args.join(" ")} failed (exit ${exitCode}): ${stderr.trim()}`,
    });
  }
  return Buffer.concat(Array.from(chunks));
}, Effect.scoped);

const assertCliZipIsSigned = Effect.fn("verifyReleaseSignatures.assertCliZipIsSigned")(function* (
  zipPath: string,
  fileName: string,
) {
  const listing = (yield* spawnBytes("unzip", ["-Z1", zipPath], fileName)).toString("utf8");
  const exeEntry = listing.split(/\r?\n/u).find((entry) => /^[^/]+\/t3\.exe$/u.test(entry));
  if (exeEntry === undefined) {
    return yield* new MissingAuthenticodeSignatureError({
      asset: fileName,
      reason: "the archive does not contain <stem>/t3.exe.",
    });
  }
  const exeBytes = yield* spawnBytes("unzip", ["-p", zipPath, exeEntry], fileName);
  yield* assertPeHasAuthenticodeSignature(exeBytes, `${fileName}:${exeEntry}`);
});

export const verifyReleaseSignatures = Effect.fn("verifyReleaseSignatures")(function* (
  releaseAssetsDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = (yield* fs.readDirectory(releaseAssetsDir)).toSorted();
  const installers = entries.filter((name) => name.endsWith(".exe"));
  const cliZips = entries.filter((name) => /^t3-.*-win32-.*\.zip$/u.test(name));
  if (installers.length === 0 || cliZips.length === 0) {
    return yield* new MissingAuthenticodeSignatureError({
      asset: releaseAssetsDir,
      reason: "expected Windows installers and Windows CLI archives to check.",
    });
  }
  for (const fileName of installers) {
    const bytes = yield* fs.readFile(path.join(releaseAssetsDir, fileName));
    yield* assertPeHasAuthenticodeSignature(bytes, fileName);
  }
  for (const fileName of cliZips) {
    yield* assertCliZipIsSigned(path.join(releaseAssetsDir, fileName), fileName);
  }
  yield* Effect.log(
    `[verify-release-signatures] Authenticode signature present on ${[...installers, ...cliZips].join(", ")}`,
  );
});

const command = Command.make(
  "verify-release-signatures",
  {
    releaseAssetsDir: Argument.String("release-assets-dir").pipe(
      Argument.withDescription("Directory containing downloaded release assets."),
    ),
  },
  ({ releaseAssetsDir }) => verifyReleaseSignatures(releaseAssetsDir),
).pipe(
  Command.withDescription(
    "Fail unless every Windows installer and Windows CLI t3.exe carries an Authenticode signature.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer)),
    NodeRuntime.runMain,
  );
}
