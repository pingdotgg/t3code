import {
  Client,
  defaultHttpInstance,
  EventDispatcher,
  LoggerLevel,
  WSClient,
} from "@larksuiteoapi/node-sdk";

import { readAttachment } from "./attachments.ts";
import type { FeishuTransport } from "./relay.ts";

const noop = () => undefined;
const silentLogger = { debug: noop, trace: noop, info: noop, warn: noop, error: noop };

export function makeFeishuTransport(options: {
  readonly appId: string;
  readonly appSecret: string;
  readonly domain?: string;
  readonly verificationToken?: string;
  readonly encryptKey?: string;
  readonly onError: (stage: string) => void;
}) {
  defaultHttpInstance.defaults.timeout = 10_000;
  defaultHttpInstance.defaults.maxRedirects = 0;
  const sdk = {
    appId: options.appId,
    appSecret: options.appSecret,
    ...(options.domain === undefined ? {} : { domain: options.domain }),
    logger: silentLogger,
    loggerLevel: LoggerLevel.fatal,
  };
  const client = new Client(sdk);
  const transport: FeishuTransport = {
    async reply({ messageId, replyInThread, text, uuid }) {
      const result = await client.im.v1.message.reply({
        path: { message_id: messageId },
        data: {
          msg_type: "text",
          content: JSON.stringify({ text }),
          reply_in_thread: replyInThread,
          uuid,
        },
      });
      if (result.code !== 0) throw new Error("Feishu reply failed");
    },
    async notify({ receiveId, receiveType, text, uuid }) {
      const result = await client.im.v1.message.create({
        params: { receive_id_type: receiveType },
        data: { receive_id: receiveId, msg_type: "text", content: JSON.stringify({ text }), uuid },
      });
      if (result.code !== 0) throw new Error("Feishu notification failed");
    },
    async downloadImage(messageId, imageKey) {
      const image = await client.im.v1.messageResource.get({
        params: { type: "image" },
        path: { message_id: messageId, file_key: imageKey },
      });
      return readAttachment(image.getReadableStream());
    },
  };

  return {
    transport,
    start(receive: (event: unknown) => Promise<void>) {
      const ws = new WSClient({
        ...sdk,
        handshakeTimeoutMs: 10_000,
        onError: () => options.onError("feishu-connection"),
      });
      const pending = new Set<Promise<void>>();
      let stopped = false;
      const dispatcher = new EventDispatcher({
        ...sdk,
        ...(options.verificationToken === undefined
          ? {}
          : { verificationToken: options.verificationToken }),
        ...(options.encryptKey === undefined ? {} : { encryptKey: options.encryptKey }),
      }).register({
        "im.message.receive_v1": (event: unknown) => {
          if (stopped) return;
          const delivery = receive(event)
            .catch(() => options.onError("feishu-intake"))
            .finally(() => pending.delete(delivery));
          pending.add(delivery);
        },
      });
      ws.start({ eventDispatcher: dispatcher }).catch(() => options.onError("feishu-start"));
      return async () => {
        stopped = true;
        ws.close({ force: true });
        await Promise.all(pending);
      };
    },
  };
}
