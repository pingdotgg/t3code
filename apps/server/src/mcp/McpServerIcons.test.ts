// oxlint-disable effecttsgo/node-builtin-import -- the icon host is a plain node:http server the fetcher reaches over a real socket
import * as NodeHttp from "node:http";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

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

const FAVICON = `data:image/x-icon;base64,${Buffer.from("ico").toString("base64")}`;

/** A signed-in server advertising `icons`: `/stalled.png` never answers, the favicon takes 1.5s. */
const advertising = (icons: ReadonlyArray<string>) =>
  McpServerIcons.layer.pipe(
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request, url) =>
          Effect.gen(function* () {
            if (url.pathname === "/stalled.png") return yield* Effect.never;
            if (url.pathname === "/favicon.ico") {
              yield* Effect.sleep("1500 millis");
              return new Response("ico", { headers: { "content-type": "image/x-icon" } });
            }
            if (request.body._tag !== "Uint8Array") return new Response(null, { status: 404 });
            const message = JSON.parse(new TextDecoder().decode(request.body.body)) as {
              id?: number;
            };
            if (message.id === undefined) return new Response(null, { status: 202 });
            return Response.json({
              jsonrpc: "2.0",
              id: message.id,
              result: {
                protocolVersion: "2025-11-25",
                capabilities: {},
                serverInfo: { name: "notes", version: "1", icons: icons.map((src) => ({ src })) },
              },
            });
          }).pipe(Effect.map((response) => HttpClientResponse.fromWeb(request, response))),
        ),
      ),
    ),
  );

const signedInIcon = Effect.gen(function* () {
  const icons = yield* McpServerIcons.McpServerIcons;
  const lookup = yield* Effect.forkChild(
    icons.iconFor("https://mcp.example.com/mcp", { authorization: "Bearer t3-token" }),
  );
  yield* TestClock.adjust("1500 millis");
  yield* TestClock.adjust("2500 millis");
  return yield* Fiber.join(lookup);
});

it.effect("uses a later advertised icon when the ones before it cannot be used", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* signedInIcon, PIXEL);
  }).pipe(Effect.provide(advertising(["https://cdn.other.example/logo.png", "/missing", PIXEL]))),
);

it.effect("keeps the favicon when a later advertised icon never answers", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* signedInIcon, FAVICON);
  }).pipe(Effect.provide(advertising(["https://cdn.other.example/logo.png", "/stalled.png"]))),
);
