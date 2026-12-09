import type {
  DesktopBridge,
  DesktopGatewayHttpEvent,
  DesktopGatewaySocketEvent,
} from "@t3tools/contracts";

import { GATEWAY_HTTP_CHANNEL, GATEWAY_SOCKET_CHANNEL } from "../ipc/channels.ts";

type GatewayTransportBridge = Pick<NonNullable<DesktopBridge["gateway"]>, "fetch" | "openSocket">;

/**
 * The preload's half of the gateway transport. Each request and socket gets a message port of
 * its own, which stays on this side of the bridge: the page is handed functions, and the host
 * ends its side when the port closes.
 */
export const makeGatewayTransportBridge = (
  post: (channel: string, message: unknown, ports: Array<MessagePort>) => void,
): GatewayTransportBridge => ({
  fetch: (request, handlers) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = ({ data }: MessageEvent<DesktopGatewayHttpEvent>) => {
      if (data.t === "head") return handlers.onHead(data);
      if (data.t === "chunk") return handlers.onChunk(data.data);
      port1.close();
      if (data.t === "end") handlers.onEnd();
      else handlers.onError();
    };
    post(GATEWAY_HTTP_CHANNEL, request, [port2]);
    return {
      ack: () => port1.postMessage({ t: "ack" }),
      cancel: () => port1.postMessage({ t: "cancel" }),
    };
  },
  openSocket: (request, handlers) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = ({ data }: MessageEvent<DesktopGatewaySocketEvent>) => {
      if (data.t === "open") return handlers.onOpen(data.protocol);
      if (data.t === "message") return handlers.onMessage(data.data);
      port1.close();
      handlers.onClose(data.code, data.reason);
    };
    post(GATEWAY_SOCKET_CHANNEL, request, [port2]);
    return {
      send: (data) => port1.postMessage({ t: "send", data }),
      close: (code, reason) =>
        port1.postMessage({
          t: "close",
          ...(code === undefined ? {} : { code }),
          ...(reason === undefined ? {} : { reason }),
        }),
      ack: () => port1.postMessage({ t: "ack" }),
    };
  },
});
