// oxlint-disable-next-line effecttsgo/node-builtin-import -- The test builds an add-on on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The test builds an add-on on disk.
import * as NodePath from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import {
  ADDON_FILES,
  addonFileHash,
  encodeAddonManifest,
  type AddonManifest,
} from "@t3tools/contracts/addon";
import { EXTENSION_API_VERSION } from "@t3tools/extension-api";

import {
  buildAddon,
  generateAddonKeyPair,
  signAddonManifest,
} from "../../../../../scripts/lib/addon-build";
import { publishWebHostModules } from "./hostModules";
import {
  fetchAddonFile,
  makeWebAddonLoader,
  verifyWebAddon,
  webAddonExtension,
  type AdvertisedAddon,
  type WebAddonFiles,
  type WebAddonLoaderOptions,
} from "./webAddon";

const FIXTURE = NodePath.resolve(
  import.meta.dirname,
  "../../../../../packages/extension-api/fixtures/example",
);

describe("the example extension's web module, built as an add-on", () => {
  let dir: string;
  let module: Readonly<Record<string, unknown>>;

  beforeAll(async () => {
    dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-web-addon-"));
    await buildAddon({ extensionDir: FIXTURE, outDir: dir, id: "example", truhubVersion: "0.0.0" });
    publishWebHostModules();
    const code = NodeFS.readFileSync(NodePath.join(dir, "web.js"));
    module = await import(
      /* @vite-ignore */ `data:text/javascript;base64,${code.toString("base64")}`
    );
  });

  afterAll(() => {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  });

  it("brings its own contracts and registers its mode, routes and command", () => {
    const { contracts, extension } = webAddonExtension("example", module);
    expect([...contracts.rpcs.requests.keys()].toSorted()).toEqual([
      "ext.example.ping",
      "ext.example.rename",
    ]);
    expect(extension.mode?.routes.map((route) => route.path)).toEqual(["", "people/$name"]);
    expect(extension.commands.map((command) => command.id)).toEqual(["open"]);
  });

  it("refuses a module that is not the extension the server reported", () => {
    expect(() => webAddonExtension("work", module)).toThrow(/does not export/u);
    expect(() => webAddonExtension("example", {})).toThrow(/does not export/u);
  });
});

describe("the renderer's own check of the add-on's web files", () => {
  const VERSION = "0.0.0-web-test";
  let dir: string;
  let keys: Awaited<ReturnType<typeof generateAddonKeyPair>>;
  let files: WebAddonFiles;
  let advertised: { id: string; manifestSha256: string; truhubVersion: string };

  beforeAll(async () => {
    dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-web-addon-verify-"));
    await buildAddon({ extensionDir: FIXTURE, outDir: dir, id: "example", truhubVersion: VERSION });
    keys = await generateAddonKeyPair();
    const read = (name: string) => new Uint8Array(NodeFS.readFileSync(NodePath.join(dir, name)));
    const manifest = read("manifest.json");
    files = {
      manifest,
      signature: await signAddonManifest(manifest, keys.privateKey),
      webJs: read("web.js"),
      webCss: read("web.css"),
    };
    advertised = {
      id: "example",
      manifestSha256: await addonFileHash(manifest),
      truhubVersion: VERSION,
    };
  });

  afterAll(() => {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  });

  it("accepts the advertised, signed generation", async () => {
    expect(EXTENSION_API_VERSION).toBeGreaterThan(0);
    await expect(verifyWebAddon(advertised, files, keys.publicKey, VERSION)).resolves.toMatchObject(
      { id: "example", truhubVersion: VERSION },
    );
  });

  it("refuses anything else before it runs", async () => {
    const other = await generateAddonKeyPair();
    const tampered = new Uint8Array(files.webJs);
    tampered[0] = tampered[0]! ^ 1;
    for (const [attempt, pattern] of [
      [() => verifyWebAddon(advertised, files, other.publicKey, VERSION), /bad-signature/u],
      [() => verifyWebAddon(advertised, files, "", VERSION), /no add-on key/u],
      [
        () => verifyWebAddon(advertised, { ...files, webJs: tampered }, keys.publicKey, VERSION),
        /hash-mismatch web.js/u,
      ],
      [
        () =>
          verifyWebAddon(
            advertised,
            { ...files, webCss: new Uint8Array() },
            keys.publicKey,
            VERSION,
          ),
        /hash-mismatch web.css/u,
      ],
      [
        () =>
          verifyWebAddon(
            { ...advertised, manifestSha256: "0".repeat(64) },
            files,
            keys.publicKey,
            VERSION,
          ),
        /wrong-digest/u,
      ],
      [
        () => verifyWebAddon({ ...advertised, id: "work" }, files, keys.publicKey, VERSION),
        /wrong-id/u,
      ],
      [() => verifyWebAddon(advertised, files, keys.publicKey, "0.0.1"), /not 0.0.1/u],
    ] as const) {
      await expect(attempt()).rejects.toThrow(pattern);
    }
  });

  it("fetches each file from its server only, refusing redirects", async () => {
    const answered = (body: BodyInit, url: string) =>
      Object.defineProperty(new Response(body), "url", { value: url });
    const fetch = vi.fn(async (input: URL | RequestInfo, _init?: RequestInit) =>
      answered(new Uint8Array([1, 2]), String(input)),
    );
    vi.stubGlobal("fetch", fetch);
    try {
      const bytes = await fetchAddonFile("https://server.example/", "a".repeat(64), "web.js", {});
      expect([...bytes]).toEqual([1, 2]);
      const [url, init] = fetch.mock.calls[0]!;
      expect(String(url)).toBe(`https://server.example/api/trucode/addon/${"a".repeat(64)}/web.js`);
      expect(init?.redirect).toBe("error");

      fetch.mockImplementationOnce(async () => answered("", "https://elsewhere.example/web.js"));
      await expect(
        fetchAddonFile("https://server.example/", "a".repeat(64), "web.js", {}),
      ).rejects.toThrow(/another origin/u);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("loading the add-on in the renderer", () => {
  const VERSION = "0.4.0";
  let keys: Awaited<ReturnType<typeof generateAddonKeyPair>>;

  beforeAll(async () => {
    keys = await generateAddonKeyPair();
  });

  /** A signed generation of the "work" add-on; `content` makes other bytes at the same version. */
  const generation = async (addonVersion: string, content = "") => {
    const bytes = new Map(
      ADDON_FILES.map((name) => [name, new TextEncoder().encode(`// ${name}${content}\n`)]),
    );
    const manifest: AddonManifest = {
      id: "work",
      truhubVersion: VERSION,
      apiVersion: EXTENSION_API_VERSION,
      addonVersion,
      files: Object.fromEntries(
        await Promise.all([...bytes].map(async ([name, b]) => [name, await addonFileHash(b)])),
      ),
    };
    const manifestBytes = encodeAddonManifest(manifest);
    const files: WebAddonFiles = {
      manifest: manifestBytes,
      signature: await signAddonManifest(manifestBytes, keys.privateKey),
      webJs: bytes.get("web.js")!,
      webCss: bytes.get("web.css")!,
    };
    const advertised: AdvertisedAddon = {
      id: "work",
      manifestSha256: await addonFileHash(manifestBytes),
      truhubVersion: VERSION,
    };
    return { files, advertised };
  };

  const memoryStorage = (): Storage => {
    const items = new Map<string, string>();
    return {
      get length() {
        return items.size;
      },
      clear: () => items.clear(),
      getItem: (key) => items.get(key) ?? null,
      key: (index) => [...items.keys()][index] ?? null,
      removeItem: (key) => void items.delete(key),
      setItem: (key, value) => void items.set(key, value),
    };
  };

  /** A renderer: a fresh loader over `storage`, recording what it fetched, imported and styled. */
  const renderer = (
    served: ReadonlyMap<string, WebAddonFiles>,
    storage: Storage,
    overrides: Partial<WebAddonLoaderOptions> = {},
  ) => {
    const fetched: Array<string> = [];
    const imported: Array<string> = [];
    const styled: Array<string> = [];
    const loader = makeWebAddonLoader({
      id: "work",
      publicKey: keys.publicKey,
      appVersion: VERSION,
      storage: () => storage,
      fetchFiles: async (digest) => {
        fetched.push(digest);
        const files = served.get(digest);
        if (files === undefined) throw new Error("not served");
        return files;
      },
      importModule: async (code) => {
        imported.push(new TextDecoder().decode(code));
        return {};
      },
      install: () => true,
      addStyles: (_id, css) => void styled.push(new TextDecoder().decode(css)),
      hasExtension: () => false,
      reload: () => undefined,
      ...overrides,
    });
    return { loader, fetched, imported, styled };
  };

  it("fetches nothing without a compiled key, or for an add-on this build does not pin", async () => {
    const { advertised, files } = await generation("0.4.0+1");
    const served = new Map([[advertised.manifestSha256, files]]);
    const keyless = renderer(served, memoryStorage(), { publicKey: "" });
    await keyless.loader.load(advertised, VERSION);
    expect(keyless.fetched).toEqual([]);
    const other = renderer(served, memoryStorage());
    await other.loader.load({ ...advertised, id: "example" }, VERSION);
    expect(other.fetched).toEqual([]);
  });

  it("refuses, after a reload, an older signed generation or another build of the same one", async () => {
    const newer = await generation("0.4.0+2");
    const older = await generation("0.4.0+1");
    const sibling = await generation("0.4.0+2", " other");
    const served = new Map(
      [newer, older, sibling].map(({ advertised, files }) => [advertised.manifestSha256, files]),
    );
    const storage = memoryStorage();
    const first = renderer(served, storage);
    await first.loader.load(newer.advertised, VERSION);
    expect(first.loader.loaded()).toBe(newer.advertised.manifestSha256);

    for (const replay of [older, sibling]) {
      const reloaded = renderer(served, storage);
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      await reloaded.loader.load(replay.advertised, VERSION);
      errors.mockRestore();
      expect(reloaded.imported).toEqual([]);
      expect(reloaded.loader.loaded()).toBeNull();
    }
    // A saved floor that cannot be read refuses too.
    storage.setItem(`truhub.addon.floor.v1.work.${VERSION}`, "{not json");
    const damaged = renderer(served, storage);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await damaged.loader.load(newer.advertised, VERSION);
    errors.mockRestore();
    expect(damaged.imported).toEqual([]);
  });

  it("a newer advertisement mid-download aborts the first, which never imports or styles", async () => {
    const first = await generation("0.4.0+1");
    const second = await generation("0.4.0+2");
    let release: () => void = () => undefined;
    const signals: Array<AbortSignal> = [];
    const { loader, imported, styled } = renderer(new Map(), memoryStorage(), {
      fetchFiles: async (digest, signal) => {
        signals.push(signal);
        if (digest === first.advertised.manifestSha256) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return first.files;
        }
        return second.files;
      },
    });
    const loadingFirst = loader.load(first.advertised, VERSION);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    const loadingSecond = loader.load(second.advertised, VERSION);
    expect(signals[0]?.aborted).toBe(true);
    release();
    await Promise.all([loadingFirst, loadingSecond]);
    expect(imported).toEqual([new TextDecoder().decode(second.files.webJs)]);
    expect(styled).toHaveLength(1);
    expect(loader.loaded()).toBe(second.advertised.manifestSha256);
  });

  it("forgets a failed load, so the next advertisement tries again", async () => {
    const { advertised, files } = await generation("0.4.0+1");
    let failNext = true;
    const { loader, fetched } = renderer(new Map(), memoryStorage(), {
      fetchFiles: async (digest) => {
        fetched.push(digest);
        if (failNext) {
          failNext = false;
          throw new Error("offline");
        }
        return files;
      },
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await loader.load(advertised, VERSION);
    errors.mockRestore();
    expect(loader.loaded()).toBeNull();
    await loader.load(advertised, VERSION);
    expect(fetched).toHaveLength(2);
    expect(loader.loaded()).toBe(advertised.manifestSha256);
  });

  it("stops reading a file past its cap, with or without a length", async () => {
    const big = (streamed: boolean) => {
      const bytes = new Uint8Array(64 * 1024 + 1);
      return streamed
        ? new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(bytes.subarray(0, 1024));
                controller.enqueue(bytes.subarray(1024));
                controller.close();
              },
            }),
          )
        : new Response(bytes, { headers: { "content-length": String(bytes.byteLength) } });
    };
    for (const streamed of [false, true]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => big(streamed)),
      );
      try {
        await expect(
          fetchAddonFile("https://server.example/", "a".repeat(64), "manifest.json", {}),
        ).rejects.toThrow(/too large/u);
      } finally {
        vi.unstubAllGlobals();
      }
    }
  });
});
