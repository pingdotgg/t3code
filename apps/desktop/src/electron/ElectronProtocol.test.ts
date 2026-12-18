// oxlint-disable effecttsgo/node-builtin-import -- Act as the Rsbuild middleware with a real ML-DSA key.
import * as NodeCrypto from "node:crypto";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import {
  DESKTOP_FRONTEND_HEADER,
  DESKTOP_FRONTEND_KEY,
  DESKTOP_FRONTEND_PROOF,
  DESKTOP_FRONTEND_WATCH_PATH,
  frontendProof,
} from "@t3tools/shared/devProxy";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderDriverKind } from "@t3tools/contracts";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { beforeEach, vi } from "vite-plus/test";

const { handleMock, netFetchMock, unhandleMock } = vi.hoisted(() => ({
  handleMock: vi.fn(),
  netFetchMock: vi.fn(),
  unhandleMock: vi.fn(),
}));

vi.mock("electron", () => ({
  net: { fetch: netFetchMock },
  protocol: { handle: handleMock, unhandle: unhandleMock },
}));

import * as ElectronProtocol from "./ElectronProtocol.ts";
import * as DesktopCustomFrontend from "../app/DesktopCustomFrontend.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as ElectronDialog from "./ElectronDialog.ts";

const layerProtocol = ElectronProtocol.layer.pipe(Layer.provide(NodeServices.layer));

const frontendLayer = (settings = DesktopAppSettings.layerTest()) =>
  DesktopCustomFrontend.layer.pipe(
    Layer.provideMerge(settings),
    Layer.provideMerge(
      Layer.mock(DesktopWindow.DesktopWindow, { runMainContentsCommand: () => Effect.void }),
    ),
    Layer.provideMerge(
      Layer.mock(ElectronDialog.ElectronDialog, {
        showMessageBox: () => Effect.succeed({ response: 0, checkboxChecked: false }),
      }),
    ),
    Layer.provideMerge(NodeServices.layer),
    Layer.merge(layerProtocol),
  );

describe("ElectronProtocol", () => {
  beforeEach(() => {
    handleMock.mockReset();
    netFetchMock.mockReset();
    unhandleMock.mockReset();
  });

  it.effect("serves the bundled client from disk without a backend", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.writeFileString(`${directory}/index.html`, "<html>app</html>");
      yield* fileSystem.writeFileString(`${directory}/app.js`, "export default 1;");
      let handler: ((request: Request) => Promise<Response>) | undefined;
      handleMock.mockImplementation((_scheme, nextHandler) => {
        handler = nextHandler;
      });
      const protocol = yield* ElectronProtocol.ElectronProtocol;
      yield* protocol.registerDesktopProtocol({
        scheme: "t3code",
        custom: () => undefined,
        assetDirectory: directory,
        clerkFrontendApiHostname: undefined,
      });
      const request = (pathname: string, init?: RequestInit) =>
        Effect.promise(() => handler!(new Request(`t3code://app${pathname}`, init)));

      const page = yield* request("/settings/connections");
      assert.equal(yield* Effect.promise(() => page.text()), "<html>app</html>");
      assert.include(page.headers.get("content-security-policy") ?? "", "default-src 'self'");
      const dottedRoute = yield* request("/environment/thread.with.dots", {
        headers: { accept: "text/html" },
      });
      assert.equal(yield* Effect.promise(() => dottedRoute.text()), "<html>app</html>");

      const script = yield* request("/app.js?v=1");
      assert.equal(yield* Effect.promise(() => script.text()), "export default 1;");
      assert.include(script.headers.get("content-type") ?? "", "javascript");
      assert.equal((yield* request("/federation/provider-plugins.json")).status, 204);

      assert.equal((yield* request("/missing.js")).status, 404);
      assert.equal((yield* request("/%2e%2e%2fsecret.txt")).status, 404);
      assert.equal((yield* request("/%invalid")).status, 400);
      assert.equal((yield* request("/", { method: "POST" })).status, 405);
      assert.equal(netFetchMock.mock.calls.length, 0);
    }).pipe(Effect.provide(Layer.merge(layerProtocol, NodeServices.layer))),
  );

  it.effect("serves only the installed web files on the bundled app origin", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(`${directory}/index.html`, "<html>app</html>");
      const root = `/federation/installed/${"a".repeat(64)}`;
      const entry = `${root}/web/remoteEntry.js`;
      const code = "export default 1;";
      const selection = { format: 1 as const, plugins: [] };
      let handler: (request: Request) => Promise<Response>;
      handleMock.mockImplementation((_scheme, nextHandler) => {
        handler = nextHandler;
      });
      const protocol = yield* ElectronProtocol.ElectronProtocol;
      yield* protocol.registerDesktopProtocol({
        scheme: "t3code",
        custom: () => undefined,
        assetDirectory: directory,
        providers: { selection, webFiles: new Map([[entry, new TextEncoder().encode(code)]]) },
        clerkFrontendApiHostname: undefined,
      });
      const request = (path: string, init?: RequestInit) =>
        Effect.promise(() => handler(new Request(`t3code://app${path}`, init)));
      const catalog = yield* request("/federation/provider-plugins.json");
      assert.equal(catalog.headers.get("cache-control"), "no-store");
      assert.deepStrictEqual(yield* Effect.promise(() => catalog.json()), selection);
      const script = yield* request(entry);
      assert.include(script.headers.get("content-type") ?? "", "javascript");
      assert.equal(yield* Effect.promise(() => script.text()), code);
      assert.equal((yield* request(entry, { method: "HEAD" })).body, null);
      assert.equal((yield* request(`${root}/node/remoteEntry.js`)).status, 404);
      assert.equal(
        (yield* request(`${root}/web/unknown`, { headers: { accept: "text/html" } })).status,
        404,
      );
      assert.equal(netFetchMock.mock.calls.length, 0);
    }).pipe(Effect.provide(Layer.merge(layerProtocol, NodeServices.layer))),
  );

  it.effect("serves a web-only live selection and grants scripts only to its enabled origins", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const other = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(`${directory}/index.html`, "<html>app</html>");
      yield* fs.writeFileString(`${other}/index.html`, "<html>custom</html>");
      const release = (pluginId: string, web: string) => ({
        format: 1 as const,
        pluginId,
        releaseId: "release-1",
        hostApiVersion: "1",
        effectVersion: "4.0.0",
        providers: [
          {
            localId: "fixture",
            driverKind: ProviderDriverKind.make(pluginId.replace("/", "")),
            driverOrder: 100,
          },
        ],
        artifacts: {
          node: {
            entry: "https://node.example.test/private/mf-manifest.json",
            expose: "./provider",
          },
          web: { entry: web, expose: "./provider" },
        },
      });
      const live = "https://cdn.example.test:8443/release-1/web/mf-manifest.json";
      const selection = {
        format: 1 as const,
        plugins: [
          { enabled: true, release: release("t3/live", live) },
          {
            enabled: false,
            release: release("t3/disabled", "https://disabled.example.test/mf-manifest.json"),
          },
        ],
      };
      let handler: (request: Request) => Promise<Response>;
      handleMock.mockImplementation((_scheme, nextHandler) => {
        handler = nextHandler;
      });
      let custom: { readonly assetDirectory: string } | undefined;
      yield* (yield* ElectronProtocol.ElectronProtocol).registerDesktopProtocol({
        scheme: "t3code",
        custom: () => custom,
        assetDirectory: directory,
        providers: { selection, webFiles: new Map() },
        clerkFrontendApiHostname: undefined,
      });
      const request = (path: string) =>
        Effect.promise(() => handler(new Request(`t3code://app${path}`)));
      const scriptSources = (response: Response): ReadonlyArray<string> =>
        response.headers
          .get("content-security-policy")
          ?.split("; ")
          .find((directive) => directive.startsWith("script-src "))
          ?.split(" ")
          .slice(1) ?? [];

      const response = yield* request("/federation/provider-plugins.json");
      const catalog = yield* Effect.promise(() => response.text());
      assert.notInclude(catalog, "node.example.test");
      assert.deepStrictEqual(JSON.parse(catalog), {
        format: 2,
        plugins: selection.plugins.map(({ enabled, release: { artifacts, ...rest } }) => ({
          enabled,
          release: { ...rest, artifacts: { web: artifacts.web } },
        })),
      });
      const stock = scriptSources(yield* request("/"));
      assert.include(stock, "https://cdn.example.test:8443");
      assert.notInclude(stock, "https://disabled.example.test");
      assert.notInclude(stock, "https://node.example.test");
      assert.notInclude(stock, "https:");

      custom = { assetDirectory: other };
      const customized = scriptSources(yield* request("/"));
      assert.notInclude(customized, "https://cdn.example.test:8443");
    }).pipe(Effect.provide(Layer.merge(layerProtocol, NodeServices.layer))),
  );

  it.effect("recovers during a missing build even if clearing the saved preference fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const custom = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      yield* fs.writeFileString(`${directory}/index.html`, "bundled");
      yield* fs.writeFileString(`${custom}/index.html`, "custom");
      const settings = Layer.mock(DesktopAppSettings.DesktopAppSettings, {
        get: Effect.succeed({
          ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
          customFrontend: { directory: custom },
        }),
        setCustomFrontend: () =>
          Effect.fail(
            new DesktopAppSettings.DesktopSettingsWriteError({
              operation: "replace-settings-file",
              path: directory,
              cause: new Error("read-only"),
            }),
          ),
      });
      yield* Effect.gen(function* () {
        const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
        yield* frontend.start;
        let handler: ((request: Request) => Promise<Response>) | undefined;
        handleMock.mockImplementation((_scheme, next) => {
          handler = next;
        });
        yield* (yield* ElectronProtocol.ElectronProtocol).registerDesktopProtocol({
          scheme: "t3code",
          assetDirectory: directory,
          custom: frontend.current,
          clerkFrontendApiHostname: undefined,
        });
        const document = () =>
          Effect.promise(() =>
            handler!(
              new Request("t3code://app/", {
                headers: { accept: "text/html" },
              }),
            ).then((response) => response.text()),
          );
        assert.equal(yield* document(), "custom");
        assert.isString(yield* frontend.choose({ directory }, () => Effect.succeed(true)));
        assert.equal(yield* document(), "custom");
        yield* fs.remove(`${custom}/index.html`);
        assert.include(yield* document(), "Use bundled frontend");
        const missing = yield* Effect.promise(() =>
          handler!(new Request("t3code://app/missing.js")),
        );
        assert.equal(missing.status, 404);
        yield* frontend.restore;
        assert.equal(yield* document(), "bundled");
      }).pipe(Effect.provide(frontendLayer(settings)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "restores only a trusted server, verifies its assets and reconnects to the same checkout",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped();
        yield* fs.writeFileString(`${directory}/index.html`, "bundled");
        let handler: ((request: Request) => Promise<Response>) | undefined;
        handleMock.mockImplementation((_scheme, nextHandler) => {
          handler = nextHandler;
        });
        const protocol = yield* ElectronProtocol.ElectronProtocol;
        const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* protocol.registerDesktopProtocol({
          scheme: "t3code",
          custom: frontend.current,
          assetDirectory: directory,
          clerkFrontendApiHostname: undefined,
        });
        const request = (path: string) =>
          Effect.promise(() => handler!(new Request(`t3code://app${path}`)));
        let changed = yield* Deferred.make<void>();
        yield* frontend.onChange(() => Deferred.doneUnsafe(changed, Effect.void));
        const select = (server: string) => frontend.choose({ server }, () => Effect.succeed(true));
        for (const origin of [
          "http://127.0.0.1:5733@example.com:5733/",
          "https://example.com:5733/",
          "http://localhost:65536",
          "http://0.0.0.0:5733",
          "http://192.168.1.2:5733/api",
          "http://dev.example.ts.net/?query",
          "file:///tmp/frontend",
        ]) {
          assert.isString(yield* select(origin));
        }
        assert.equal(netFetchMock.mock.calls.length, 0);

        let stream = new TransformStream<Uint8Array, Uint8Array>();
        const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ml-dsa-44");
        const pin = publicKey.export({ format: "der", type: "spki" }).toString("base64url");
        let instance = "dev";
        netFetchMock.mockImplementation((url: string, init: RequestInit) => {
          const challenge = new Headers(init.headers).get(DESKTOP_FRONTEND_HEADER)!;
          const headers = new Headers({
            [DESKTOP_FRONTEND_HEADER]: instance,
            [DESKTOP_FRONTEND_KEY]: pin,
          });
          const path = new URL(url).pathname;
          const watch = path === DESKTOP_FRONTEND_WATCH_PATH;
          const body = "verified";
          const digest = NodeCrypto.createHash("sha256").update(body).digest("hex");
          const proof = watch
            ? frontendProof(challenge, instance)
            : frontendProof(challenge, instance, path, 200, "text/plain;charset=UTF-8", digest);
          headers.set(
            DESKTOP_FRONTEND_PROOF,
            NodeCrypto.sign(null, proof, privateKey).toString("base64url"),
          );
          if (watch) {
            const valid = url.startsWith("https://dev.example.ts.net/");
            return Promise.resolve(new Response(valid ? stream.readable : "other", { headers }));
          }
          return Promise.resolve(new Response(path === "/app.js" ? "tampered" : body, { headers }));
        });
        for (const server of [
          "http://192.168.1.2:5733",
          "http://100.100.2.3:5733",
          "http://localhost:5733",
        ]) {
          yield* settings.setCustomFrontend({ server, publicKey: "different key" });
          yield* frontend.start;
          assert.isUndefined(frontend.current());
        }
        assert.equal(netFetchMock.mock.calls.length, 3);

        const server = "https://dev.example.ts.net";
        yield* settings.setCustomFrontend({ server, publicKey: pin });
        yield* frontend.start;
        assert.isDefined(frontend.current());
        yield* frontend.choose({ server: "http://192.168.1.2:5733" }, () => Effect.succeed(false));
        assert.deepEqual((yield* settings.get).customFrontend, { server, publicKey: pin });
        const entry = yield* request("/index.js");
        assert.equal(yield* Effect.promise(() => entry.text()), "verified");
        assert.equal((yield* request("/api/health")).status, 404);
        assert.equal((yield* request("/app.js")).status, 503);
        assert.equal(netFetchMock.mock.calls.at(-1)?.[1].redirect, "error");

        // A dev server restart: the same checkout key answers with a new instance.
        const closed = stream.writable;
        stream = new TransformStream<Uint8Array, Uint8Array>();
        instance = "dev-2";
        changed = yield* Deferred.make<void>();
        yield* Effect.promise(() => closed.close());
        yield* Deferred.await(changed);
        assert.deepEqual((yield* settings.get).customFrontend, { server, publicKey: pin });
        const reloaded = yield* request("/index.js");
        assert.equal(yield* Effect.promise(() => reloaded.text()), "verified");
      }).pipe(Effect.provide(frontendLayer())),
  );

  it.effect("proxies the stable renderer origin to the current app server", () =>
    Effect.gen(function* () {
      let handler: ((request: Request) => Promise<Response>) | undefined;
      handleMock.mockImplementation((_scheme, nextHandler) => {
        handler = nextHandler;
      });
      netFetchMock.mockResolvedValue(new Response("ok"));

      yield* Effect.scoped(
        Effect.gen(function* () {
          const protocol = yield* ElectronProtocol.ElectronProtocol;
          yield* protocol.registerDesktopProtocol({
            scheme: "t3code-dev",
            custom: () => undefined,
            targetOrigin: new URL("http://127.0.0.1:3773/"),
            clerkFrontendApiHostname: "clerk.t3.codes",
          });
          assert.isDefined(handler);

          const response = yield* Effect.promise(() =>
            handler!(
              new Request("t3code-dev://app/api/health?verbose=1", {
                headers: {
                  accept: "application/json",
                  origin: "t3code-dev://app",
                  referer: "t3code-dev://app/",
                  "sec-fetch-site": "same-origin",
                },
              }),
            ),
          );
          assert.equal(yield* Effect.promise(() => response.text()), "ok");
          assert.include(
            response.headers.get("content-security-policy") ?? "",
            "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://clerk.t3.codes https://challenges.cloudflare.com",
          );
          assert.include(
            response.headers.get("content-security-policy") ?? "",
            "connect-src 'self' blob: http: https: ws: wss:",
          );
          assert.include(
            response.headers.get("content-security-policy") ?? "",
            "img-src 'self' t3code-dev: blob: data: http: https:",
          );
          assert.include(
            response.headers.get("content-security-policy") ?? "",
            "font-src 'self' t3code-dev: data:",
          );
        }),
      );

      assert.deepEqual(
        handleMock.mock.calls.map((call) => call[0]),
        ["t3code-dev"],
      );
      assert.equal(netFetchMock.mock.calls[0]?.[0], "http://127.0.0.1:3773/api/health?verbose=1");
      const forwardedHeaders = new Headers(netFetchMock.mock.calls[0]?.[1]?.headers);
      assert.equal(forwardedHeaders.get("accept"), "application/json");
      assert.isNull(forwardedHeaders.get("origin"));
      assert.isNull(forwardedHeaders.get("referer"));
      assert.isNull(forwardedHeaders.get("sec-fetch-site"));
      assert.deepEqual(unhandleMock.mock.calls, [["t3code-dev"]]);
    }).pipe(Effect.provide(layerProtocol)),
  );
});
