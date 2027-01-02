import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Socket from "effect/socket/Socket";

import * as Background from "./background/Background.ts";
import * as DpopKeyStore from "./background/DpopKeyStore.ts";
import * as Storage from "./background/Storage.ts";
import * as WebExtension from "./background/WebExtension.ts";
import {
  buffered,
  type PageMessageEvent,
  type WebExtensionApi,
} from "./background/WebExtension.ts";
import { POPUP_PORT_NAME, PopupRpcs } from "./shared/PopupRpc.ts";
import * as PortSocket from "./shared/PortSocket.ts";

// The service worker's entry. The browser stops the worker when it is idle and starts it again
// for an event, but only for a listener registered before this module finishes loading. So
// every listener that must wake the worker goes on here, synchronously.

interface WakeEvent {
  addListener(listener: () => void): void;
}

interface WorkerGlobal extends WebExtensionApi {
  readonly runtime: WebExtensionApi["runtime"] & {
    readonly onConnect: {
      addListener(
        listener: (
          port: PortSocket.RuntimePort & {
            readonly name: string;
            readonly sender?: { readonly id?: string; readonly url?: string };
          },
        ) => void,
      ): void;
    };
    readonly onMessage: PageMessageEvent;
    readonly onStartup: WakeEvent;
    readonly onInstalled: {
      addListener(listener: (details: { readonly reason: string }) => void): void;
    };
  };
  readonly alarms?: WebExtensionApi["alarms"] & { readonly onAlarm: WakeEvent };
  readonly storage: {
    readonly local: Storage.StorageArea;
    readonly session?: Storage.StorageArea;
  };
}

// Firefox and Safari expose `browser`; Chromium exposes the same promise API as `chrome`.
const scope = globalThis as { readonly browser?: WorkerGlobal; readonly chrome?: WorkerGlobal };
const api = scope.browser ?? scope.chrome;
if (api === undefined) throw new Error("The WebExtension API is missing.");

const popupPorts = PortSocket.makeServer();
const extensionPages = api.runtime.getURL("");

api.runtime.onConnect.addListener((port) => {
  // Scripts this extension injects into pages share its id; only its own pages may command it.
  const fromOwnPage =
    port.sender?.id === api.runtime.id && port.sender.url?.startsWith(extensionPages) === true;
  if (port.name === POPUP_PORT_NAME && fromOwnPage) popupPorts.accept(port);
  else port.disconnect();
});
const pageMessages = buffered(api.runtime.onMessage);
// Being started is all these are for: the layers reconnect whenever the worker runs.
const wake = () => undefined;
api.runtime.onStartup.addListener(wake);
api.runtime.onInstalled.addListener(({ reason }) => {
  // Nothing works before the user agrees, which the popup asks for, so it opens as a page once.
  if (__T3_STORE_BUILD__ && reason === "install") {
    void api.tabs.create({ url: api.runtime.getURL("popup.html") }).catch(wake);
  }
});
api.alarms?.onAlarm.addListener(wake);
// A tab that finished loading may be a T3 Code page that pairs. Safari stops an idle worker and
// wakes it only for listeners added here, and the update that woke it comes once.
const tabUpdates = buffered(api.tabs.onUpdated);
// Safari unloads an idle non-persistent background page, and its socket to each environment
// with it; an extension API call on a timer from here is what keeps the page loaded. Calls made
// while answering the socket do not count.
// oxlint-disable-next-line effecttsgo/global-timers -- runs before any Effect runtime, by design.
setInterval(() => void api.runtime.getPlatformInfo().catch(() => undefined), 20_000);

const Main = RpcServer.layer(PopupRpcs).pipe(
  Layer.provide(RpcServer.layerProtocolSocketServer),
  Layer.provide(RpcSerialization.layerJson),
  Layer.provide(popupPorts.layer),
  Layer.provide(Background.layer),
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(WebExtension.WebExtension)(api),
      Layer.succeed(WebExtension.PageMessages)(pageMessages),
      Layer.succeed(WebExtension.TabUpdates)(tabUpdates),
      Storage.layer(api.storage.local),
      // Without it, agent tabs are forgotten each time the worker stops, which only costs
      // the agent its tabs.
      api.storage.session === undefined
        ? Storage.layerSessionMemory
        : Storage.layerSession(api.storage.session),
      DpopKeyStore.layerIndexedDb,
      FetchHttpClient.layer,
      Socket.layerWebSocketConstructorGlobal,
    ),
  ),
);

// Nothing else would report a layer that fails to build.
Effect.runFork(
  Layer.launch(Main).pipe(
    Effect.tapCause((cause) => Effect.logError("the service worker stopped", cause)),
  ),
);
