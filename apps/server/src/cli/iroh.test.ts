// oxlint-disable effecttsgo/node-builtin-import -- the forward is tested against a real HTTP server.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { assert, describe, it } from "@effect/vitest";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { hostIroh } from "@t3tools/iroh";
import { irohLocalHost } from "@t3tools/shared/irohUrl";
import { buildPairingAppLink } from "@t3tools/shared/remote";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";

import { defaultLocalPort, parseIrohLink, startIrohForward, watchIrohPath } from "./iroh.ts";

const endpointId = "ab".repeat(32);
const relayUrl = "https://relay.example/";
const pairingLink = `iroh://${endpointId}/pair?relay=${encodeURIComponent(relayUrl)}#token=ABC234`;

const listen = (handler: NodeHttp.RequestListener, port = 0) =>
  Effect.acquireRelease(
    Effect.callback<NodeHttp.Server>((resume) => {
      const server = NodeHttp.createServer(handler);
      server.listen(port, "127.0.0.1", () => resume(Effect.succeed(server)));
    }),
    (server) =>
      Effect.sync(() => {
        server.closeAllConnections();
        server.close();
      }),
  ).pipe(Effect.map((server) => (server.address() as NodeNet.AddressInfo).port));

const irohHostFor = Effect.fnUntraced(function* (port: number) {
  const host = yield* Effect.acquireRelease(
    Effect.promise(() => hostIroh({ offline: true, target: { host: "127.0.0.1", port } })),
    (opened) => Effect.promise(() => opened.close()),
  );
  const { directAddresses = [], ...address } = host.address();
  return {
    offline: true,
    remote: {
      ...address,
      directAddresses: directAddresses.map((value) => value.replace("0.0.0.0", "127.0.0.1")),
    },
  };
});

describe("t3 iroh connect", () => {
  it("reads an address, a pairing link and an app link", () => {
    const address = { endpointId, relayUrl };
    assert.deepEqual(parseIrohLink(`iroh://${endpointId}/`), {
      address: { endpointId },
      token: null,
    });
    assert.deepEqual(parseIrohLink(pairingLink), { address, token: "ABC234" });
    assert.deepEqual(parseIrohLink(buildPairingAppLink(pairingLink)), { address, token: "ABC234" });
    assert.isNull(parseIrohLink("https://example.com/pair#token=ABC234"));
  });

  it.effect("signs a browser in through the forward, on another port when its own is taken", () =>
    Effect.gen(function* () {
      const remotePort = yield* listen((_request, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            environmentId: "iroh-test-environment",
            label: "iroh-test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.1",
            orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            capabilities: { repositoryIdentity: true },
          }),
        );
      });
      const options = yield* irohHostFor(remotePort);
      const taken = defaultLocalPort(options.remote.endpointId);
      yield* listen((_request, response) => response.end(), taken);

      const forward = yield* startIrohForward({ options, token: "ABC234", port: Option.none() });

      assert.notEqual(forward.port, taken);
      const output = (yield* TestConsole.logLines).join("\n");
      assert.include(output, `Port ${taken} is not available`);
      assert.include(output, "Connected to iroh-test.");
      assert.include(
        output,
        `Open http://${irohLocalHost(options.remote.endpointId, forward.port)}/pair#token=ABC234`,
      );

      const refused = yield* startIrohForward({
        options,
        token: null,
        port: Option.some(taken),
      }).pipe(Effect.flip);
      assert.equal(refused._tag, "LocalPortTakenError");
    }).pipe(Effect.scoped, Effect.provide([FetchHttpClient.layer, TestConsole.layer])),
  );

  it.effect("reports a lost connection and the reconnect after it", () =>
    Effect.gen(function* () {
      let kind: "direct" | null = "direct";
      const watching = yield* watchIrohPath({
        path: () => (kind === null ? null : { kind, rttMs: 1 }),
        networkChange: () => Promise.resolve(),
      }).pipe(Effect.forkScoped);
      yield* TestClock.adjust("4 seconds");
      kind = null;
      yield* TestClock.adjust("4 seconds");
      kind = "direct";
      yield* TestClock.adjust("4 seconds");
      yield* Fiber.interrupt(watching);
      assert.deepEqual(yield* TestConsole.logLines, [
        "Connected directly.",
        "Not connected. It reconnects when your browser tries again.",
        "Connected directly.",
      ]);
    }).pipe(Effect.scoped, Effect.provide(TestConsole.layer)),
  );

  it.effect("fails when the machine is not a T3 server", () =>
    Effect.gen(function* () {
      const options = yield* irohHostFor(yield* listen((_request, response) => response.end("hi")));
      const error = yield* startIrohForward({ options, token: null, port: Option.none() }).pipe(
        Effect.flip,
      );
      assert.equal(error._tag, "UserError");
    }).pipe(Effect.scoped, Effect.provide([FetchHttpClient.layer, TestConsole.layer])),
  );
});
