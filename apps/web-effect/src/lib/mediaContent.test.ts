import { afterEach, assert, it, vi } from "@effect/vitest";

// The bridge is read when the desktop module loads, so each case imports it afresh.
const load = async (readMedia?: (url: string) => Promise<unknown>) => {
  vi.resetModules();
  vi.stubGlobal("window", readMedia === undefined ? {} : { desktopBridge: { readMedia } });
  return import("./mediaContent.ts");
};

afterEach(() => {
  vi.unstubAllGlobals();
});

const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

it("reads media the browser may not fetch through desktop, as apps/web", async () => {
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
  const { readMediaBlob } = await load(async () => ({
    status: 200,
    mimeType: "image/png",
    data: png,
  }));
  const blob = await readMediaBlob("https://example.com/shot.png");
  assert.strictEqual(blob.type, "image/png");
  assert.deepStrictEqual(new Uint8Array(await blob.arrayBuffer()), png);
});

it("says why the media could not be read, with or without desktop", async () => {
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
  const browser = await load();
  const cors = await browser.readMediaBlob("https://example.com/shot.png").catch((e: Error) => e);
  assert.match(String(cors), /The host may block browser access \(CORS\)/);

  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
  const desktop = await load(async () => ({ status: 404, mimeType: "text/plain", data: png }));
  const missing = await desktop
    .readMediaBlob("https://example.com/shot.png")
    .catch((e: Error) => e);
  assert.match(String(missing), /HTTP 404/);
});

it("decodes inline media without fetching it", async () => {
  vi.stubGlobal("fetch", () => Promise.reject(new Error("fetched")));
  const { readMediaBlob } = await load();
  const blob = await readMediaBlob("data:image/png;base64,iVBORw0KGgo=");
  assert.strictEqual(blob.type, "image/png");
  assert.deepStrictEqual(new Uint8Array(await blob.arrayBuffer()), png);
});

it("decodes data URL escapes as raw bytes and keeps malformed ones literal, as apps/web", async () => {
  const { readMediaBlob } = await load();
  const blob = await readMediaBlob("data:text/plain,%89a%2%zzé%4%41");
  assert.deepStrictEqual(
    [...new Uint8Array(await blob.arrayBuffer())],
    [0x89, 0x61, 0x25, 0x32, 0x25, 0x7a, 0x7a, 0xc3, 0xa9, 0x25, 0x34, 0x41],
  );
});
