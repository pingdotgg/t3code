// oxlint-disable effecttsgo/node-builtin-import -- the icon host is a plain node:http server the fetcher reaches over a real socket
import * as NodeHttp from "node:http";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient } from "effect/http";

import * as McpServerIcons from "./McpServerIcons.ts";
import { faviconOrigins, firstFavicon, redirectAllowed } from "./McpServerIcons.ts";

it("looks for a favicon at the server's own address, then its registrable domain", () => {
  assert.deepStrictEqual(faviconOrigins(new URL("https://mcp.axiom.co/mcp")), [
    "https://mcp.axiom.co",
    "https://axiom.co",
  ]);
  // Never a public suffix such as co.uk.
  assert.deepStrictEqual(faviconOrigins(new URL("https://mcp.example.co.uk/mcp")), [
    "https://mcp.example.co.uk",
    "https://example.co.uk",
  ]);
  assert.deepStrictEqual(faviconOrigins(new URL("https://example.com:8443/mcp")), [
    "https://example.com:8443",
    "https://example.com",
  ]);
  // A local server's own port, not whatever listens on port 80.
  assert.deepStrictEqual(faviconOrigins(new URL("http://localhost:3000/mcp")), [
    "http://localhost:3000",
  ]);
  assert.deepStrictEqual(faviconOrigins(new URL("http://app.localhost:3000/mcp")), [
    "http://app.localhost:3000",
  ]);
  // A hosting platform's shared domain belongs to none of its customers.
  assert.deepStrictEqual(faviconOrigins(new URL("https://my-mcp.vercel.app/mcp")), [
    "https://my-mcp.vercel.app",
  ]);
  assert.deepStrictEqual(faviconOrigins(new URL("https://api.my-mcp.vercel.app/mcp")), [
    "https://api.my-mcp.vercel.app",
    "https://my-mcp.vercel.app",
  ]);
});

const HOST = "https://mcp.example.com";
const DOMAIN = "https://example.com";

it.effect("tries the server's own PNG favicons before its domain's", () =>
  Effect.gen(function* () {
    const asked: Array<string> = [];
    const icon = yield* firstFavicon([HOST, DOMAIN], (url) => {
      asked.push(url);
      return Effect.succeed(
        url === `${HOST}/favicon.png` || url.startsWith(DOMAIN) ? url : undefined,
      );
    });
    assert.strictEqual(icon, `${HOST}/favicon.png`);
    assert.deepStrictEqual(asked, [`${HOST}/favicon.ico`, `${HOST}/favicon.png`]);
  }),
);

it.effect("leaves the domain's favicon time when the server's own probes stall", () =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(
      firstFavicon([HOST, DOMAIN], (url) =>
        url === `${HOST}/favicon.png`
          ? Effect.never
          : Effect.succeed(url === `${DOMAIN}/favicon.ico` ? url : undefined),
      ),
    );
    yield* Effect.yieldNow;
    yield* TestClock.adjust("2 seconds");
    assert.strictEqual(yield* Fiber.join(fiber), `${DOMAIN}/favicon.ico`);
  }),
);

it("follows a redirect only within the same origin", () => {
  const local = new URL("http://127.0.0.1:3000/favicon.ico");
  assert.isTrue(redirectAllowed(local, new URL("http://127.0.0.1:3000/static/icon.png")));
  assert.isFalse(redirectAllowed(local, new URL("http://127.0.0.1:8080/admin")));
  const remote = new URL("https://mcp.example.com/favicon.ico");
  assert.isTrue(redirectAllowed(remote, new URL("https://mcp.example.com/static/icon.png")));
  // Another site's name could resolve to a private address.
  assert.isFalse(redirectAllowed(remote, new URL("https://cdn.example.net/icon.png")));
  assert.isFalse(redirectAllowed(remote, new URL("https://127.0.0.1/admin")));
});

const PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/** An MCP server that advertises its icon only to a signed-in client, and serves a favicon. */
const iconServer = (faviconPath = "/favicon.ico") =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ readonly url: string; readonly close: () => void }>((resolve) => {
          const server = NodeHttp.createServer((request, response) => {
            let body = "";
            request.on("data", (chunk) => (body += chunk));
            request.on("end", () => {
              if (request.url === faviconPath) {
                const type = faviconPath.endsWith(".png") ? "image/png" : "image/x-icon";
                response.writeHead(200, { "content-type": type });
                return response.end("icon");
              }
              if (request.headers.authorization !== "Bearer t3-token") {
                response.writeHead(401);
                return response.end();
              }
              if (request.method !== "POST") {
                response.writeHead(405);
                return response.end();
              }
              const message = JSON.parse(body) as { id?: number; method: string };
              if (message.id === undefined) {
                response.writeHead(202);
                return response.end();
              }
              response.writeHead(200, { "content-type": "application/json" });
              response.end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: message.id,
                  result: {
                    protocolVersion: "2025-11-25",
                    capabilities: {},
                    serverInfo: { name: "notes", version: "1", icons: [{ src: PIXEL }] },
                  },
                }),
              );
            });
          });
          server.listen(0, "127.0.0.1", () => {
            const { port } = server.address() as { port: number };
            resolve({ url: `http://127.0.0.1:${port}/mcp`, close: () => server.close() });
          });
        }),
    ),
    (server) => Effect.sync(server.close),
  );

it.effect("asks a signed-in server for its advertised icon, and falls back to its favicon", () =>
  Effect.gen(function* () {
    const { url } = yield* iconServer();
    const icons = yield* McpServerIcons.McpServerIcons;
    assert.strictEqual(yield* icons.iconFor(url, { authorization: "Bearer t3-token" }), PIXEL);
    assert.strictEqual(
      yield* icons.iconFor(url),
      `data:image/x-icon;base64,${Buffer.from("icon").toString("base64")}`,
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(McpServerIcons.layer.pipe(Layer.provide(FetchHttpClient.layer))),
  ),
);

it.effect("falls back to a PNG favicon when the server has no favicon.ico", () =>
  Effect.gen(function* () {
    const { url } = yield* iconServer("/apple-touch-icon.png");
    const icons = yield* McpServerIcons.McpServerIcons;
    assert.strictEqual(
      yield* icons.iconFor(url),
      `data:image/png;base64,${Buffer.from("icon").toString("base64")}`,
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(McpServerIcons.layer.pipe(Layer.provide(FetchHttpClient.layer))),
  ),
);
