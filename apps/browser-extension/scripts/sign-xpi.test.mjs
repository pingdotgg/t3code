import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { describe, expect, it } from "vite-plus/test";

import {
  createAmoJwt,
  parseCliArgs,
  readManifestFromXpiBuffer,
  readZipEntries,
  readZipEntryBuffer,
  signXpiWithAmo,
  verifySignedXpiBuffer,
} from "./sign-xpi.mjs";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

const crc32 = (buffer) => {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};

const buildZip = (files, { deflate = true } = {}) => {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const method = deflate ? 8 : 0;
    const payload = method === 8 ? NodeZlib.deflateRawSync(raw) : raw;
    const crc = crc32(raw);
    const nameBuf = Buffer.from(name, "utf8");

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt32LE(offset, 42);

    chunks.push(local, nameBuf, payload);
    central.push(centralHeader, nameBuf);
    offset += local.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralDir, eocd]);
};

const sampleManifest = {
  manifest_version: 3,
  name: "T3 Browser Bridge",
  version: "0.2.7",
  browser_specific_settings: {
    gecko: {
      id: "browser-bridge@t3.codes",
      strict_min_version: "140.0",
      data_collection_permissions: {
        required: ["websiteContent", "browsingActivity"],
      },
    },
  },
};

describe("AMO XPI signing helpers", () => {
  it("mints a valid HS256 JWT with issuer, jti, iat, and exp", () => {
    const token = createAmoJwt({
      issuer: "user:12345:67",
      secret: "super-secret-key",
      nowMs: 1_700_000_000_000,
      expiresInSeconds: 300,
      jti: "fixed-jti",
    });

    const parts = token.split(".");
    expect(parts).toHaveLength(3);
    const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    expect(header).toEqual({ alg: "HS256", typ: "JWT" });
    expect(payload).toEqual({
      iss: "user:12345:67",
      jti: "fixed-jti",
      iat: 1_700_000_000,
      exp: 1_700_000_300,
    });

    const expectedSig = NodeCrypto.createHmac("sha256", "super-secret-key")
      .update(`${parts[0]}.${parts[1]}`)
      .digest("base64url");
    expect(parts[2]).toBe(expectedSig);
  });

  it("reads manifest.json and verifies Mozilla signature entries in XPI archives", () => {
    const unsignedXpi = buildZip({ "manifest.json": JSON.stringify(sampleManifest) });
    const entries = readZipEntries(unsignedXpi);
    expect(readZipEntryBuffer(unsignedXpi, entries, "manifest.json")?.toString("utf8")).toContain(
      "browser-bridge@t3.codes",
    );
    expect(readManifestFromXpiBuffer(unsignedXpi).manifest.version).toBe("0.2.7");
    expect(() => verifySignedXpiBuffer(unsignedXpi)).toThrow(/META-INF\/mozilla\.rsa/);

    const signedXpi = buildZip({
      "manifest.json": JSON.stringify(sampleManifest),
      "META-INF/manifest.mf": "Manifest-Version: 1.0\n",
      "META-INF/mozilla.rsa": Buffer.from([0x30, 0x82]),
    });
    expect(
      verifySignedXpiBuffer(signedXpi, {
        addonId: "browser-bridge@t3.codes",
        version: "0.2.7",
      }),
    ).toEqual({
      addonId: "browser-bridge@t3.codes",
      version: "0.2.7",
      entryCount: 3,
    });
  });

  it("parses CLI arguments and rejects invalid timeout values", () => {
    const parsed = parseCliArgs(
      [
        "--input",
        "in.xpi",
        "--output",
        "out.xpi",
        "--channel",
        "unlisted",
        "--poll-interval-ms",
        "1500",
      ],
      {},
    );
    expect(parsed.inputPath.endsWith("in.xpi")).toBe(true);
    expect(parsed.outputPath.endsWith("out.xpi")).toBe(true);
    expect(parsed.channel).toBe("unlisted");
    expect(parsed.pollIntervalMs).toBe(1500);
    expect(parseCliArgs(["--", "--input", "dist/in.xpi", "--output", "release/out.xpi"])).toEqual(
      parseCliArgs(["--input", "dist/in.xpi", "--output", "release/out.xpi"]),
    );
    expect(() => parseCliArgs(["--poll-interval-ms", "abc"], {})).toThrow(/positive milliseconds/);
  });

  it("completes the full AMO API v5 upload, validation, submission, approval, and download flow", async () => {
    const tempDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-amo-sign-"));
    try {
      const inputPath = NodePath.join(tempDir, "unsigned.xpi");
      const outputPath = NodePath.join(tempDir, "signed.xpi");
      await NodeFSP.writeFile(
        inputPath,
        buildZip({ "manifest.json": JSON.stringify(sampleManifest), "background.js": "void 0;" }),
      );
      const signedArchive = buildZip({
        "manifest.json": JSON.stringify(sampleManifest),
        "background.js": "void 0;",
        "META-INF/manifest.mf": "Manifest-Version: 1.0\n",
        "META-INF/mozilla.rsa": Buffer.from([0x30, 0x82, 0x01]),
      });

      const calls = [];
      let uploadPollCount = 0;
      let versionPollCount = 0;

      const fetchImpl = async (url, init) => {
        const href = String(url);
        calls.push({ method: init.method, href, auth: init.headers.Authorization });

        if (init.method === "POST" && href.endsWith("/api/v5/addons/upload/")) {
          expect(init.body).toBeInstanceOf(FormData);
          expect(init.body.get("channel")).toBe("unlisted");
          return new Response(JSON.stringify({ uuid: "upload-uuid-1", processed: false }), {
            status: 201,
          });
        }
        if (init.method === "GET" && href.endsWith("/api/v5/addons/upload/upload-uuid-1/")) {
          uploadPollCount += 1;
          return new Response(
            JSON.stringify(
              uploadPollCount === 1
                ? { uuid: "upload-uuid-1", processed: false, valid: false }
                : { uuid: "upload-uuid-1", processed: true, valid: true },
            ),
            { status: 200 },
          );
        }
        if (
          init.method === "PUT" &&
          href.endsWith("/api/v5/addons/addon/browser-bridge%40t3.codes/")
        ) {
          expect(JSON.parse(init.body)).toEqual({ version: { upload: "upload-uuid-1" } });
          return new Response(
            JSON.stringify({
              version: { id: 9876, edit_url: "https://addons.mozilla.org/developers/addon/edit" },
            }),
            { status: 201 },
          );
        }
        if (
          init.method === "GET" &&
          href.endsWith("/api/v5/addons/addon/browser-bridge%40t3.codes/versions/9876/")
        ) {
          versionPollCount += 1;
          if (versionPollCount === 1) {
            return new Response("upstream busy", { status: 503 });
          }
          return new Response(
            JSON.stringify({
              file:
                versionPollCount === 2
                  ? { status: "unreviewed", url: "" }
                  : {
                      status: "public",
                      url: "https://addons.mozilla.org/firefox/downloads/file/9876/signed.xpi",
                    },
            }),
            { status: 200 },
          );
        }
        if (
          init.method === "GET" &&
          href === "https://addons.mozilla.org/firefox/downloads/file/9876/signed.xpi"
        ) {
          return new Response(signedArchive, { status: 200 });
        }
        throw new Error(`Unexpected fetch: ${init.method} ${href}`);
      };

      const result = await signXpiWithAmo({
        inputPath,
        outputPath,
        issuer: "user:123:45",
        secret: "secret-value",
        pollIntervalMs: 1,
        validationTimeoutMs: 5_000,
        approvalTimeoutMs: 5_000,
        fetchImpl,
        sleepImpl: async () => {},
        log: () => {},
      });

      expect(result.addonId).toBe("browser-bridge@t3.codes");
      expect(result.version).toBe("0.2.7");
      expect(result.outputPath).toBe(outputPath);
      expect(calls.every((call) => call.auth.startsWith("JWT "))).toBe(true);
      const written = await NodeFSP.readFile(outputPath);
      expect(verifySignedXpiBuffer(written).addonId).toBe("browser-bridge@t3.codes");
    } finally {
      await NodeFSP.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("surfaces AMO validation errors clearly", async () => {
    const tempDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-amo-sign-invalid-"));
    try {
      const inputPath = NodePath.join(tempDir, "unsigned.xpi");
      await NodeFSP.writeFile(
        inputPath,
        buildZip({ "manifest.json": JSON.stringify(sampleManifest) }),
      );

      const fetchImpl = async (url, init) => {
        const href = String(url);
        if (init.method === "POST") {
          return new Response(JSON.stringify({ uuid: "bad-upload" }), { status: 201 });
        }
        if (href.endsWith("/upload/bad-upload/")) {
          return new Response(
            JSON.stringify({
              uuid: "bad-upload",
              processed: true,
              valid: false,
              validation: {
                messages: [
                  {
                    type: "error",
                    code: "MANIFEST_FIELD_REQUIRED",
                    file: "manifest.json",
                    message: "Missing required property",
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        throw new Error(`Unexpected fetch: ${href}`);
      };

      await expect(
        signXpiWithAmo({
          inputPath,
          outputPath: NodePath.join(tempDir, "signed.xpi"),
          issuer: "user:123:45",
          secret: "secret-value",
          pollIntervalMs: 1,
          fetchImpl,
          sleepImpl: async () => {},
          log: () => {},
        }),
      ).rejects.toThrow(/MANIFEST_FIELD_REQUIRED/);
    } finally {
      await NodeFSP.rm(tempDir, { recursive: true, force: true });
    }
  });
});
