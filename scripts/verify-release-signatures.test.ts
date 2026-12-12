import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  assertPeHasAuthenticodeSignature,
  verifyReleaseSignatures,
} from "./verify-release-signatures.ts";

function makePeExecutable(options: { readonly signed: boolean; readonly trailingBytes?: number }) {
  const peOffset = 0x80;
  const optionalHeader = peOffset + 24;
  const dataDirOffset = optionalHeader + 112;
  const certOffset = 0x200;
  // A DER SEQUENCE holding the PKCS#7 SignedData OID.
  const pkcs7 = new Uint8Array(48);
  pkcs7.set([0x30, 0x2e, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x02]);
  const certSize = options.signed ? 8 + pkcs7.byteLength : 0;
  const bytes = new Uint8Array(certOffset + certSize + (options.trailingBytes ?? 0));
  const view = new DataView(bytes.buffer);
  view.setUint16(0, 0x5a4d, true);
  view.setUint32(0x3c, peOffset, true);
  view.setUint32(peOffset, 0x00004550, true);
  view.setUint16(optionalHeader, 0x20b, true);
  view.setUint32(dataDirOffset - 4, 16, true);
  if (options.signed) {
    view.setUint32(dataDirOffset + 32, certOffset, true);
    view.setUint32(dataDirOffset + 36, certSize, true);
    view.setUint32(certOffset, certSize, true);
    view.setUint16(certOffset + 6, 0x0002, true);
    bytes.set(pkcs7, certOffset + 8);
  }
  return bytes;
}

const zip = Effect.fn("test.zip")(function* (archive: string, entry: string, cwd: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make("zip", ["-q", "-r", archive, entry], { cwd }),
  );
  assert.strictEqual(Number(yield* child.exitCode), 0);
}, Effect.scoped);

it.layer(NodeServices.layer)("verify-release-signatures", (it) => {
  it.effect("rejects a PE file without a signature or with bytes appended after it", () =>
    Effect.gen(function* () {
      yield* assertPeHasAuthenticodeSignature(makePeExecutable({ signed: true }), "signed.exe");
      for (const bytes of [
        makePeExecutable({ signed: false }),
        makePeExecutable({ signed: true, trailingBytes: 16 }),
      ]) {
        const error = yield* assertPeHasAuthenticodeSignature(bytes, "bad.exe").pipe(Effect.flip);
        assert.strictEqual(error._tag, "MissingAuthenticodeSignatureError");
      }
    }),
  );

  it.effect("fails when the Windows CLI archive holds an unsigned t3.exe", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-verify-sigs-" });
      const assetsDir = path.join(root, "release-assets");
      const cliDir = path.join(root, "t3-1.0.0-win32-x64");
      const cliZip = path.join(assetsDir, "t3-1.0.0-win32-x64.zip");
      yield* fs.makeDirectory(assetsDir);
      yield* fs.makeDirectory(cliDir);
      yield* fs.writeFile(
        path.join(assetsDir, "T3-Code-1.0.0-x64.exe"),
        makePeExecutable({ signed: true }),
      );

      yield* fs.writeFile(path.join(cliDir, "t3.exe"), makePeExecutable({ signed: true }));
      yield* zip(cliZip, "t3-1.0.0-win32-x64", root);
      yield* verifyReleaseSignatures(assetsDir);

      yield* fs.remove(cliZip);
      yield* fs.writeFile(path.join(cliDir, "t3.exe"), makePeExecutable({ signed: false }));
      yield* zip(cliZip, "t3-1.0.0-win32-x64", root);
      const error = yield* verifyReleaseSignatures(assetsDir).pipe(Effect.flip);
      assert.include(error.message, "t3-1.0.0-win32-x64/t3.exe");
    }).pipe(Effect.scoped),
  );
});
