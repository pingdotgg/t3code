#!/usr/bin/env node
/** Pre-publish signature gate for production release assets (runs on Linux). */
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
const PKCS7_SIGNED_DATA_OID = new Uint8Array([
  0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x02,
]);

const WIN_CERT_TYPE_PKCS_SIGNED_DATA = 0x0002;
const MH_MAGIC_64 = 0xfeedfacf;
const MH_CIGAM_64 = 0xcffaedfe;
const FAT_MAGIC = 0xcafebabe;
const FAT_MAGIC_64 = 0xcafebabf;
const LC_CODE_SIGNATURE = 0x1d;
const CSMAGIC_EMBEDDED_SIGNATURE = 0xfade0cc0;
const CSMAGIC_CODEDIRECTORY = 0xfade0c02;
const CSMAGIC_BLOBWRAPPER = 0xfade0b01;
const CSSLOT_CODEDIRECTORY = 0x00000000;
const CSSLOT_SIGNATURES = 0x00010000;
const CS_ADHOC = 0x00000002;
const CS_RUNTIME = 0x00010000;

export class ReleaseSignatureVerificationError extends Schema.TaggedError<ReleaseSignatureVerificationError>()(
  "ReleaseSignatureVerificationError",
  {
    asset: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `Signature verification failed for ${this.asset}: ${this.reason}`;
  }
}

function hasPkcs7SignedData(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 32 || bytes[0] !== 0x30) return false;
  const searchEnd = Math.min(bytes.byteLength, 32) - PKCS7_SIGNED_DATA_OID.byteLength;
  for (let i = 2; i <= searchEnd; i++) {
    let matched = true;
    for (let j = 0; j < PKCS7_SIGNED_DATA_OID.byteLength; j++) {
      if (bytes[i + j] !== PKCS7_SIGNED_DATA_OID[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

export function verifyPeAuthenticodeSignature(
  bytes: Uint8Array,
  asset: string,
): Effect.Effect<void, ReleaseSignatureVerificationError> {
  return Effect.suspend(() => {
    const fail = (reason: string) =>
      Effect.fail(new ReleaseSignatureVerificationError({ asset, reason }));
    if (bytes.byteLength < 0x40) {
      return fail("file is too small to be a PE executable.");
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint16(0, true) !== 0x5a4d) {
      return fail("missing MZ DOS header.");
    }
    const peOffset = view.getUint32(0x3c, true);
    if (peOffset + 24 > bytes.byteLength || view.getUint32(peOffset, true) !== 0x00004550) {
      return fail("missing PE signature header.");
    }
    const optionalHeader = peOffset + 24;
    if (optionalHeader + 2 > bytes.byteLength) {
      return fail("truncated PE optional header.");
    }
    const magic = view.getUint16(optionalHeader, true);
    if (magic !== 0x10b && magic !== 0x20b) {
      return fail(`unsupported PE optional header magic 0x${magic.toString(16)}.`);
    }
    const dataDirOffset = optionalHeader + (magic === 0x20b ? 112 : 96);
    if (dataDirOffset + 5 * 8 > bytes.byteLength) {
      return fail("truncated PE data directories.");
    }
    const numberOfRvaAndSizes = view.getUint32(dataDirOffset - 4, true);
    if (numberOfRvaAndSizes <= 4) {
      return fail("PE header has no certificate table directory entry.");
    }
    const securityEntry = dataDirOffset + 4 * 8;
    const certOffset = view.getUint32(securityEntry, true);
    const certSize = view.getUint32(securityEntry + 4, true);
    if (certOffset === 0 || certSize < 8) {
      return fail("no Authenticode signature present.");
    }
    if (certOffset + certSize !== bytes.byteLength) {
      return fail(
        `Authenticode certificate table (offset ${String(certOffset)}, size ${String(certSize)}) does not end at EOF (${String(bytes.byteLength)}).`,
      );
    }
    const dwLength = view.getUint32(certOffset, true);
    const wCertificateType = view.getUint16(certOffset + 6, true);
    if (dwLength < 8 || dwLength > certSize) {
      return fail(`invalid WIN_CERTIFICATE length ${String(dwLength)}.`);
    }
    if (wCertificateType !== WIN_CERT_TYPE_PKCS_SIGNED_DATA) {
      return fail(
        `expected WIN_CERT_TYPE_PKCS_SIGNED_DATA (0x2), found 0x${wCertificateType.toString(16)}.`,
      );
    }
    const pkcs7 = bytes.subarray(certOffset + 8, certOffset + dwLength);
    if (!hasPkcs7SignedData(pkcs7)) {
      return fail("Authenticode certificate table does not contain PKCS#7 SignedData.");
    }
    return Effect.void;
  });
}

function verifyThinMachoSlice(
  bytes: Uint8Array,
  asset: string,
): Effect.Effect<void, ReleaseSignatureVerificationError> {
  return Effect.suspend(() => {
    const fail = (reason: string) =>
      Effect.fail(new ReleaseSignatureVerificationError({ asset, reason }));
    if (bytes.byteLength < 32) {
      return fail("slice is too small to be a 64-bit Mach-O binary.");
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const magicBe = view.getUint32(0, false);
    let littleEndian: boolean;
    if (magicBe === MH_CIGAM_64) {
      littleEndian = true;
    } else if (magicBe === MH_MAGIC_64) {
      littleEndian = false;
    } else {
      return fail(`expected 64-bit Mach-O magic, found 0x${magicBe.toString(16)}.`);
    }
    const ncmds = view.getUint32(16, littleEndian);
    let cursor = 32;
    let sigOffset: number | undefined;
    let sigSize: number | undefined;

    for (let i = 0; i < ncmds; i++) {
      if (cursor + 8 > bytes.byteLength) {
        return fail("truncated Mach-O load commands.");
      }
      const cmd = view.getUint32(cursor, littleEndian);
      const cmdsize = view.getUint32(cursor + 4, littleEndian);
      if (cmdsize < 8 || cursor + cmdsize > bytes.byteLength) {
        return fail("invalid Mach-O load command size.");
      }
      if (cmd === LC_CODE_SIGNATURE) {
        if (cmdsize < 16) {
          return fail("truncated LC_CODE_SIGNATURE command.");
        }
        sigOffset = view.getUint32(cursor + 8, littleEndian);
        sigSize = view.getUint32(cursor + 12, littleEndian);
        break;
      }
      cursor += cmdsize;
    }

    if (sigOffset === undefined || sigSize === undefined || sigSize < 12) {
      return fail("missing LC_CODE_SIGNATURE load command.");
    }
    if (sigOffset + sigSize > bytes.byteLength) {
      return fail("LC_CODE_SIGNATURE extends past end of binary.");
    }

    // CodeSignature SuperBlob structures are always big-endian.
    const superBlob = bytes.subarray(sigOffset, sigOffset + sigSize);
    const superView = new DataView(superBlob.buffer, superBlob.byteOffset, superBlob.byteLength);
    if (superView.getUint32(0, false) !== CSMAGIC_EMBEDDED_SIGNATURE) {
      return fail("code signature does not start with CSMAGIC_EMBEDDED_SIGNATURE.");
    }
    const superLength = superView.getUint32(4, false);
    const count = superView.getUint32(8, false);
    if (superLength > sigSize || 12 + count * 8 > superLength) {
      return fail("truncated code signature SuperBlob.");
    }

    let foundCodeDirectory = false;
    let foundCmsSignature = false;

    for (let i = 0; i < count; i++) {
      const slotType = superView.getUint32(12 + i * 8, false);
      const slotOffset = superView.getUint32(12 + i * 8 + 4, false);
      if (slotOffset + 8 > superLength) {
        return fail("code signature blob offset out of bounds.");
      }
      const blobMagic = superView.getUint32(slotOffset, false);
      const blobLength = superView.getUint32(slotOffset + 4, false);
      if (blobLength < 8 || slotOffset + blobLength > superLength) {
        return fail("code signature blob length out of bounds.");
      }

      if (slotType === CSSLOT_CODEDIRECTORY) {
        if (blobMagic !== CSMAGIC_CODEDIRECTORY || blobLength < 16) {
          return fail("invalid CodeDirectory blob.");
        }
        const flags = superView.getUint32(slotOffset + 12, false);
        if ((flags & CS_ADHOC) !== 0) {
          return fail("binary is ad-hoc signed, not Developer ID signed.");
        }
        if ((flags & CS_RUNTIME) === 0) {
          return fail("binary is missing hardened runtime flag (CS_RUNTIME).");
        }
        foundCodeDirectory = true;
      } else if (slotType === CSSLOT_SIGNATURES) {
        if (blobMagic !== CSMAGIC_BLOBWRAPPER) {
          return fail("unexpected CMS signature blob magic.");
        }
        const cmsBytes = superBlob.subarray(slotOffset + 8, slotOffset + blobLength);
        if (!hasPkcs7SignedData(cmsBytes)) {
          return fail("CMS signature slot is empty or does not contain PKCS#7 SignedData.");
        }
        foundCmsSignature = true;
      }
    }

    if (!foundCodeDirectory) {
      return fail("missing CodeDirectory in code signature.");
    }
    if (!foundCmsSignature) {
      return fail("missing CMS signature blob in code signature.");
    }
    return Effect.void;
  });
}

export const verifyMachoDeveloperIdSignature = Effect.fn(
  "verifyReleaseSignatures.verifyMachoDeveloperIdSignature",
)(function* (bytes: Uint8Array, asset: string) {
  if (bytes.byteLength < 8) {
    return yield* new ReleaseSignatureVerificationError({
      asset,
      reason: "file is too small to be a Mach-O binary.",
    });
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magicBe = view.getUint32(0, false);

  if (magicBe === FAT_MAGIC || magicBe === FAT_MAGIC_64) {
    const nfatArch = view.getUint32(4, false);
    if (nfatArch === 0) {
      return yield* new ReleaseSignatureVerificationError({
        asset,
        reason: "universal Mach-O binary contains no architecture slices.",
      });
    }
    const entrySize = magicBe === FAT_MAGIC ? 20 : 32;
    if (8 + nfatArch * entrySize > bytes.byteLength) {
      return yield* new ReleaseSignatureVerificationError({
        asset,
        reason: "truncated universal Mach-O header.",
      });
    }
    for (let i = 0; i < nfatArch; i++) {
      const entryOffset = 8 + i * entrySize;
      const sliceOffset =
        magicBe === FAT_MAGIC
          ? view.getUint32(entryOffset + 8, false)
          : Number(view.getBigUint64(entryOffset + 8, false));
      const sliceSize =
        magicBe === FAT_MAGIC
          ? view.getUint32(entryOffset + 12, false)
          : Number(view.getBigUint64(entryOffset + 16, false));
      if (sliceOffset + sliceSize > bytes.byteLength) {
        return yield* new ReleaseSignatureVerificationError({
          asset,
          reason: `universal Mach-O slice ${String(i)} out of bounds.`,
        });
      }
      yield* verifyThinMachoSlice(
        bytes.subarray(sliceOffset, sliceOffset + sliceSize),
        `${asset}[slice ${String(i)}]`,
      );
    }
    return;
  }

  yield* verifyThinMachoSlice(bytes, asset);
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
    return yield* new ReleaseSignatureVerificationError({
      asset,
      reason: `${command} ${args.join(" ")} failed (exit ${String(exitCode)}): ${stderr.trim()}`,
    });
  }
  const chunkList = Array.from(chunks);
  const totalLength = chunkList.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const combined = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunkList) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}, Effect.scoped);

const spawnLines = Effect.fn("verifyReleaseSignatures.spawnLines")(function* (
  command: string,
  args: ReadonlyArray<string>,
  asset: string,
) {
  const bytes = yield* spawnBytes(command, args, asset);
  return new TextDecoder()
    .decode(bytes)
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
});

const verifyWindowsCliZip = Effect.fn("verifyReleaseSignatures.verifyWindowsCliZip")(function* (
  zipPath: string,
  fileName: string,
) {
  const entries = yield* spawnLines("unzip", ["-Z1", zipPath], fileName);
  const exeEntry = entries.find((entry) => /^[^/]+\/t3\.exe$/u.test(entry));
  if (exeEntry === undefined) {
    return yield* new ReleaseSignatureVerificationError({
      asset: fileName,
      reason: "Windows CLI archive does not contain <stem>/t3.exe.",
    });
  }
  const exeBytes = yield* spawnBytes("unzip", ["-p", zipPath, exeEntry], fileName);
  yield* verifyPeAuthenticodeSignature(exeBytes, `${fileName}:${exeEntry}`);
});

const verifyMacCliTarball = Effect.fn("verifyReleaseSignatures.verifyMacCliTarball")(function* (
  tarPath: string,
  fileName: string,
) {
  const entries = yield* spawnLines("tar", ["-tzf", tarPath], fileName);
  const binEntry = entries.find((entry) => /^[^/]+\/t3$/u.test(entry));
  if (binEntry === undefined) {
    return yield* new ReleaseSignatureVerificationError({
      asset: fileName,
      reason: "macOS CLI archive does not contain <stem>/t3.",
    });
  }
  const binBytes = yield* spawnBytes("tar", ["-xzOf", tarPath, binEntry], fileName);
  yield* verifyMachoDeveloperIdSignature(binBytes, `${fileName}:${binEntry}`);
});

const verifyMacDesktopZip = Effect.fn("verifyReleaseSignatures.verifyMacDesktopZip")(function* (
  zipPath: string,
  fileName: string,
) {
  const entries = yield* spawnLines("unzip", ["-Z1", zipPath], fileName);
  const codeResources = entries.find((entry) =>
    /^[^/]+\.app\/Contents\/_CodeSignature\/CodeResources$/u.test(entry),
  );
  if (codeResources === undefined) {
    return yield* new ReleaseSignatureVerificationError({
      asset: fileName,
      reason: "macOS desktop archive is missing Contents/_CodeSignature/CodeResources.",
    });
  }
  const appPrefix = codeResources.slice(0, codeResources.indexOf("/Contents/"));
  const infoPlistEntry = `${appPrefix}/Contents/Info.plist`;
  if (!entries.includes(infoPlistEntry)) {
    return yield* new ReleaseSignatureVerificationError({
      asset: fileName,
      reason: `macOS desktop archive is missing ${infoPlistEntry}.`,
    });
  }
  const infoPlistBytes = yield* spawnBytes("unzip", ["-p", zipPath, infoPlistEntry], fileName);
  const infoPlistText = new TextDecoder().decode(infoPlistBytes);
  const execMatch = /<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/u.exec(
    infoPlistText,
  );
  const executableName = execMatch?.[1]?.trim();
  if (!executableName) {
    return yield* new ReleaseSignatureVerificationError({
      asset: fileName,
      reason: `could not determine CFBundleExecutable from ${infoPlistEntry}.`,
    });
  }
  const executableEntry = `${appPrefix}/Contents/MacOS/${executableName}`;
  if (!entries.includes(executableEntry)) {
    return yield* new ReleaseSignatureVerificationError({
      asset: fileName,
      reason: `macOS desktop archive is missing executable ${executableEntry}.`,
    });
  }
  const execBytes = yield* spawnBytes("unzip", ["-p", zipPath, executableEntry], fileName);
  yield* verifyMachoDeveloperIdSignature(execBytes, `${fileName}:${executableEntry}`);
});

export const verifyReleaseSignatures = Effect.fn("verifyReleaseSignatures")(function* (
  releaseAssetsDirArg: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const releaseAssetsDir = path.resolve(releaseAssetsDirArg);
  const entries = (yield* fs.readDirectory(releaseAssetsDir)).toSorted();

  const windowsInstallers = entries.filter((name) => name.endsWith(".exe"));
  const windowsCliZips = entries.filter((name) => /^t3-.*-win32-.*\.zip$/u.test(name));
  const macCliTarballs = entries.filter((name) => /^t3-.*-darwin-.*\.tar\.gz$/u.test(name));
  const macDesktopZips = entries.filter((name) => /^T3-Code-.*\.zip$/u.test(name));

  if (windowsInstallers.length === 0) {
    return yield* new ReleaseSignatureVerificationError({
      asset: releaseAssetsDirArg,
      reason: "no Windows desktop .exe installers found to verify.",
    });
  }
  if (windowsCliZips.length === 0) {
    return yield* new ReleaseSignatureVerificationError({
      asset: releaseAssetsDirArg,
      reason: "no Windows CLI .zip archives found to verify.",
    });
  }
  if (macDesktopZips.length === 0) {
    return yield* new ReleaseSignatureVerificationError({
      asset: releaseAssetsDirArg,
      reason: "no macOS desktop .zip archives found to verify.",
    });
  }
  if (macCliTarballs.length === 0) {
    return yield* new ReleaseSignatureVerificationError({
      asset: releaseAssetsDirArg,
      reason: "no macOS CLI .tar.gz archives found to verify.",
    });
  }

  for (const fileName of windowsInstallers) {
    const bytes = yield* fs.readFile(path.join(releaseAssetsDir, fileName));
    yield* verifyPeAuthenticodeSignature(bytes, fileName);
    yield* Effect.log(`[verify-release-signatures] Verified Authenticode signature on ${fileName}`);
  }

  for (const fileName of windowsCliZips) {
    yield* verifyWindowsCliZip(path.join(releaseAssetsDir, fileName), fileName);
    yield* Effect.log(`[verify-release-signatures] Verified Authenticode signature in ${fileName}`);
  }

  for (const fileName of macDesktopZips) {
    yield* verifyMacDesktopZip(path.join(releaseAssetsDir, fileName), fileName);
    yield* Effect.log(`[verify-release-signatures] Verified Developer ID signature in ${fileName}`);
  }

  for (const fileName of macCliTarballs) {
    yield* verifyMacCliTarball(path.join(releaseAssetsDir, fileName), fileName);
    yield* Effect.log(`[verify-release-signatures] Verified Developer ID signature in ${fileName}`);
  }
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
    "Verify that all macOS and Windows production release assets carry valid code signatures.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer)),
    NodeRuntime.runMain,
  );
}
