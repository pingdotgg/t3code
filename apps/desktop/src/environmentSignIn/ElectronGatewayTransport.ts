import * as NodeWS from "@effect/platform-node/NodeWS";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Electron from "electron";

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { GATEWAY_HTTP_CHANNEL, GATEWAY_SOCKET_CHANNEL } from "../ipc/channels.ts";
import * as GatewayProfiles from "./GatewayProfiles.ts";
import {
  type ConnectGatewaySocket,
  type GatewayPort,
  serveGatewayHttp,
  serveGatewaySocket,
} from "./GatewayTransport.ts";

const portOf = <Event>(port: Electron.MessagePortMain): GatewayPort<Event> => ({
  post: (event) => port.postMessage(event),
  onMessage: (listener) => void port.on("message", (message) => listener(message.data)),
  onClose: (listener) => void port.on("close", listener),
  close: () => port.close(),
});

const connect: ConnectGatewaySocket = (url, protocols, headers) =>
  new NodeWS.WebSocket(url, [...protocols], { headers, followRedirects: false });

/**
 * Answers the app window's gateway requests and sockets for as long as the scope lives. Only
 * the app window's own frame is served: a preview tab or a subframe gets no port answered.
 */
export const install = Effect.gen(function* () {
  const profiles = yield* GatewayProfiles.GatewayProfiles;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());

  const portFrom = (event: Electron.IpcMainEvent): Electron.MessagePortMain | undefined => {
    const [port] = event.ports;
    if (port === undefined) return undefined;
    const main = Option.getOrUndefined(runSync(electronWindow.main));
    if (
      main === undefined ||
      main.webContents.id !== event.sender.id ||
      main.webContents.mainFrame !== event.senderFrame
    ) {
      port.close();
      return undefined;
    }
    port.start();
    return port;
  };
  const onHttp = (event: Electron.IpcMainEvent, request: unknown) => {
    const port = portFrom(event);
    if (port !== undefined) void serveGatewayHttp(portOf(port), request, profiles);
  };
  const onSocket = (event: Electron.IpcMainEvent, request: unknown) => {
    const port = portFrom(event);
    if (port !== undefined) void serveGatewaySocket(portOf(port), request, profiles, connect);
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      Electron.ipcMain.on(GATEWAY_HTTP_CHANNEL, onHttp);
      Electron.ipcMain.on(GATEWAY_SOCKET_CHANNEL, onSocket);
    }),
    () =>
      Effect.sync(() => {
        Electron.ipcMain.removeListener(GATEWAY_HTTP_CHANNEL, onHttp);
        Electron.ipcMain.removeListener(GATEWAY_SOCKET_CHANNEL, onSocket);
      }),
  );
});
