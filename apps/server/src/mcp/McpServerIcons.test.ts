// oxlint-disable effecttsgo/node-builtin-import -- the icon host is a plain node:http server the fetcher reaches over a real socket
import * as NodeHttp from "node:http";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";

import * as McpServerIcons from "./McpServerIcons.ts";
import { faviconCandidates, redirectAllowed } from "./McpServerIcons.ts";

const candidates = (origins: ReadonlyArray<string>) =>
  ["/favicon.ico", "/favicon.png", "/apple-touch-icon.png"].flatMap((path) =>
    origins.map((origin) => origin + path),
  );

it("looks for a favicon at the server's own address, then its registrable domain", () => {
  // Both ICOs before any PNG: a PNG is asked for only when no ICO is usable.
  assert.deepStrictEqual(faviconCandidates(new URL("https://mcp.axiom.co/mcp")), [
    "https://mcp.axiom.co/favicon.ico",
    "https://axiom.co/favicon.ico",
    "https://mcp.axiom.co/favicon.png",
    "https://axiom.co/favicon.png",
    "https://mcp.axiom.co/apple-touch-icon.png",
    "https://axiom.co/apple-touch-icon.png",
  ]);
  // Never a public suffix such as co.uk.
  assert.deepStrictEqual(
    faviconCandidates(new URL("https://mcp.example.co.uk/mcp")),
    candidates(["https://mcp.example.co.uk", "https://example.co.uk"]),
  );
  assert.deepStrictEqual(
    faviconCandidates(new URL("https://example.com:8443/mcp")),
    candidates(["https://example.com:8443", "https://example.com"]),
  );
  // A local server's own port, not whatever listens on port 80.
  assert.deepStrictEqual(
    faviconCandidates(new URL("http://localhost:3000/mcp")),
    candidates(["http://localhost:3000"]),
  );
  assert.deepStrictEqual(
    faviconCandidates(new URL("http://app.localhost:3000/mcp")),
    candidates(["http://app.localhost:3000"]),
  );
  // A hosting platform's shared domain belongs to none of its customers.
  assert.deepStrictEqual(
    faviconCandidates(new URL("https://my-mcp.vercel.app/mcp")),
    candidates(["https://my-mcp.vercel.app"]),
  );
  assert.deepStrictEqual(
    faviconCandidates(new URL("https://api.my-mcp.vercel.app/mcp")),
    candidates(["https://api.my-mcp.vercel.app", "https://my-mcp.vercel.app"]),
  );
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

/** An MCP server that advertises its icon only to a signed-in client, and serves a favicon. */
const iconServer = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<{ readonly url: string; readonly close: () => void }>((resolve) => {
        const server = NodeHttp.createServer((request, response) => {
          let body = "";
          request.on("data", (chunk) => (body += chunk));
          request.on("end", () => {
            if (request.url === "/favicon.ico") {
              response.writeHead(200, { "content-type": "image/x-icon" });
              return response.end("ico");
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
    const { url } = yield* iconServer;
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

/** A host whose `/favicon.ico` is over the size limit and whose PNG is not. */
const oversizedIcoServer = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<{ readonly url: string; readonly close: () => void }>((resolve) => {
        const server = NodeHttp.createServer((request, response) => {
          if (request.url === "/favicon.ico") {
            response.writeHead(200, { "content-type": "image/x-icon" });
            return response.end(Buffer.alloc(32 * 1024));
          }
          if (request.url === "/favicon.png") {
            response.writeHead(200, { "content-type": "image/png" });
            return response.end("png");
          }
          response.writeHead(404);
          response.end();
        });
        server.listen(0, "127.0.0.1", () => {
          const { port } = server.address() as { port: number };
          resolve({ url: `http://127.0.0.1:${port}/mcp`, close: () => server.close() });
        });
      }),
  ),
  (server) => Effect.sync(server.close),
);

it.effect("shows a server's PNG favicon when its favicon.ico is too large", () =>
  Effect.gen(function* () {
    const { url } = yield* oversizedIcoServer;
    const icons = yield* McpServerIcons.McpServerIcons;
    assert.strictEqual(
      yield* icons.iconFor(url),
      `data:image/png;base64,${Buffer.from("png").toString("base64")}`,
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(McpServerIcons.layer.pipe(Layer.provide(FetchHttpClient.layer))),
  ),
);

it.effect("keeps a slow favicon.ico the whole lookup, not a share of it", () =>
  Effect.gen(function* () {
    const icons = yield* McpServerIcons.McpServerIcons;
    const fiber = yield* Effect.forkChild(icons.iconFor("https://mcp.example.com/mcp"));
    yield* TestClock.adjust("3 seconds");
    assert.strictEqual(
      yield* Fiber.join(fiber),
      `data:image/x-icon;base64,${Buffer.from("ico").toString("base64")}`,
    );
  }).pipe(
    Effect.provide(
      McpServerIcons.layer.pipe(
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              request.url === "https://mcp.example.com/favicon.ico"
                ? Effect.sleep("3 seconds").pipe(
                    Effect.as(
                      HttpClientResponse.fromWeb(
                        request,
                        new Response("ico", { headers: { "content-type": "image/x-icon" } }),
                      ),
                    ),
                  )
                : Effect.succeed(
                    HttpClientResponse.fromWeb(request, new Response(null, { status: 404 })),
                  ),
            ),
          ),
        ),
      ),
    ),
  ),
);
