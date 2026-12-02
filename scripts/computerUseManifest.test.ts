// @effect-diagnostics nodeBuiltinImport:off -- Exercise real ASAR archives and ad hoc macOS signatures in a fixture.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeUtil from "node:util";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  createPackageWithOptions,
  extractFile,
  getRawHeader,
  statFile,
  uncache,
} from "@electron/asar";
import Plist from "plist";
import { expect, it } from "vite-plus/test";
import {
  backendManifestPath,
  createClosureManifest,
  hostBundlePath,
  hostManifestKey,
  signAndSealMacClosures,
  verifyAsarArchiveIntegrity,
} from "./computerUseManifest.ts";

async function fixture() {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "y3-manifests-"));
  return {
    root,
    async write(relative: string, bytes: string) {
      const file = NodePath.join(root, relative);
      await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
      await NodeFSP.writeFile(file, bytes);
      return file;
    },
    async [Symbol.asyncDispose]() {
      await NodeFSP.rm(root, { recursive: true, force: true });
    },
  };
}

it("hashes the full sorted closure and refuses symlinks, including ancestor components", async () => {
  await using f = await fixture();
  const entry = "sidecar/dist/bin.mjs";
  await f.write(entry, "abc");
  await f.write("sidecar/00-script", "abc");
  const manifest = await createClosureManifest(f.root, ["sidecar"]);
  const hash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  expect(manifest).toEqual({ version: 1, entries: { "sidecar/00-script": hash, [entry]: hash } });
  expect(Object.keys(manifest.entries)).toEqual(["sidecar/00-script", entry]);
  await NodeFSP.symlink("../00-script", NodePath.join(f.root, "sidecar/dist/link"), "file");
  await NodeFSP.symlink("sidecar", NodePath.join(f.root, "alias"), "junction");
  await expect(createClosureManifest(f.root, ["sidecar"])).rejects.toThrow("Invalid closure file");
  await expect(createClosureManifest(f.root, ["alias/dist/bin.mjs"])).rejects.toThrow(
    "Invalid closure directory",
  );
});

// oxlint-disable-next-line t3code/no-global-process-runtime -- The fixture requires the native signing toolchain.
if (NodeOS.platform() === "darwin") {
  it("uses physical ASAR metadata for the desktop installation check", async () => {
    await using f = await fixture();
    const resources = NodePath.join(f.root, "Fixture.app/Contents/Resources");
    await NodeFSP.mkdir(resources, { recursive: true });
    await f.write("archive/package.json", '{"name":"fixture"}');
    const archive = NodePath.join(resources, "app.asar");
    await createPackageWithOptions(NodePath.join(f.root, "archive"), archive, {});
    const { uid, mode, size } = await NodeFSP.lstat(archive);

    const desktopRequire = NodeModule.createRequire(
      new URL("../apps/desktop/package.json", import.meta.url),
    );
    const electron = NodePath.join(
      NodePath.dirname(desktopRequire.resolve("electron/package.json")),
      "dist/Electron.app/Contents/MacOS/Electron",
    );
    const check = new URL(
      "../apps/desktop/src/computerUse/protectedHostInstall.ts",
      import.meta.url,
    );
    await NodeUtil.promisify(NodeChildProcess.execFile)(
      electron,
      [
        "--input-type=module",
        "-e",
        `import assert from "node:assert/strict";
         import { lstat } from "node:fs/promises";
         import { physicalInstallFs } from ${JSON.stringify(check.href)};
         const [archive, expected] = process.argv.slice(1);
         assert.ok(process.versions.electron);
         assert.ok((await lstat(archive)).isDirectory(), "fixture exercises Electron's ASAR view");
         const stat = await physicalInstallFs.lstat(archive);
         assert.ok(stat.isFile(), "installation checks must see the physical ASAR file");
         const { uid, mode, size } = stat;
         assert.deepEqual({ uid, mode, size }, JSON.parse(expected));`,
        archive,
        JSON.stringify({ uid, mode, size }),
      ],
      { env: { ELECTRON_RUN_AS_NODE: "1", HOME: f.root, TMPDIR: f.root }, timeout: 5_000 },
    );
  });

  it.each(["none", "sidecar", "package.json", "large"] as const)(
    "verifies the signed closure and every packed ASAR block (mutation: %s)",
    async (mutate) => {
      await using f = await fixture();
      const app = NodePath.join(f.root, "Fixture.app");
      const contents = NodePath.join(app, "Contents");
      const host = NodePath.join(contents, hostBundlePath);
      const resourceBase = "Fixture.app/Contents/Resources";
      const runtime = await f.write(`${resourceBase}/runtime/node`, "");
      const backendEntry = await f.write(
        `${resourceBase}/node-sidecar/apps/server/dist/bin.mjs`,
        "// entry",
      );
      const sidecar = await f.write(`${resourceBase}/node-sidecar/addons/helper`, "");
      const hostEntry = await f.write(
        `Fixture.app/Contents/${hostBundlePath}/Contents/Resources/host.cjs`,
        "// host",
      );
      const addon = await f.write(
        `Fixture.app/Contents/${hostBundlePath}/Contents/Resources/native.node`,
        "",
      );
      const mainExe = await f.write("Fixture.app/Contents/MacOS/fixture", "");
      const hostExe = await f.write(
        `Fixture.app/Contents/${hostBundlePath}/Contents/MacOS/fixture`,
        "",
      );
      for (const file of [runtime, sidecar, addon, mainExe, hostExe])
        await NodeFSP.copyFile("/usr/bin/true", file);
      for (const [folder, identifier] of [
        [contents, "com.example.fixture"],
        [NodePath.join(host, "Contents"), "com.example.fixture.host"],
      ] as const) {
        await NodeFSP.writeFile(
          NodePath.join(folder, "Info.plist"),
          Plist.build({
            CFBundleExecutable: "fixture",
            CFBundleIdentifier: identifier,
            CFBundlePackageType: "APPL",
          }),
        );
      }
      await f.write("archive/apps/desktop/dist-electron/a.js", "console.log('fixture')");
      const packageJson = JSON.stringify({
        name: "fixture",
        main: "apps/desktop/dist-electron/a.js",
      });
      await f.write("archive/package.json", packageJson);
      await f.write("archive/large", "a".repeat(4 * 1024 * 1024) + "tail");
      await f.write("archive/empty", "");
      await f.write("archive/unpacked.node", "unpacked content");
      await NodeFSP.symlink("../empty", NodePath.join(f.root, "archive/apps/link"));
      const archive = NodePath.join(contents, "Resources/app.asar");
      await createPackageWithOptions(NodePath.join(f.root, "archive"), archive, {
        unpack: "*.node",
      });
      const originalHeader = getRawHeader(archive);
      const originalPayload = (await NodeFSP.readFile(archive)).subarray(
        8 + originalHeader.headerSize,
      );
      const sign = (file: string) =>
        NodeChildProcess.execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", file], {
          stdio: "pipe",
        });
      const verify = (file: string) =>
        NodeChildProcess.execFileSync(
          "/usr/bin/codesign",
          ["--verify", "--deep", "--strict", file],
          {
            stdio: "pipe",
          },
        );
      const digest = async (file: string) =>
        NodeCrypto.createHash("sha256")
          .update(await NodeFSP.readFile(file))
          .digest("hex");
      const before = await digest(runtime);
      const result = signAndSealMacClosures({
        contents,
        hasHost: true,
        signInner: async (file) => {
          sign(file);
        },
        signHost: async (file) => {
          sign(file);
          verify(file);
        },
        signOuter: async () => {
          sign(app);
          verify(app);
          if (mutate === "sidecar") {
            await NodeFSP.writeFile(backendEntry, "// changed after outer sign");
          } else if (mutate !== "none") {
            const entry = statFile(archive, mutate, false);
            if (!("offset" in entry)) throw new Error(`Missing payload: ${mutate}`);
            const position =
              8 +
              getRawHeader(archive).headerSize +
              Number(entry.offset) +
              (mutate === "large" ? 4 * 1024 * 1024 : 0);
            await using fd = await NodeFSP.open(archive, "r+");
            const byte = Buffer.alloc(1);
            await fd.read(byte, 0, 1, position);
            byte.writeUInt8(byte.readUInt8() ^ 1);
            await fd.write(byte, 0, 1, position);
          }
        },
      });
      if (mutate !== "none") {
        await expect(result).rejects.toThrow(
          mutate === "sidecar"
            ? "MANIFEST_INTEGRITY_FAILED"
            : `ASAR integrity failed for ${mutate}: block ${mutate === "large" ? 1 : 0} hash mismatch`,
        );
        return;
      }
      await result;
      const finalStart = 8 + getRawHeader(archive).headerSize;
      expect(
        (await NodeFSP.readFile(archive))
          .subarray(finalStart, finalStart + originalPayload.length)
          .equals(originalPayload),
      ).toBe(true);
      expect(statFile(archive, "large", false)).toMatchObject({
        integrity: { blockSize: 4 * 1024 * 1024, blocks: [expect.any(String), expect.any(String)] },
      });
      expect(await digest(runtime)).not.toBe(before);
      const backend = JSON.parse(extractFile(archive, backendManifestPath).toString("utf8"));
      expect(backend).toEqual({
        version: 1,
        entries: {
          "runtime/node": await digest(runtime),
          "node-sidecar/apps/server/dist/bin.mjs": await digest(backendEntry),
          "node-sidecar/addons/helper": await digest(sidecar),
        },
      });
      const hostManifest = NodeChildProcess.execFileSync(
        "/usr/bin/plutil",
        ["-extract", hostManifestKey, "raw", "-o", "-", NodePath.join(host, "Contents/Info.plist")],
        { encoding: "utf8" },
      );
      expect(JSON.parse(hostManifest)).toEqual({
        version: 1,
        entries: {
          "Resources/runtime/node": await digest(runtime),
          [`${hostBundlePath}/Contents/Resources/host.cjs`]: await digest(hostEntry),
          [`${hostBundlePath}/Contents/Resources/native.node`]: await digest(addon),
        },
      });
      const hash = NodeCrypto.createHash("sha256")
        .update(getRawHeader(archive).headerString)
        .digest("hex");
      expect(
        NodeChildProcess.execFileSync(
          "/usr/bin/plutil",
          [
            "-extract",
            "ElectronAsarIntegrity.Resources/app\\.asar.hash",
            "raw",
            "-n",
            "-o",
            "-",
            NodePath.join(contents, "Info.plist"),
          ],
          { encoding: "utf8" },
        ),
      ).toBe(hash);
      expect(extractFile(archive, "apps/desktop/dist-electron/a.js").toString()).toBe(
        "console.log('fixture')",
      );
      const packagedJson = extractFile(archive, "package.json");
      expect(packagedJson.toString()).toBe(packageJson);
      expect(statFile(archive, "package.json", false)).toMatchObject({
        integrity: { hash: NodeCrypto.createHash("sha256").update(packagedJson).digest("hex") },
      });
      expect(extractFile(archive, "unpacked.node").toString()).toBe("unpacked content");
      expect(statFile(archive, "apps/link", false)).toMatchObject({ link: "empty" });
      expect(statFile(archive, "unpacked.node", false)).toMatchObject({ unpacked: true });
      expect(statFile(archive, backendManifestPath, false)).not.toMatchObject({ unpacked: true });

      // Re-sealing the same bundle replaces backend-manifest.json idempotently.
      await NodeFSP.writeFile(backendEntry, "// updated entry");
      await signAndSealMacClosures({
        contents,
        hasHost: true,
        signInner: async (file) => {
          sign(file);
        },
        signHost: async (file) => {
          sign(file);
          verify(file);
        },
        signOuter: async () => {
          sign(app);
          verify(app);
        },
      });
      const updatedBackend = JSON.parse(extractFile(archive, backendManifestPath).toString("utf8"));
      expect(updatedBackend.entries["node-sidecar/apps/server/dist/bin.mjs"]).toBe(
        await digest(backendEntry),
      );
      const resealedStart = 8 + getRawHeader(archive).headerSize;
      expect(
        (await NodeFSP.readFile(archive))
          .subarray(resealedStart, resealedStart + originalPayload.length)
          .equals(originalPayload),
      ).toBe(true);
    },
  );

  it("accepts exact 4 MiB trailing empty blocks and zero-block empty files, and rejects >INT32_MAX sizes", async () => {
    await using f = await fixture();
    const app = NodePath.join(f.root, "Edge.app");
    const contents = NodePath.join(app, "Contents");
    const archive = NodePath.join(contents, "Resources/app.asar");
    const emptySha = NodeCrypto.createHash("sha256").update("").digest("hex");
    const exact4MiB = Buffer.alloc(4 * 1024 * 1024, 0x41);
    const exactSha = NodeCrypto.createHash("sha256").update(exact4MiB).digest("hex");
    const pkgBytes = Buffer.from(JSON.stringify({ name: "edge" }));
    const manifestBytes = Buffer.from(
      JSON.stringify({
        version: 1,
        entries: {
          "runtime/node": emptySha,
          "node-sidecar/apps/server/dist/bin.mjs": emptySha,
        },
      }),
    );

    const writeCustomAsar = async (headerObj: Record<string, unknown>, payload: Buffer) => {
      const json = Buffer.from(JSON.stringify(headerObj));
      const prefix = Buffer.alloc(16 + Math.ceil(json.length / 4) * 4);
      prefix.writeUInt32LE(4, 0);
      prefix.writeUInt32LE(prefix.length - 8, 4);
      prefix.writeUInt32LE(prefix.length - 12, 8);
      prefix.writeUInt32LE(json.length, 12);
      json.copy(prefix, 16);
      await NodeFSP.mkdir(NodePath.dirname(archive), { recursive: true });
      await NodeFSP.writeFile(archive, Buffer.concat([prefix, payload]));
      const headerHash = NodeCrypto.createHash("sha256").update(json).digest("hex");
      await NodeFSP.writeFile(
        NodePath.join(contents, "Info.plist"),
        Plist.build({
          CFBundleIdentifier: "com.example.edge",
          ElectronAsarIntegrity: {
            "Resources/app.asar": { algorithm: "SHA256", hash: headerHash },
          },
        }),
      );
    };

    const payload = Buffer.concat([pkgBytes, manifestBytes, exact4MiB]);
    const validHeader = {
      files: {
        "package.json": {
          offset: "0",
          size: pkgBytes.length,
          integrity: {
            algorithm: "SHA256",
            hash: NodeCrypto.createHash("sha256").update(pkgBytes).digest("hex"),
            blockSize: 4 * 1024 * 1024,
            blocks: [NodeCrypto.createHash("sha256").update(pkgBytes).digest("hex")],
          },
        },
        zero: {
          offset: "0",
          size: 0,
          integrity: {
            algorithm: "SHA256",
            hash: emptySha,
            blockSize: 4 * 1024 * 1024,
            blocks: [],
          },
        },
        exact4m: {
          offset: String(pkgBytes.length + manifestBytes.length),
          size: exact4MiB.length,
          integrity: {
            algorithm: "SHA256",
            hash: exactSha,
            blockSize: 4 * 1024 * 1024,
            blocks: [exactSha, emptySha],
          },
        },
        apps: {
          files: {
            desktop: {
              files: {
                "dist-electron": {
                  files: {
                    "backend-manifest.json": {
                      offset: String(pkgBytes.length),
                      size: manifestBytes.length,
                      integrity: {
                        algorithm: "SHA256",
                        hash: NodeCrypto.createHash("sha256").update(manifestBytes).digest("hex"),
                        blockSize: 4 * 1024 * 1024,
                        blocks: [
                          NodeCrypto.createHash("sha256").update(manifestBytes).digest("hex"),
                        ],
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    };
    await writeCustomAsar(validHeader, payload);
    await expect(verifyAsarArchiveIntegrity(app)).resolves.toMatchObject({
      backendManifest: manifestBytes.toString("utf8"),
    });

    uncache(archive);
    await writeCustomAsar(
      {
        files: {
          ...validHeader.files,
          oversized: {
            offset: "0",
            size: 0x80000000,
            integrity: {
              algorithm: "SHA256",
              hash: emptySha,
              blockSize: 4 * 1024 * 1024,
              blocks: [],
            },
          },
        },
      },
      payload,
    );
    await expect(verifyAsarArchiveIntegrity(app)).rejects.toThrow(
      "ASAR integrity failed for oversized: invalid payload bounds",
    );
  });
}
