import { T3WebSocket } from "app-t3platform";
import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts";
import { WebSocket as NitroWebSocket } from "nitro-networking";
import { markPerf, markStartupPhase, startupTraceIsActive } from "./startupTrace.ts";

import { makeConstructor, type NativeSocket } from "./webSocketConnection.ts";

let earlySocketSettled = false;

function openHeaderSocket(url: string, headers: Readonly<Record<string, string>>): NativeSocket {
  const socket = new T3WebSocket(url, { ...headers });
  const early = socket.earlyState();
  // Only the launch's first header socket can find one that native opened before JavaScript.
  if (!earlySocketSettled) {
    earlySocketSettled = true;
    markPerf(early === undefined ? "early-socket:none" : "early-socket:claimed");
  }
  return {
    early,
    upgradeStatus: () => socket.upgradeStatus(),
    send: (data) => socket.send(data),
    close: () => socket.close(),
    addOnOpenedListener: (listener) => {
      socket.setOnOpened(listener);
      return { remove: () => socket.setOnOpened(undefined) };
    },
    addOnMessageReceivedListener: (listener) => {
      socket.setOnMessage(listener);
      return { remove: () => socket.setOnMessage(undefined) };
    },
    addOnErrorListener: (listener) => {
      socket.setOnError((message) => listener(new Error(message)));
      return { remove: () => socket.setOnError(undefined) };
    },
    addOnClosedListener: (listener) => {
      socket.setOnClosed(listener);
      return { remove: () => socket.setOnClosed(undefined) };
    },
  };
}

const openNative = (url: string, headers?: Readonly<Record<string, string>>): NativeSocket =>
  headers !== undefined && Object.keys(headers).length > 0
    ? openHeaderSocket(url, headers)
    : new NitroWebSocket(url);
const openSocket = makeConstructor(openNative);
let tracedSocketCount = 0;
const shellRequestTag = JSON.stringify(ORCHESTRATION_V2_WS_METHODS.subscribeShell);

export const layer: Layer.Layer<Socket.WebSocketConstructor> = Layer.succeed(
  Socket.WebSocketConstructor,
  (url, options) => {
    if (!startupTraceIsActive()) return openSocket(url, options);
    const socketId = ++tracedSocketCount;
    markStartupPhase(`WebSocket opening #${socketId}`);
    // Hooks, not listeners: the adapter holds events until the session attaches its own.
    const socket = makeConstructor(openNative, {
      onOpened: () => markStartupPhase(`WebSocket opened #${socketId}`),
      onFirstMessage: () => markStartupPhase(`WebSocket first message #${socketId}`),
    })(url, options);
    const send = socket.send.bind(socket);
    let firstSend = true;
    socket.send = (data) => {
      if (firstSend) {
        firstSend = false;
        markStartupPhase(`WebSocket first send #${socketId}`);
      }
      if (!startupTraceIsActive()) {
        socket.send = send;
      } else if (typeof data === "string" && data.includes(shellRequestTag)) {
        socket.send = send;
        markStartupPhase(`WebSocket shell subscription sent #${socketId}`);
      }
      send(data);
    };
    return socket;
  },
);
