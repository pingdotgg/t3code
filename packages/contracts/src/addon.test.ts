import { describe, expect, it } from "@effect/vitest";

import {
  ADDON_FILES,
  addonFileUrl,
  encodeAddonManifest,
  type AddonExpectation,
  type AddonManifest,
  verifyAddonFiles,
  verifyAddonManifest,
} from "./addon.ts";

const text = (value: string) => new TextEncoder().encode(value);
const base64 = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)));

const sha256 = async (bytes: Uint8Array) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

const makeKey = async () => {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const publicKey = base64(await crypto.subtle.exportKey("raw", pair.publicKey));
  const sign = async (bytes: Uint8Array) =>
    text(
      base64(await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, new Uint8Array(bytes))),
    );
  return { publicKey, sign };
};

const FILES = new Map(ADDON_FILES.map((name) => [name, text(`// ${name}\n`)]));

const makeManifest = async (overrides: Partial<AddonManifest> = {}): Promise<AddonManifest> => ({
  id: "work",
  truhubVersion: "0.4.0",
  apiVersion: 1,
  addonVersion: "0.4.0+abc123",
  files: Object.fromEntries(
    await Promise.all(
      [...FILES].map(async ([name, bytes]) => [name, await sha256(bytes)] as const),
    ),
  ),
  ...overrides,
});

const expected = (publicKey: string): AddonExpectation => ({
  id: "work",
  truhubVersion: "0.4.0",
  apiVersion: 1,
  publicKey,
});

describe("verifyAddonManifest", () => {
  it("accepts a manifest signed by the pinned key for this exact version", async () => {
    const key = await makeKey();
    const manifest = encodeAddonManifest(await makeManifest());
    const result = await verifyAddonManifest({
      manifest,
      signature: await key.sign(manifest),
      expected: expected(key.publicKey),
    });
    expect(result).toMatchObject({
      ok: true,
      manifest: { id: "work", addonVersion: "0.4.0+abc123" },
    });
  });

  it("refuses a manifest changed after signing", async () => {
    const key = await makeKey();
    const manifest = encodeAddonManifest(await makeManifest());
    const signature = await key.sign(manifest);
    const tampered = encodeAddonManifest(await makeManifest({ addonVersion: "0.4.0+evil" }));
    const result = await verifyAddonManifest({
      manifest: tampered,
      signature,
      expected: expected(key.publicKey),
    });
    expect(result).toMatchObject({ ok: false, reason: "bad-signature" });
  });

  it("refuses a byte-level change that still parses to the same manifest", async () => {
    const key = await makeKey();
    const manifest = encodeAddonManifest(await makeManifest());
    const signature = await key.sign(manifest);
    const reformatted = text(` ${new TextDecoder().decode(manifest)}`);
    const result = await verifyAddonManifest({
      manifest: reformatted,
      signature,
      expected: expected(key.publicKey),
    });
    expect(result).toMatchObject({ ok: false, reason: "bad-signature" });
  });

  it("refuses a manifest signed by another key", async () => {
    const pinned = await makeKey();
    const other = await makeKey();
    const manifest = encodeAddonManifest(await makeManifest());
    const result = await verifyAddonManifest({
      manifest,
      signature: await other.sign(manifest),
      expected: expected(pinned.publicKey),
    });
    expect(result).toMatchObject({ ok: false, reason: "bad-signature" });
  });

  it("refuses an unsigned or malformed signature", async () => {
    const key = await makeKey();
    const manifest = encodeAddonManifest(await makeManifest());
    for (const signature of [text(""), text("not base64!"), text(base64(new Uint8Array(12)))]) {
      const result = await verifyAddonManifest({
        manifest,
        signature,
        expected: expected(key.publicKey),
      });
      expect(result).toMatchObject({ ok: false, reason: "unsigned" });
    }
  });

  it("refuses everything when the build has no usable public key", async () => {
    const key = await makeKey();
    const manifest = encodeAddonManifest(await makeManifest());
    const signature = await key.sign(manifest);
    for (const publicKey of ["", "short", base64(new Uint8Array(31))]) {
      const result = await verifyAddonManifest({
        manifest,
        signature,
        expected: expected(publicKey),
      });
      expect(result).toMatchObject({ ok: false, reason: "no-public-key" });
    }
  });

  it("refuses another version of The Hub, API version or add-on id, even when signed", async () => {
    const key = await makeKey();
    const cases: ReadonlyArray<[Partial<AddonManifest>, string]> = [
      [{ truhubVersion: "0.4.1" }, "wrong-truhub-version"],
      [{ truhubVersion: "0.4.0-nightly.1" }, "wrong-truhub-version"],
      [{ apiVersion: 2 }, "wrong-api-version"],
      [{ id: "other" }, "wrong-id"],
    ];
    for (const [overrides, reason] of cases) {
      const manifest = encodeAddonManifest(await makeManifest(overrides));
      const result = await verifyAddonManifest({
        manifest,
        signature: await key.sign(manifest),
        expected: expected(key.publicKey),
      });
      expect(result).toMatchObject({ ok: false, reason });
    }
  });

  it("refuses a signed manifest that is not a manifest", async () => {
    const key = await makeKey();
    for (const body of ["{", "[]", JSON.stringify({ id: "work" })]) {
      const manifest = text(body);
      const result = await verifyAddonManifest({
        manifest,
        signature: await key.sign(manifest),
        expected: expected(key.publicKey),
      });
      expect(result).toMatchObject({ ok: false, reason: "malformed-manifest" });
    }
  });

  it("refuses a signed manifest that lists a missing, extra or unsafe file", async () => {
    const key = await makeKey();
    const base = await makeManifest();
    const { ["web.css"]: _dropped, ...missing } = base.files;
    const cases: ReadonlyArray<[Record<string, string>, string]> = [
      [missing, "missing-file"],
      [{ ...base.files, "extra.js": base.files["web.js"]! }, "extra-file"],
      [{ ...base.files, "../server.js": base.files["web.js"]! }, "extra-file"],
      [{ ...base.files, "web.js": "not-a-hash" }, "malformed-manifest"],
    ];
    for (const [files, reason] of cases) {
      const manifest = encodeAddonManifest({ ...base, files });
      const result = await verifyAddonManifest({
        manifest,
        signature: await key.sign(manifest),
        expected: expected(key.publicKey),
      });
      expect(result).toMatchObject({ ok: false, reason });
    }
  });
});

describe("verifyAddonFiles", () => {
  it("accepts exactly the listed files with matching hashes", async () => {
    expect(await verifyAddonFiles(await makeManifest(), FILES)).toEqual({ ok: true });
  });

  it("refuses a changed file", async () => {
    const files = new Map(FILES);
    files.set("server.js", text("// server.js, changed\n"));
    expect(await verifyAddonFiles(await makeManifest(), files)).toMatchObject({
      ok: false,
      reason: "hash-mismatch",
      detail: "server.js",
    });
  });

  it("refuses a missing or an extra file", async () => {
    const missing = new Map(FILES);
    missing.delete("web.css");
    expect(await verifyAddonFiles(await makeManifest(), missing)).toMatchObject({
      ok: false,
      reason: "missing-file",
    });
    const extra = new Map<string, Uint8Array>(FILES);
    extra.set("payload.js", text("1"));
    expect(await verifyAddonFiles(await makeManifest(), extra)).toMatchObject({
      ok: false,
      reason: "extra-file",
    });
  });
});

describe("addonFileUrl", () => {
  it("names the channel's file for this version on the feed's origin", () => {
    expect(
      addonFileUrl(
        "https://trusphere.example/api/v1/trucode/updates/work/",
        "0.4.0",
        "manifest.sig",
      ),
    ).toBe("https://trusphere.example/api/v1/trucode/updates/work-addon/0.4.0/manifest.sig");
  });

  it("refuses a version or file that could leave the add-on's directory", () => {
    expect(() => addonFileUrl("https://t.example/", "../0.4.0", "server.js")).toThrow();
    expect(() => addonFileUrl("https://t.example/", "0.4.0", "../x")).toThrow();
  });
});
