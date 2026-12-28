import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { studioApp } from "@t3tools/contracts/studio";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as NodeVM from "node:vm";

import * as ServerConfig from "../config.ts";
import { StudioBundles } from "./StudioBundles.ts";
import { layerStudioAppRoute, layerStudioPackRoute, layerStudioRelayRoute } from "./StudioHttp.ts";
import * as StudioPacks from "./StudioPacks.ts";
import {
  rewriteStudioIndexHtml,
  STUDIO_APP_STORAGE_MAX_CHARS,
  STUDIO_RELAY_PATH,
  STUDIO_RELAY_SCRIPT,
} from "./studioRelay.ts";

const APP = studioApp("photocraft");
const BASE = `https://hub.test/api/studio/apps/${APP.id}/${APP.version}`;

/** Serves the routes over a temp build directory standing in for an installed version. */
const serveBuild = Effect.fn("test.serveStudioBuild")(function* (
  files: Readonly<Record<string, string>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const buildDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-studio-http-test-" });
  for (const [name, content] of Object.entries(files)) {
    yield* fs.makeDirectory(path.dirname(path.join(buildDir, name)), { recursive: true });
    yield* fs.writeFileString(path.join(buildDir, name), content);
  }
  const bundles = StudioBundles.of({
    install: () => Effect.void,
    isInstalled: () => Effect.succeed(true),
    prepare: () => Effect.die("unused"),
    enabled: Effect.succeed(true),
    resolveFile: ({ appId, version, relativePath }) =>
      Effect.succeed(
        appId === APP.id && version === APP.version && relativePath in files
          ? path.join(buildDir, relativePath)
          : undefined,
      ),
  });
  const { handler } = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        Layer.mergeAll(layerStudioRelayRoute, layerStudioAppRoute).pipe(
          Layer.provideMerge(Layer.succeed(StudioBundles, bundles)),
          Layer.provideMerge(NodeHttpPlatform.layer),
          Layer.provideMerge(NodeServices.layer),
        ),
        { disableLogger: true },
      ),
    ),
    ({ dispose }) => Effect.promise(() => dispose()),
  );
  return (url: string) => Effect.promise(() => handler(new Request(url)));
});

/** Serves the pack route from a real pack store whose state holds one installed pack. */
const servePack = Effect.fn("test.serveStudioPack")(function* (name: string, content: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = Context.get(
    yield* Layer.build(ServerConfig.layerTest(process.cwd(), { prefix: "t3-studio-pack-test-" })),
    ServerConfig.ServerConfig,
  );
  const packDir = path.join(config.stateDir, "studio", "packs", "tiny-font", "1.0");
  yield* fs.makeDirectory(packDir, { recursive: true });
  yield* fs.writeFileString(path.join(packDir, name), content);
  yield* fs.writeFileString(path.join(packDir, ".studio-installed"), "0".repeat(64));
  const { handler } = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        layerStudioPackRoute.pipe(
          Layer.provideMerge(StudioPacks.layer),
          Layer.provideMerge(Layer.succeed(ServerConfig.ServerConfig, config)),
          // The route never downloads: any request to the mirror is a failure.
          Layer.provideMerge(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.succeed(
                  HttpClientResponse.fromWeb(request, new Response(null, { status: 500 })),
                ),
              ),
            ),
          ),
          Layer.provideMerge(Layer.succeed(HostProcess.Environment, {})),
          Layer.provideMerge(NodeHttpPlatform.layer),
          Layer.provideMerge(NodeServices.layer),
        ),
        { disableLogger: true },
      ),
    ),
    ({ dispose }) => Effect.promise(() => dispose()),
  );
  return (url: string) => Effect.promise(() => handler(new Request(url)));
});

const SANDBOX = "sandbox allow-scripts allow-downloads allow-popups allow-forms";

const indexHtml = `<html><body><canvas id="${APP.id}_canvas"></canvas><script type="module" src="app.js"></script></body></html>`;

it.layer(NodeServices.layer)("Studio HTTP routes", (it) => {
  it.effect("serves the index page sandboxed, with the relay installed", () =>
    Effect.gen(function* () {
      const get = yield* serveBuild({ "index.html": indexHtml });

      for (const url of [`${BASE}/`, `${BASE}/index.html`]) {
        const response = yield* get(url);
        expect(response.status).toBe(200);
        expect(response.headers.get("content-security-policy")).toBe(
          "sandbox allow-scripts allow-downloads allow-popups allow-forms",
        );
        expect(response.headers.get("access-control-allow-origin")).toBe("*");
        expect(response.headers.get("cache-control")).toBe("no-cache");
        expect(yield* Effect.promise(() => response.text())).toBe(
          `<html><body><canvas id="${APP.id}_canvas" data-host="page"></canvas>` +
            `<script type="module" src="app.js"></script>` +
            `<script src="${STUDIO_RELAY_PATH}" data-app="${APP.id}"></script></body></html>`,
        );
      }
    }),
  );

  it.effect("sandboxes every HTML file, not only the index", () =>
    Effect.gen(function* () {
      const get = yield* serveBuild({ "docs/help.html": "<p>help</p>" });

      const response = yield* get(`${BASE}/docs/help.html`);

      expect(response.status).toBe(200);
      expect(response.headers.get("content-security-policy")).toMatch(/^sandbox /);
      expect(yield* Effect.promise(() => response.text())).toBe("<p>help</p>");
    }),
  );

  it.effect("sandboxes the index page whatever its case, with the relay installed", () =>
    Effect.gen(function* () {
      // A case-insensitive file system resolves INDEX.HTML to the index page.
      const get = yield* serveBuild({ "INDEX.HTML": indexHtml });

      const response = yield* get(`${BASE}/INDEX.HTML`);

      expect(response.status).toBe(200);
      expect(response.headers.get("content-security-policy")).toBe(SANDBOX);
      expect(yield* Effect.promise(() => response.text())).toContain(STUDIO_RELAY_PATH);
    }),
  );

  it.effect.each([
    { name: "an SVG", file: "art/logo.svg" },
    { name: "a script", file: "app.js" },
    { name: "a wasm module", file: "app.wasm" },
    { name: "an XHTML page", file: "docs/page.xhtml" },
  ])("sandboxes $name too", (testCase) =>
    Effect.gen(function* () {
      const get = yield* serveBuild({ [testCase.file]: '<svg onload="alert(1)"/>' });

      const response = yield* get(`${BASE}/${testCase.file}`);

      expect(response.status).toBe(200);
      expect(response.headers.get("content-security-policy")).toBe(SANDBOX);
    }),
  );

  it.effect("serves assets as immutable with a wasm type", () =>
    Effect.gen(function* () {
      const get = yield* serveBuild({ "assets/app.wasm": "wasm" });

      const response = yield* get(`${BASE}/assets/app.wasm`);

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/wasm");
      expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
    }),
  );

  it.effect.each([
    { name: "an unknown app", path: `/api/studio/apps/nope/${APP.version}/index.html` },
    { name: "another version", path: `/api/studio/apps/${APP.id}/0.0.1/index.html` },
    { name: "a file the build lacks", path: `/api/studio/apps/${APP.id}/${APP.version}/x.js` },
  ])("answers 404 for $name", (testCase) =>
    Effect.gen(function* () {
      const get = yield* serveBuild({ "index.html": indexHtml });

      const response = yield* get(`https://hub.test${testCase.path}`);

      expect(response.status).toBe(404);
      expect(response.headers.get("content-security-policy")).toBe(SANDBOX);
    }),
  );

  it.effect("answers 404 for a path with a malformed escape", () =>
    Effect.gen(function* () {
      const get = yield* serveBuild({ "index.html": indexHtml });

      expect((yield* get(`${BASE}/%E0%A4%A`)).status).toBe(404);
    }),
  );

  it.effect("answers 404 for an index page without the app's canvas", () =>
    Effect.gen(function* () {
      const get = yield* serveBuild({ "index.html": "<html><body></body></html>" });

      expect((yield* get(`${BASE}/index.html`)).status).toBe(404);
    }),
  );

  it.effect("serves the relay script", () =>
    Effect.gen(function* () {
      const get = yield* serveBuild({});

      const response = yield* get(`https://hub.test${STUDIO_RELAY_PATH}`);

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toMatch(/^text\/javascript/);
      expect(yield* Effect.promise(() => response.text())).toContain("studio:response");
    }),
  );

  it("relay says hello first, and every message it posts carries the frame's nonce", () => {
    const posted: Array<{ readonly message: { readonly type: string; readonly nonce?: unknown } }> =
      [];
    const canvas = new EventTarget();
    const parent = {
      postMessage: (message: { type: string }, target: string) => {
        expect(target).toBe("https://hub.test");
        posted.push({ message });
      },
    };
    const run = (hash: string) => {
      posted.length = 0;
      NodeVM.runInNewContext(STUDIO_RELAY_SCRIPT, {
        document: {
          currentScript: { dataset: { app: APP.id } },
          getElementById: (id: string) => (id === `${APP.id}_canvas` ? canvas : null),
        },
        location: { search: "?hub=https%3A%2F%2Fhub.test", hash },
        window: { parent, addEventListener: () => {} },
        setInterval: () => 0,
        clearInterval: () => {},
        setTimeout: () => 0,
        clearTimeout: () => {},
        URLSearchParams,
        CustomEvent,
        ArrayBuffer,
        Promise,
        String,
      });
    };

    run("#studio-nonce=abc123");
    canvas.dispatchEvent(new CustomEvent(`${APP.id}:ready`, { detail: {} }));
    expect(posted.map((entry) => entry.message)).toEqual([
      { type: "studio:hello", nonce: "abc123" },
      { type: "studio:ready", detail: {}, nonce: "abc123" },
    ]);

    // A page loaded without the Hub's nonce stays silent.
    run("");
    expect(posted).toHaveLength(0);
  });

  it("the app's start-up module waits for the stored preferences", () => {
    const html = `<html><body><canvas id="${APP.id}_canvas"></canvas><script type="module">import init from './app.js';</script></body></html>`;
    expect(rewriteStudioIndexHtml(html, APP.id)).toContain(
      `<script type="module">await window.__studioStorageReady;import init from './app.js';</script>`,
    );
  });

  it("relay gives the app the Hub's stored items as localStorage and sends its changes back", async () => {
    const posted: Array<{ readonly type: string; readonly detail?: unknown }> = [];
    const timers: Array<() => void> = [];
    const listeners: Array<(event: { source: unknown; origin: string; data: unknown }) => void> =
      [];
    const parent = { postMessage: (message: { type: string }) => posted.push(message) };
    const win: Record<string, unknown> = {
      parent,
      addEventListener: (_type: string, listener: (typeof listeners)[number]) =>
        listeners.push(listener),
    };
    const runTimers = () => timers.splice(0).forEach((run) => run());
    const start = () => {
      posted.length = 0;
      listeners.length = 0;
      timers.length = 0;
      delete win.localStorage;
      NodeVM.runInNewContext(STUDIO_RELAY_SCRIPT, {
        document: {
          currentScript: { dataset: { app: APP.id } },
          getElementById: () => new EventTarget(),
        },
        location: { search: "?hub=https%3A%2F%2Fhub.test", hash: "#studio-nonce=n1" },
        window: win,
        setInterval: () => 0,
        clearInterval: () => {},
        setTimeout: (run: () => void) => timers.push(run),
        clearTimeout: () => {},
        URLSearchParams,
        CustomEvent,
        DOMException,
        ArrayBuffer,
        Promise,
        String,
      });
    };
    const fromHub = (data: unknown) =>
      listeners.forEach((listener) =>
        listener({ source: parent, origin: "https://hub.test", data }),
      );

    start();
    fromHub({ type: "studio:storage", detail: { items: { theme: "dark", skip: 1 } } });
    await win.__studioStorageReady;
    const storage = win.localStorage as Storage;
    expect(storage.getItem("theme")).toBe("dark");
    expect(storage.getItem("skip")).toBeNull();

    storage.setItem("zoom", "2");
    storage.removeItem("theme");
    expect(() => storage.setItem("big", "x".repeat(STUDIO_APP_STORAGE_MAX_CHARS))).toThrow(
      /256 KB/,
    );
    runTimers();
    expect(posted.filter((message) => message.type === "studio:storage-set")).toEqual([
      { type: "studio:storage-set", detail: { items: { zoom: "2" } }, nonce: "n1" },
    ]);

    // No items in time: the app starts without storage and reports that itself.
    start();
    runTimers();
    await win.__studioStorageReady;
    expect(win.localStorage).toBeUndefined();
  });

  it.effect("serves an installed pack file sandboxed, cross-origin and immutable", () =>
    Effect.gen(function* () {
      const get = yield* servePack("tiny-font.sf2", "RIFF");
      const base = "https://hub.test/api/studio/packs/tiny-font/1.0";

      const response = yield* get(`${base}/tiny-font.sf2`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-security-policy")).toBe(SANDBOX);
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(yield* Effect.promise(() => response.text())).toBe("RIFF");

      for (const missing of [
        `${base}/other.sf2`,
        `${base}/nested/tiny-font.sf2`,
        "https://hub.test/api/studio/packs/tiny-font/0.9/tiny-font.sf2",
      ]) {
        const notFound = yield* get(missing);
        expect(notFound.status).toBe(404);
        expect(notFound.headers.get("content-security-policy")).toBe(SANDBOX);
      }
    }),
  );
});
