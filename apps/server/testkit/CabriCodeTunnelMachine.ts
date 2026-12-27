// oxlint-disable effecttsgo/node-builtin-import -- plays the server behind the tunnel.
/** The production tunnel client in front of a loopback server, for tests against the real cloud. */
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { WebSocketServer } from "@effect/platform-node/NodeWS";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Stream from "effect/Stream";

import { type Machine, ORIGIN } from "../../cloud/src/testkit/cloudServer.ts";
import * as ServerSecretStore from "../src/auth/ServerSecretStore.ts";
import * as CabriCodeTunnelClient from "../src/cloud/CabriCodeTunnelClient.ts";
import {
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "../src/cloud/config.ts";
import { EnvironmentSigningKey } from "../src/cloud/environmentKeys.ts";
import * as ManagedEndpointRuntime from "../src/cloud/ManagedEndpointRuntime.ts";
import * as RelayClientLedger from "../src/cloud/RelayClientLedger.ts";
import * as ServerConfig from "../src/config.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as ManagedPolicy from "../src/policy/ManagedPolicy.ts";

const listen = async (server: NodeHttp.Server) => {
  server.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(server, "listening");
  return (server.address() as NodeNet.AddressInfo).port;
};

/**
 * Stands in for this machine's own server: real HTTP and WebSockets on loopback. `handle` answers
 * what it knows and returns true.
 */
export const startLocalServer = async (
  handle?: (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => boolean,
) => {
  const requests: Array<string> = [];
  const closes: Array<number> = [];
  const server = NodeHttp.createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    if (handle?.(request, response)) return;
    switch (new URL(request.url!, "http://local").pathname) {
      case "/headers":
        response.setHeader("set-cookie", ["one=1; Path=/", "two=2; Path=/"]);
        response.end(JSON.stringify(request.headers));
        return;
      case "/echo":
        response.writeHead(201, { "content-type": "application/octet-stream" });
        request.pipe(response);
        return;
      case "/early":
        response.writeHead(413).end("too large");
        return;
      case "/broken":
        response.write("half");
        setImmediate(() => response.destroy());
        return;
      default:
        response.writeHead(404).end();
    }
  });
  const sockets = new WebSocketServer({ noServer: true, handleProtocols: () => "t3" });
  server.on("upgrade", (request, socket, head) => {
    if (request.url !== "/ws?ticket=1") {
      socket.end(
        "HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Bearer\r\nConnection: close\r\n\r\nno ticket",
      );
      return;
    }
    sockets.handleUpgrade(request, socket, head, (accepted) => {
      accepted.on("message", (data: Buffer, binary) => {
        if (String(data) === "leave") accepted.close(4002, "done");
        else accepted.send(data, { binary });
      });
      accepted.on("close", (code) => {
        closes.push(code);
        server.emit("socket-closed");
      });
    });
  });
  const port = await listen(server);
  const stop = () => {
    server.close();
    server.closeAllConnections();
  };
  return { server, port, requests, closes, stop };
};

/** A machine's connector, wired to the real tunnel client. It stops with the scope. */
export const makeTunnelRuntime = Effect.fnUntraced(function* (input: {
  readonly machine: Machine;
  readonly localPort: number;
  readonly relayUrl: string;
  readonly credential: string;
}) {
  const layerPlatform = ServerConfig.layerTest(process.cwd(), { prefix: "t3-tunnel-" }).pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerSecrets = Layer.effectDiscard(
    Effect.gen(function* () {
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const stored = [
        [RELAY_URL_SECRET, input.relayUrl],
        [RELAY_ISSUER_SECRET, ORIGIN],
        [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, input.credential],
      ] as const;
      for (const [name, value] of stored) {
        yield* secrets.set(name, new TextEncoder().encode(value));
      }
    }),
  ).pipe(Layer.provideMerge(ServerSecretStore.layer));
  const environmentId = EnvironmentId.make(input.machine.environmentId);
  const layerTunnelClient = CabriCodeTunnelClient.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(environmentId),
          getDescriptor: Effect.die("unused"),
        }),
        Layer.succeed(EnvironmentSigningKey, {
          publicKey: input.machine.publicKeyPem,
          sign: ({ typ, payload }) => Effect.sync(() => input.machine.sign(typ, payload)),
        }),
        Layer.succeed(HttpServer.HttpServer, {
          address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", input.localPort),
          serve: () => Effect.void,
        }),
      ),
    ),
  );
  const context = yield* Layer.build(
    ManagedEndpointRuntime.layer.pipe(
      Layer.provide(layerTunnelClient),
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provide(RelayClientLedger.layerTest),
      Layer.provide(RelayClient.layerCloudflared({ baseDir: "/nonexistent" })),
      Layer.provide(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("unused")),
        ),
      ),
      Layer.provide(layerSecrets),
      Layer.provide(layerPlatform),
    ),
  );
  return Context.get(context, ManagedEndpointRuntime.CloudManagedEndpointRuntime);
});
/** The next time the tunnel comes up; call it right after `applyConfig`. */
export const nextConnection = (
  runtime: ManagedEndpointRuntime.CloudManagedEndpointRuntime["Service"],
) => Stream.runHead(runtime.tunnelConnected);
