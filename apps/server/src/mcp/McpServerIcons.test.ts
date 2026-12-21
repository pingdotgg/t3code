// oxlint-disable effecttsgo/node-builtin-import -- the icon host is a plain node:http server the fetcher reaches over a real socket
import * as NodeHttp from "node:http";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient } from "effect/http";

import * as McpServerIcons from "./McpServerIcons.ts";
import { faviconCandidates, redirectAllowed } from "./McpServerIcons.ts";

it("looks for a favicon at the server's own address, then its registrable domain", () => {
  assert.deepStrictEqual(faviconCandidates(new URL("https://mcp.axiom.co/mcp")), [
    "https://mcp.axiom.co/favicon.ico",
    "https://axiom.co/favicon.ico",
  ]);
  // Never a public suffix such as co.uk.
  assert.deepStrictEqual(faviconCandidates(new URL("https://mcp.example.co.uk/mcp")), [
    "https://mcp.example.co.uk/favicon.ico",
    "https://example.co.uk/favicon.ico",
  ]);
  assert.deepStrictEqual(faviconCandidates(new URL("https://example.com:8443/mcp")), [
    "https://example.com:8443/favicon.ico",
    "https://example.com/favicon.ico",
  ]);
  // A local server's own port, not whatever listens on port 80.
  assert.deepStrictEqual(faviconCandidates(new URL("http://localhost:3000/mcp")), [
    "http://localhost:3000/favicon.ico",
  ]);
  assert.deepStrictEqual(faviconCandidates(new URL("http://app.localhost:3000/mcp")), [
    "http://app.localhost:3000/favicon.ico",
  ]);
  // A hosting platform's shared domain belongs to none of its customers.
  assert.deepStrictEqual(faviconCandidates(new URL("https://my-mcp.vercel.app/mcp")), [
    "https://my-mcp.vercel.app/favicon.ico",
  ]);
  assert.deepStrictEqual(faviconCandidates(new URL("https://api.my-mcp.vercel.app/mcp")), [
    "https://api.my-mcp.vercel.app/favicon.ico",
    "https://my-mcp.vercel.app/favicon.ico",
  ]);
});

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

const OVERSIZED_DATA_URL = `data:image/png;base64,${"A".repeat(24 * 1024 * 2)}`;

/** An MCP server that advertises its icon only to a signed-in client, and serves a favicon. */
const iconServer = (options?: {
  readonly icons?: ReadonlyArray<{ readonly src: string }>;
  readonly favicon?: boolean;
}) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ readonly url: string; readonly close: () => void }>((resolve) => {
          const pending = new Set<NodeHttp.ServerResponse>();
          const server = NodeHttp.createServer((request, response) => {
            let body = "";
            request.on("data", (chunk) => (body += chunk));
            request.on("end", () => {
              if (request.url === "/favicon.ico") {
                if (options?.favicon === false) {
                  response.writeHead(404);
                  return response.end();
                }
                response.writeHead(200, { "content-type": "image/x-icon" });
                return response.end("ico");
              }
              if (request.headers.authorization !== "Bearer t3-token") {
                response.writeHead(401);
                return response.end();
              }
              if (request.url === "/slow.png") {
                pending.add(response);
                request.on("close", () => pending.delete(response));
                return;
              }
              if (request.url === "/page.html") {
                response.writeHead(200, { "content-type": "text/html" });
                return response.end("<html></html>");
              }
              if (request.url === "/huge.png") {
                response.writeHead(200, { "content-type": "image/png" });
                return response.end(Buffer.alloc(24 * 1024 + 1, 1));
              }
              if (request.url === "/logo.png") {
                response.writeHead(200, { "content-type": "image/png" });
                return response.end("logo");
              }
              if (request.url === "/missing.png") {
                response.writeHead(404);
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
                    serverInfo: {
                      name: "notes",
                      version: "1",
                      icons: options?.icons ?? [{ src: PIXEL }],
                    },
                  },
                }),
              );
            });
          });
          server.listen(0, "127.0.0.1", () => {
            const { port } = server.address() as { port: number };
            resolve({
              url: `http://127.0.0.1:${port}/mcp`,
              close: () => {
                for (const response of pending) response.destroy();
                server.close();
              },
            });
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
      `data:image/x-icon;base64,${Buffer.from("ico").toString("base64")}`,
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(McpServerIcons.layer.pipe(Layer.provide(FetchHttpClient.layer))),
  ),
);

it.effect("tries later advertised icons when earlier entries cannot be used", () =>
  Effect.gen(function* () {
    const inline = yield* iconServer({
      icons: [{ src: "https://cdn.other.example/logo.png" }, { src: PIXEL }],
      favicon: false,
    });
    const sameOrigin = yield* iconServer({
      icons: [
        { src: OVERSIZED_DATA_URL },
        { src: "/missing.png" },
        { src: "/page.html" },
        { src: "/huge.png" },
        { src: "/logo.png" },
      ],
    });
    const icons = yield* McpServerIcons.McpServerIcons;
    assert.strictEqual(
      yield* icons.iconFor(inline.url, { authorization: "Bearer t3-token" }),
      PIXEL,
    );
    assert.strictEqual(
      yield* icons.iconFor(sameOrigin.url, { authorization: "Bearer t3-token" }),
      `data:image/png;base64,${Buffer.from("logo").toString("base64")}`,
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(McpServerIcons.layer.pipe(Layer.provide(FetchHttpClient.layer))),
  ),
);

it.effect("stops after the advertised icon cap and falls back to the favicon", () =>
  Effect.gen(function* () {
    const server = yield* iconServer({
      icons: [
        { src: "https://cdn.other.example/1.png" },
        { src: OVERSIZED_DATA_URL },
        { src: "/missing.png" },
        { src: "/page.html" },
        { src: "/huge.png" },
        { src: PIXEL },
      ],
    });
    const icons = yield* McpServerIcons.McpServerIcons;
    assert.strictEqual(
      yield* icons.iconFor(server.url, { authorization: "Bearer t3-token" }),
      `data:image/x-icon;base64,${Buffer.from("ico").toString("base64")}`,
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(McpServerIcons.layer.pipe(Layer.provide(FetchHttpClient.layer))),
  ),
);

it.live("reserves time for favicon fallback when a later advertised icon stalls", () =>
  Effect.gen(function* () {
    const server = yield* iconServer({
      icons: [{ src: "https://cdn.other.example/logo.png" }, { src: "/slow.png" }],
    });
    const icons = yield* McpServerIcons.McpServerIcons;
    assert.strictEqual(
      yield* icons.iconFor(server.url, { authorization: "Bearer t3-token" }),
      `data:image/x-icon;base64,${Buffer.from("ico").toString("base64")}`,
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(McpServerIcons.layer.pipe(Layer.provide(FetchHttpClient.layer))),
  ),
);
