import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

const { handleMock } = vi.hoisted(() => ({ handleMock: vi.fn() }));

vi.mock("electron", () => ({
  net: { fetch: vi.fn() },
  protocol: { handle: handleMock, unhandle: vi.fn() },
}));

import * as ElectronProtocol from "./ElectronProtocol.ts";

const layerProtocol = ElectronProtocol.layer.pipe(Layer.provide(NodeServices.layer));

describe("desktop plugin modules", () => {
  it.effect("serves a posted plugin module from the app origin under the strict CSP", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.writeFileString(`${directory}/index.html`, "<html>app</html>");
      let handler: ((request: Request) => Promise<Response>) | undefined;
      handleMock.mockImplementation((_scheme, nextHandler) => {
        handler = nextHandler;
      });
      const protocol = yield* ElectronProtocol.ElectronProtocol;
      yield* protocol.registerDesktopProtocol({
        scheme: "refresh",
        assetDirectory: directory,
        clerkFrontendApiHostname: undefined,
      });
      const request = (pathname: string, init?: RequestInit) =>
        Effect.promise(() => handler!(new Request(`refresh://app${pathname}`, init)));

      const source = "export const slots = {};";
      const posted = yield* request("/__refresh/plugin-modules", { method: "POST", body: source });
      assert.equal(posted.status, 201);
      const modulePath = yield* Effect.promise(() => posted.text());
      assert.match(modulePath, /^\/__refresh\/plugin-modules\/[0-9a-f]{64}\.js$/);

      const served = yield* request(modulePath);
      assert.equal(yield* Effect.promise(() => served.text()), source);
      assert.include(served.headers.get("content-type") ?? "", "javascript");
      const policy = served.headers.get("content-security-policy") ?? "";
      assert.include(policy, "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'");
      assert.notInclude(
        policy.split(";").find((part) => part.includes("script-src")) ?? "",
        "blob:",
      );

      assert.equal((yield* request(`/__refresh/plugin-modules/${"0".repeat(64)}.js`)).status, 404);
      assert.equal((yield* request(modulePath, { method: "POST" })).status, 404);
    }).pipe(Effect.provide(Layer.merge(layerProtocol, NodeServices.layer))),
  );
});
