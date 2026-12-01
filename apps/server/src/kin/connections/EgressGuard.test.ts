// @effect-diagnostics-next-line nodeBuiltinImport:off -- The fixture inspects the real TLS socket before and at the deadline.
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";

import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as TestClock from "effect/testing/TestClock";

import { guard, guardedLookup, layerWithGuardedLookup, urlRefusal } from "./EgressGuard.ts";

const loopback = (connected?: () => void) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ server: NodeNet.Server; sockets: Array<NodeNet.Socket> }>(
          (resolve, reject) => {
            const sockets: Array<NodeNet.Socket> = [];
            const server = NodeNet.createServer((socket) => {
              sockets.push(socket);
              connected?.();
            });
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => resolve({ server, sockets }));
          },
        ),
    ),
    ({ server, sockets }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => resolve());
          }),
      ),
  ).pipe(
    Effect.map(({ server, sockets }) => ({
      url: `https://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`,
      sockets,
    })),
  );

// The raw client is tested against a literal loopback address; no resolver or external host.
const realClient = layerWithGuardedLookup(() => {
  throw new Error("Unexpected name lookup");
});

describe("EgressGuard", () => {
  it("refuses addresses that aren't public https", () => {
    for (const url of [
      "http://mcp.example.com/mcp",
      "https://127.0.0.1/mcp",
      "https://10.0.0.1/mcp",
      "https://100.100.100.100/mcp",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/mcp",
      "https://[fd00::1]/mcp",
      "https://localhost/mcp",
      "https://printer.local/mcp",
      "https://box.tailnet.ts.net/mcp",
      "https://intranet/mcp",
      "https://name:secret@mcp.example.com/mcp",
    ])
      assert.isDefined(urlRefusal(new URL(url)), url);
    assert.isUndefined(urlRefusal(new URL("https://mcp.example.com/mcp")));
    assert.isUndefined(urlRefusal(new URL("https://93.184.216.34/mcp")));
  });

  it("refuses a public name that resolves to a private address", async () => {
    const lookup = (addresses: ReadonlyArray<string>) =>
      guardedLookup((_host, _options, callback) =>
        callback(
          null,
          addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })),
        ),
      );
    const run = (addresses: ReadonlyArray<string>) =>
      new Promise<{ error: Error | null; address: unknown }>((resolve) =>
        lookup(addresses)("mcp.example.com", {}, (error, address) => resolve({ error, address })),
      );
    assert.strictEqual((await run(["93.184.216.34"])).address, "93.184.216.34");
    for (const rebound of [["10.0.0.5"], ["93.184.216.34", "127.0.0.1"], ["fd00::1"], []])
      assert.strictEqual((await run(rebound)).error?.name, "EgressRefused", rebound.join(","));
  });

  it.effect("rejects an invalid header as a transport error without opening a socket", () =>
    Effect.gen(function* () {
      const { url, sockets } = yield* loopback();
      const error = yield* HttpClient.get(url, { headers: { authorization: "Bearer k€y" } }).pipe(
        Effect.provide(realClient),
        Effect.flip,
      );
      assert.strictEqual(error.reason._tag, "TransportError");
      if (error.reason._tag === "TransportError")
        assert.propertyVal(error.reason.cause, "code", "ERR_INVALID_CHAR");
      assert.isEmpty(sockets);
    }).pipe(Effect.scoped),
  );

  it.effect("times out a stalled TLS connection after ten seconds", () =>
    Effect.gen(function* () {
      using dial = vi.spyOn(NodeHttps.Agent.prototype, "createConnection");
      const accepted = yield* Deferred.make<void>();
      const { url } = yield* loopback(() => Deferred.doneUnsafe(accepted, Effect.void));
      const request = yield* HttpClient.get(url).pipe(
        Effect.provide(realClient),
        Effect.flip,
        Effect.forkChild,
      );
      yield* Deferred.await(accepted);
      const socket = dial.mock.results[0]?.value;
      assert.isDefined(socket);
      yield* TestClock.adjust("9999 millis");
      assert.isFalse(socket?.destroyed);
      yield* TestClock.adjust("1 millis");
      assert.isTrue(socket?.destroyed, "the connect deadline must destroy the pending socket");
      const error = yield* Fiber.join(request);
      assert.strictEqual(error.reason._tag, "TransportError");
      if (error.reason._tag === "TransportError")
        assert.propertyVal(error.reason.cause, "code", "EKINCONNECTTIMEOUT");
    }).pipe(Effect.scoped),
  );

  const seen: Array<string> = [];
  const fetch: typeof globalThis.fetch = Object.assign(
    (input: string | URL | Request, init?: RequestInit) => {
      seen.push(new Request(input, init).url);
      return Promise.resolve(
        new Response(null, {
          status: 302,
          headers: { location: "https://169.254.169.254/latest/meta-data" },
        }),
      );
    },
    { preconnect() {} },
  );

  it.effect("never follows a redirect", () =>
    Effect.gen(function* () {
      const client = guard(yield* HttpClient.HttpClient);
      const error = yield* client.get("https://mcp.example.com/mcp").pipe(Effect.flip);
      assert.include(error.message, "redirect (302)");
      assert.deepStrictEqual(seen, ["https://mcp.example.com/mcp"]);
      const refused = yield* client.get("https://10.0.0.1/mcp").pipe(Effect.flip);
      assert.include(refused.message, "public internet addresses");
      assert.strictEqual(seen.length, 1);
    }).pipe(
      Effect.provide(
        FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))),
      ),
    ),
  );
});
