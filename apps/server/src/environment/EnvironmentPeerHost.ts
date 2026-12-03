import {
  ENVIRONMENT_PEER_KEY_FILE,
  createEnvironmentLibp2pHost,
  type EnvironmentLibp2pTunnel,
  type EnvironmentRelayOptions,
} from "@covecode/libp2p-tunnel";
import type { LanPeer } from "@t3tools/contracts";
import { isLocalLoopbackHost, isPrivateNetworkHost } from "@t3tools/shared/hostClassification";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as NodeNet from "node:net";

import { ServerConfig } from "../config.ts";
import { allowsRemoteClients } from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { EnvironmentHttpServer } from "./EnvironmentHttpServer.ts";

class EnvironmentPeerHostError extends Schema.TaggedError<EnvironmentPeerHostError>()(
  "EnvironmentPeerHostError",
  {
    cause: Schema.Defect(),
  },
) {}

export interface EnvironmentPeerHostShape {
  readonly getLanPeer: () => LanPeer | undefined;
  readonly connectRelay: (options: EnvironmentRelayOptions) => Promise<EnvironmentLibp2pTunnel>;
}

export class EnvironmentPeerHost extends Context.Service<
  EnvironmentPeerHost,
  EnvironmentPeerHostShape
>()("t3/environment/EnvironmentPeerHost") {}

export const layer = Layer.effect(
  EnvironmentPeerHost,
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const policy = yield* ManagedPolicy.ManagedPolicy;
    const path = yield* Path.Path;
    const server = yield* EnvironmentHttpServer;
    const bindHost = config.host;
    const lan = (() => {
      if (!bindHost || !allowsRemoteClients(policy)) {
        return undefined;
      }
      const wildcard = bindHost === "::" || bindHost === "0.0.0.0";
      const privateInterface =
        NodeNet.isIPv4(bindHost) &&
        isPrivateNetworkHost(bindHost) &&
        !isLocalLoopbackHost(bindHost);
      return wildcard || privateInterface ? { bindHost } : undefined;
    })();
    const host = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () =>
          createEnvironmentLibp2pHost({
            server,
            keyPath: path.join(config.stateDir, ENVIRONMENT_PEER_KEY_FILE),
            ...(lan ? { lan } : {}),
          }),
        catch: (cause) => new EnvironmentPeerHostError({ cause }),
      }),
      (instance) => Effect.promise(() => instance.stop()),
    );
    return {
      getLanPeer: host.getLanPeer,
      connectRelay: host.connectRelay,
    };
  }),
);
