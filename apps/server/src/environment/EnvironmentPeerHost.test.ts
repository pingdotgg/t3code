// @effect-diagnostics nodeBuiltinImport:off -- Constructs an EnvironmentHttpServer fixture.
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ENVIRONMENT_PEER_KEY_FILE,
  createRelayLibp2pNode,
  environmentPeerIdFromKey,
} from "@covecode/libp2p-tunnel";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as NodeHttp from "node:http";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { EnvironmentHttpServer } from "./EnvironmentHttpServer.ts";
import * as EnvironmentPeerHost from "./EnvironmentPeerHost.ts";

function buildHostLayer(host: string | undefined) {
  const configLayer = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (base) => ({ ...base, host })),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-env-peer-" })));

  return Layer.mergeAll(
    EnvironmentPeerHost.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          configLayer,
          ManagedPolicy.layerTest(),
          Layer.succeed(EnvironmentHttpServer, NodeHttp.createServer()),
        ),
      ),
    ),
    configLayer,
  );
}

it.layer(NodeServices.layer)("EnvironmentPeerHost", (it) => {
  it.effect(
    "omits LAN listener on loopback 127.0.0.1 and reuses peerId across connectRelay/stop",
    () =>
      Effect.gen(function* () {
        const peerHost = yield* EnvironmentPeerHost.EnvironmentPeerHost;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        expect(peerHost.getLanPeer()).toBeUndefined();

        const relay = yield* Effect.acquireRelease(
          Effect.promise(() =>
            createRelayLibp2pNode({
              listenMultiaddrs: ["/ip4/127.0.0.1/tcp/0/ws"],
              validateRegistration: () => true,
            }),
          ),
          (node) => Effect.promise(() => node.stop()),
        );

        const first = yield* Effect.promise(() =>
          peerHost.connectRelay({
            relayMultiaddrs: relay.getMultiaddrs(),
            endpointId: "env-loopback",
            endpointKey: "key-loopback",
            connectorToken: "token",
            enableP2p: true,
          }),
        );
        const keyPath = path.join(config.stateDir, ENVIRONMENT_PEER_KEY_FILE);
        const expectedPeerId = environmentPeerIdFromKey(yield* fs.readFile(keyPath));

        expect(first.peerId).toBe(expectedPeerId);
        expect(peerHost.getLanPeer()).toBeUndefined();

        yield* Effect.promise(() => first.stop());

        const second = yield* Effect.promise(() =>
          peerHost.connectRelay({
            relayMultiaddrs: relay.getMultiaddrs(),
            endpointId: "env-loopback",
            endpointKey: "key-loopback",
            connectorToken: "token",
            enableP2p: true,
          }),
        );
        expect(second.peerId).toBe(expectedPeerId);
        yield* Effect.promise(() => second.stop());
      }).pipe(Effect.scoped, Effect.provide(buildHostLayer("127.0.0.1"))),
  );

  it.effect(
    "exposes getLanPeer matching libp2p-environment.key on 0.0.0.0 and shares peerId with connectRelay",
    () =>
      Effect.gen(function* () {
        const peerHost = yield* EnvironmentPeerHost.EnvironmentPeerHost;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const lanPeer = peerHost.getLanPeer();
        expect(lanPeer).toBeDefined();

        const keyPath = path.join(config.stateDir, ENVIRONMENT_PEER_KEY_FILE);
        const expectedPeerId = environmentPeerIdFromKey(yield* fs.readFile(keyPath));
        expect(lanPeer?.peerId).toBe(expectedPeerId);

        const relay = yield* Effect.acquireRelease(
          Effect.promise(() =>
            createRelayLibp2pNode({
              listenMultiaddrs: ["/ip4/127.0.0.1/tcp/0/ws"],
              validateRegistration: () => true,
            }),
          ),
          (node) => Effect.promise(() => node.stop()),
        );

        const session = yield* Effect.promise(() =>
          peerHost.connectRelay({
            relayMultiaddrs: relay.getMultiaddrs(),
            endpointId: "env-lan",
            endpointKey: "key-lan",
            connectorToken: "token",
            enableP2p: true,
          }),
        );
        expect(session.peerId).toBe(expectedPeerId);
        yield* Effect.promise(() => session.stop());
        expect(peerHost.getLanPeer()?.peerId).toBe(expectedPeerId);
      }).pipe(Effect.scoped, Effect.provide(buildHostLayer("0.0.0.0"))),
  );
});
