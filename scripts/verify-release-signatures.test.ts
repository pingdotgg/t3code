import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  verifyMachoDeveloperIdSignature,
  verifyPeAuthenticodeSignature,
  verifyReleaseSignatures,
} from "./verify-release-signatures.ts";

// Minimal DER SEQUENCE wrapping OID 1.2.840.113549.1.7.2 (PKCS#7 SignedData).
function makeFakePkcs7SignedData(): Uint8Array {
  const bytes = new Uint8Array(48);
  bytes[0] = 0x30;
  bytes[1] = 0x2e;
  bytes.set([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x02], 2);
  return bytes;
}

function makePeExecutable(options: {
  readonly pe64?: boolean;
  readonly signed?: boolean;
  readonly certType?: number;
  readonly staleCertOffset?: boolean;
  readonly trailingBytes?: number;
  readonly invalidPkcs7?: boolean;
}): Uint8Array {
  const pe64 = options.pe64 ?? true;
  const peOffset = 0x80;
  const optionalHeader = peOffset + 24;
  const dataDirOffset = optionalHeader + (pe64 ? 112 : 96);
  const certOffset = 0x200;
  const pkcs7 = options.invalidPkcs7 ? new Uint8Array(48) : makeFakePkcs7SignedData();
  const certSize = options.signed ? 8 + pkcs7.byteLength : 0;
  const totalSize = options.signed ? certOffset + certSize + (options.trailingBytes ?? 0) : 0x200;
  const bytes = new Uint8Array(totalSize);
  const view = new DataView(bytes.buffer);

  view.setUint16(0, 0x5a4d, true); // MZ
  view.setUint32(0x3c, peOffset, true);
  view.setUint32(peOffset, 0x00004550, true); // PE\0\0
  view.setUint16(optionalHeader, pe64 ? 0x20b : 0x10b, true);
  view.setUint32(dataDirOffset - 4, 16, true); // NumberOfRvaAndSizes

  if (options.signed) {
    const securityEntry = dataDirOffset + 4 * 8;
    view.setUint32(securityEntry, options.staleCertOffset ? totalSize + 64 : certOffset, true);
    view.setUint32(securityEntry + 4, certSize, true);
    view.setUint32(certOffset, certSize, true); // dwLength
    view.setUint16(certOffset + 4, 0x0200, true); // wRevision
    view.setUint16(certOffset + 6, options.certType ?? 0x0002, true); // wCertificateType
    bytes.set(pkcs7, certOffset + 8);
  }

  return bytes;
}

function makeMacho64(options: {
  readonly signed?: boolean;
  readonly adHoc?: boolean;
  readonly hardenedRuntime?: boolean;
  readonly includeCms?: boolean;
}): Uint8Array {
  const signed = options.signed ?? true;
  const includeCms = options.includeCms ?? !options.adHoc;
  const cmsPayload = includeCms ? makeFakePkcs7SignedData() : new Uint8Array(0);
  const cdBlobSize = 32;
  const cmsBlobSize = 8 + cmsPayload.byteLength;
  const slotCount = includeCms ? 2 : 1;
  const superHeaderSize = 12 + slotCount * 8;
  const superSize = superHeaderSize + cdBlobSize + (includeCms ? cmsBlobSize : 0);
  const sigOffset = 0x100;
  const totalSize = signed ? sigOffset + superSize : 0x100;
  const bytes = new Uint8Array(totalSize);
  const view = new DataView(bytes.buffer);

  // MH_MAGIC_64 in little-endian (stored as cf fa ed fe).
  view.setUint32(0, 0xfeedfacf, true);
  view.setUint32(16, signed ? 1 : 0, true); // ncmds

  if (signed) {
    view.setUint32(32, 0x1d, true); // LC_CODE_SIGNATURE
    view.setUint32(36, 16, true); // cmdsize
    view.setUint32(40, sigOffset, true); // dataoff
    view.setUint32(44, superSize, true); // datasize

    // SuperBlob (big-endian)
    view.setUint32(sigOffset, 0xfade0cc0, false); // CSMAGIC_EMBEDDED_SIGNATURE
    view.setUint32(sigOffset + 4, superSize, false);
    view.setUint32(sigOffset + 8, slotCount, false);

    const cdOffset = superHeaderSize;
    view.setUint32(sigOffset + 12, 0x00000000, false); // CSSLOT_CODEDIRECTORY
    view.setUint32(sigOffset + 16, cdOffset, false);

    let flags = 0;
    if (options.adHoc) flags |= 0x00000002;
    if (options.hardenedRuntime ?? !options.adHoc) flags |= 0x00010000;
    view.setUint32(sigOffset + cdOffset, 0xfade0c02, false); // CSMAGIC_CODEDIRECTORY
    view.setUint32(sigOffset + cdOffset + 4, cdBlobSize, false);
    view.setUint32(sigOffset + cdOffset + 12, flags, false);

    if (includeCms) {
      const cmsOffset = cdOffset + cdBlobSize;
      view.setUint32(sigOffset + 20, 0x00010000, false); // CSSLOT_SIGNATURES
      view.setUint32(sigOffset + 24, cmsOffset, false);
      view.setUint32(sigOffset + cmsOffset, 0xfade0b01, false); // CSMAGIC_BLOBWRAPPER
      view.setUint32(sigOffset + cmsOffset + 4, cmsBlobSize, false);
      bytes.set(cmsPayload, sigOffset + cmsOffset + 8);
    }
  }

  return bytes;
}

function makeFatMacho(slices: ReadonlyArray<Uint8Array>): Uint8Array {
  const headerSize = 8 + slices.length * 20;
  const totalSize = headerSize + slices.reduce((sum, slice) => sum + slice.byteLength, 0);
  const bytes = new Uint8Array(totalSize);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0xcafebabe, false); // FAT_MAGIC
  view.setUint32(4, slices.length, false);
  let offset = headerSize;
  for (let i = 0; i < slices.length; i++) {
    const slice = slices[i]!;
    const entryOffset = 8 + i * 20;
    view.setUint32(entryOffset + 8, offset, false);
    view.setUint32(entryOffset + 12, slice.byteLength, false);
    bytes.set(slice, offset);
    offset += slice.byteLength;
  }
  return bytes;
}

const runCmd = Effect.fn("test.runCmd")(function* (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(ChildProcess.make(command, args, { cwd }));
  const exitCode = Number(yield* child.exitCode);
  assert.strictEqual(exitCode, 0, `${command} ${args.join(" ")} failed`);
}, Effect.scoped);

it.layer(NodeServices.layer)("verify-release-signatures", (it) => {
  it.effect("accepts signed PE32/PE32+ binaries and rejects unsigned or corrupt ones", () =>
    Effect.gen(function* () {
      yield* verifyPeAuthenticodeSignature(makePeExecutable({ pe64: true, signed: true }), "a.exe");
      yield* verifyPeAuthenticodeSignature(
        makePeExecutable({ pe64: false, signed: true }),
        "b.exe",
      );

      for (const bad of [
        { name: "unsigned", bytes: makePeExecutable({ signed: false }) },
        { name: "stale offset", bytes: makePeExecutable({ signed: true, staleCertOffset: true }) },
        { name: "mid-file table", bytes: makePeExecutable({ signed: true, trailingBytes: 64 }) },
        { name: "wrong cert type", bytes: makePeExecutable({ signed: true, certType: 0x0001 }) },
        { name: "invalid pkcs7", bytes: makePeExecutable({ signed: true, invalidPkcs7: true }) },
      ]) {
        const error = yield* verifyPeAuthenticodeSignature(bad.bytes, bad.name).pipe(Effect.flip);
        assert.strictEqual(error._tag, "ReleaseSignatureVerificationError", bad.name);
      }
    }),
  );

  it.effect("accepts Developer ID Mach-O binaries and rejects ad-hoc or unsigned ones", () =>
    Effect.gen(function* () {
      const signedSlice = makeMacho64({ signed: true, adHoc: false, hardenedRuntime: true });
      yield* verifyMachoDeveloperIdSignature(signedSlice, "t3");
      yield* verifyMachoDeveloperIdSignature(makeFatMacho([signedSlice, signedSlice]), "t3-fat");

      const adHocSlice = makeMacho64({ signed: true, adHoc: true });
      for (const bad of [
        { name: "unsigned", bytes: makeMacho64({ signed: false }) },
        { name: "ad-hoc", bytes: adHocSlice },
        {
          name: "no hardened runtime",
          bytes: makeMacho64({ signed: true, adHoc: false, hardenedRuntime: false }),
        },
        {
          name: "missing CMS blob",
          bytes: makeMacho64({
            signed: true,
            adHoc: false,
            hardenedRuntime: true,
            includeCms: false,
          }),
        },
        { name: "mixed fat binary", bytes: makeFatMacho([signedSlice, adHocSlice]) },
      ]) {
        const error = yield* verifyMachoDeveloperIdSignature(bad.bytes, bad.name).pipe(Effect.flip);
        assert.strictEqual(error._tag, "ReleaseSignatureVerificationError", bad.name);
      }
    }),
  );

  it.effect("verifies a full release-assets directory and rejects any unsigned asset", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-verify-sigs-" });
      const assetsDir = path.join(root, "release-assets");
      const stageDir = path.join(root, "stage");
      yield* fs.makeDirectory(assetsDir, { recursive: true });
      yield* fs.makeDirectory(stageDir, { recursive: true });

      const signedPe = makePeExecutable({ signed: true });
      const signedMacho = makeMacho64({ signed: true });

      // 1. Windows desktop installer
      yield* fs.writeFile(path.join(assetsDir, "T3-Code-1.0.0-x64.exe"), signedPe);

      // 2. Windows CLI zip
      const winCliDir = path.join(stageDir, "t3-1.0.0-win32-x64");
      yield* fs.makeDirectory(winCliDir, { recursive: true });
      yield* fs.writeFile(path.join(winCliDir, "t3.exe"), signedPe);
      yield* runCmd(
        "zip",
        ["-q", "-r", path.join(assetsDir, "t3-1.0.0-win32-x64.zip"), "t3-1.0.0-win32-x64"],
        stageDir,
      );

      // 3. macOS desktop zip
      const appDir = path.join(stageDir, "T3 Code.app");
      yield* fs.makeDirectory(path.join(appDir, "Contents/MacOS"), { recursive: true });
      yield* fs.makeDirectory(path.join(appDir, "Contents/_CodeSignature"), { recursive: true });
      yield* fs.writeFileString(
        path.join(appDir, "Contents/Info.plist"),
        '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>T3 Code</string></dict></plist>',
      );
      yield* fs.writeFileString(
        path.join(appDir, "Contents/_CodeSignature/CodeResources"),
        "<plist/>",
      );
      yield* fs.writeFile(path.join(appDir, "Contents/MacOS/T3 Code"), signedMacho);
      yield* runCmd(
        "zip",
        ["-q", "-r", path.join(assetsDir, "T3-Code-1.0.0-arm64-mac.zip"), "T3 Code.app"],
        stageDir,
      );

      // 4. macOS CLI tarball
      const macCliDir = path.join(stageDir, "t3-1.0.0-darwin-arm64");
      yield* fs.makeDirectory(macCliDir, { recursive: true });
      yield* fs.writeFile(path.join(macCliDir, "t3"), signedMacho);
      yield* runCmd(
        "tar",
        ["-czf", path.join(assetsDir, "t3-1.0.0-darwin-arm64.tar.gz"), "t3-1.0.0-darwin-arm64"],
        stageDir,
      );

      yield* verifyReleaseSignatures(assetsDir);

      // Replacing the macOS CLI binary with an ad-hoc signed binary must fail the gate.
      yield* fs.writeFile(path.join(macCliDir, "t3"), makeMacho64({ signed: true, adHoc: true }));
      yield* runCmd(
        "tar",
        ["-czf", path.join(assetsDir, "t3-1.0.0-darwin-arm64.tar.gz"), "t3-1.0.0-darwin-arm64"],
        stageDir,
      );
      const adHocError = yield* verifyReleaseSignatures(assetsDir).pipe(Effect.flip);
      assert.strictEqual(adHocError._tag, "ReleaseSignatureVerificationError");
      assert.include(adHocError.reason, "ad-hoc");
    }).pipe(Effect.scoped),
  );
});
