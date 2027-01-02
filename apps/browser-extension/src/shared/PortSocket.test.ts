import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Socket from "effect/socket/Socket";

import { PopupRpcs } from "./PopupRpc.ts";
import * as PortSocket from "./PortSocket.ts";

/** Two ends of a `runtime.Port`. As in a browser, a message nobody listens for yet is lost. */
const makePortPair = () => {
  const end = () => ({
    messages: new Set<(message: unknown) => void>(),
    disconnects: new Set<() => void>(),
  });
  const near = end();
  const far = end();
  const port = (self: typeof near, other: typeof near): PortSocket.RuntimePort => ({
    postMessage: (message) => {
      const listeners = Array.from(other.messages);
      queueMicrotask(() => listeners.forEach((listener) => listener(message)));
    },
    disconnect: () => queueMicrotask(() => other.disconnects.forEach((listener) => listener())),
    onMessage: { addListener: (listener) => void self.messages.add(listener) },
    onDisconnect: { addListener: (listener) => void self.disconnects.add(listener) },
  });
  return { popup: port(near, far), worker: port(far, near) };
};

it.effect("the popup's first request reaches a worker that has just accepted its port", () =>
  Effect.gen(function* () {
    const server = PortSocket.makeServer();
    const paired: Array<string> = [];
    yield* Layer.build(
      RpcServer.layer(PopupRpcs).pipe(
        Layer.provide(RpcServer.layerProtocolSocketServer),
        Layer.provide(server.layer),
        Layer.provide(RpcSerialization.layerJson),
        Layer.provide(
          PopupRpcs.toLayer({
            Snapshot: () => Stream.make({ browserName: null, pairingOffers: [], environments: [] }),
            Agree: () => Effect.void,
            PairFromLink: ({ link }) => Effect.sync(() => void paired.push(link)),
            PairFromActiveTab: () => Effect.void,
            SetEnvironmentEnabled: () => Effect.void,
            SetLocalNetwork: () => Effect.void,
            ForgetAllowedOrigin: () => Effect.void,
            RemoveEnvironment: () => Effect.void,
            DecideOrigin: () => Effect.void,
            FocusAgentTab: () => Effect.void,
            CloseAgentTab: () => Effect.void,
            TakeBackAgentTab: () => Effect.void,
            HandOverActiveTab: () => Effect.void,
            SetBrowserName: () => Effect.void,
            AcceptPairingOffer: () => Effect.void,
            DismissPairingOffer: () => Effect.void,
          }),
        ),
      ),
    );
    const socket = PortSocket.makeSocket(() => {
      const ports = makePortPair();
      server.accept(ports.worker);
      return ports.popup;
    });
    const protocol = yield* Layer.build(
      RpcClient.layerProtocolSocket().pipe(
        Layer.provide(RpcSerialization.layerJson),
        Layer.provide(Layer.succeed(Socket.Socket)(socket)),
      ),
    );
    const popup = yield* RpcClient.make(PopupRpcs).pipe(Effect.provideContext(protocol));

    const snapshot = yield* popup.Snapshot({}).pipe(Stream.runHead);
    assert.deepStrictEqual(Option.getOrThrow(snapshot), {
      browserName: null,
      pairingOffers: [],
      environments: [],
    });
    yield* popup.PairFromLink({ link: "http://127.0.0.1:3773/pair#token=secret" });
    assert.deepStrictEqual(paired, ["http://127.0.0.1:3773/pair#token=secret"]);
  }),
);
