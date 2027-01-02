import "./popup/popup.css";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";
import * as BrowserHost from "effect/ui/html/BrowserHost";

import { Popup } from "./popup/Popup.ts";
import * as PopupClient from "./popup/PopupClient.ts";
import { POPUP_PORT_NAME, PopupRpcs } from "./shared/PopupRpc.ts";
import * as PortSocket from "./shared/PortSocket.ts";

interface PopupGlobal {
  readonly runtime: { connect(info: { name: string }): PortSocket.RuntimePort };
}

// Firefox and Safari expose `browser`; Chromium exposes the same promise API as `chrome`.
const scope = globalThis as { readonly browser?: PopupGlobal; readonly chrome?: PopupGlobal };
const api = scope.browser ?? scope.chrome;
const root = document.getElementById("root");
if (api === undefined || root === null) throw new Error("The popup page is incomplete.");

// Opening the port starts the service worker when the browser has stopped it.
const layerWorker = Layer.succeed(Socket.Socket)(
  PortSocket.makeSocket(() => api.runtime.connect({ name: POPUP_PORT_NAME })),
);

const Main = BrowserHost.mount(Popup, {}, root).pipe(
  Layer.provide(Layer.effect(PopupClient.PopupClient, RpcClient.make(PopupRpcs))),
  Layer.provide(RpcClient.layerProtocolSocket({ retryTransientErrors: true })),
  Layer.provide(RpcSerialization.layerJson),
  Layer.provide(layerWorker),
);

// Nothing else would report a layer that fails to build.
Effect.runFork(
  Layer.launch(Main).pipe(Effect.tapCause((cause) => Effect.logError("the popup stopped", cause))),
);
