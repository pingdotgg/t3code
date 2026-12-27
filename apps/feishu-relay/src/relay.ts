// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- standalone Node HTTP, WebSocket and SQLite adapter
import * as NodeBuffer from "node:buffer";
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeSqlite from "node:sqlite";

import {
  FEISHU_RELAY_HEALTH_PATH,
  FEISHU_RELAY_MAX_FRAME,
  FEISHU_RELAY_WS_PATH,
  FeishuAttachment,
  FeishuInbound,
  FeishuMacFrame,
  type FeishuRelayFrame,
} from "@t3tools/contracts/pipelineFeishuProtocol";
import * as Schema from "effect/Schema";
import WebSocket, { WebSocketServer } from "ws";

import {
  type AttachmentStore,
  imageMediaType,
  mirroredImageKey,
  storeAttachment,
  uploadAttachment,
} from "./attachments.ts";
import { type FeishuIntakeRules, hash, parseInbound, replyChunks } from "./message.ts";

const SEEN_TTL_MS = 30 * 60_000;
const SEEN_CAP = 4096;
const IN_FLIGHT = 12;
const decodeMac = Schema.decodeUnknownOption(Schema.fromJsonString(FeishuMacFrame));
const decodeItem = Schema.decodeUnknownSync(Schema.fromJsonString(FeishuInbound));
const validAttachment = Schema.is(FeishuAttachment);

type OutboundChunk = { readonly text: string; readonly uuid: string };
export interface FeishuTransport {
  readonly reply: (
    input: OutboundChunk & {
      readonly messageId: string;
      readonly replyInThread: boolean;
    },
  ) => Promise<void>;
  readonly notify: (
    input: OutboundChunk & {
      readonly receiveId: string;
      readonly receiveType: "chat_id" | "union_id";
    },
  ) => Promise<void>;
  readonly downloadImage?: (messageId: string, imageKey: string) => Promise<NodeBuffer.Buffer>;
}

interface RelayOptions extends FeishuIntakeRules {
  readonly host: string;
  readonly port: number;
  readonly databasePath: string;
  readonly token: string;
  readonly transport: FeishuTransport;
  readonly attachments?: AttachmentStore;
  readonly onlineReplyTimeoutMs?: number;
  readonly now?: () => number;
  readonly onError?: (stage: string) => void;
}

interface Delivery {
  readonly item: FeishuInbound;
  replying: boolean;
}

function frameText(data: import("ws").RawData) {
  if (data instanceof ArrayBuffer) return NodeBuffer.Buffer.from(data).toString();
  return Array.isArray(data) ? NodeBuffer.Buffer.concat(data).toString() : data.toString();
}

function json(response: NodeHttp.ServerResponse, status: number, body?: object) {
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
  });
  response.end(body === undefined ? undefined : JSON.stringify(body));
}

export async function startFeishuRelay(options: RelayOptions) {
  const { transport, attachments } = options;
  if (!options.token || !options.botOpenId) throw new Error("Relay authentication is required");
  const now = options.now ?? Date.now;
  const tokenHash = NodeBuffer.Buffer.from(hash("Bearer " + options.token), "hex");
  const authorized = (request: NodeHttp.IncomingMessage) =>
    NodeCrypto.timingSafeEqual(
      tokenHash,
      NodeBuffer.Buffer.from(hash(request.headers.authorization ?? ""), "hex"),
    );
  const db = new NodeSqlite.DatabaseSync(options.databasePath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS feishu_queue (
      id TEXT PRIMARY KEY NOT NULL,
      message_id TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      item_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'received', 'answered')),
      acknowledged INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE INDEX IF NOT EXISTS feishu_queue_status ON feishu_queue(status, created_at, id);
  `);
  const insert = db.prepare(
    "INSERT OR IGNORE INTO feishu_queue (id, message_id, created_at, item_json) VALUES (?, ?, ?, ?)",
  );
  const saveItem = db.prepare("UPDATE feishu_queue SET item_json = ? WHERE id = ?");
  const select = db.prepare(
    "SELECT item_json FROM feishu_queue WHERE status = 'queued' ORDER BY created_at, id LIMIT ?",
  );
  const unacknowledged = db.prepare(
    "SELECT item_json FROM feishu_queue WHERE status = 'queued' AND acknowledged = 0 ORDER BY created_at, id LIMIT ?",
  );
  const count = db.prepare("SELECT count(*) AS count FROM feishu_queue WHERE status = 'queued'");
  const find = db.prepare("SELECT status, acknowledged FROM feishu_queue WHERE id = ?");
  const update = db.prepare("UPDATE feishu_queue SET status = ? WHERE id = ?");
  const markAck = db.prepare("UPDATE feishu_queue SET acknowledged = 1 WHERE id = ?");

  const seen = new Map<string, number>();
  const active = new Map<string, Delivery>();
  const ackTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const acknowledgements = new Map<string, Promise<void>>();
  const preparing = new Set<string>();
  const tasks = new Set<Promise<void>>();
  const notifications = new Map<string, Promise<void>>();
  let mac: WebSocket | undefined;
  let closing = false;
  let pong = true;

  function remember(messageId: string, time: number) {
    for (const [id, expiration] of seen) {
      if (expiration > time) break;
      seen.delete(id);
    }
    if (seen.has(messageId)) return false;
    if (seen.size >= SEEN_CAP) {
      const oldest = seen.keys().next();
      if (!oldest.done) seen.delete(oldest.value);
    }
    seen.set(messageId, time + SEEN_TTL_MS);
    return true;
  }

  function supervise(task: Promise<void>, stage: string) {
    const tracked = task.catch(() => options.onError?.(stage)).finally(() => tasks.delete(tracked));
    tasks.add(tracked);
  }

  const connected = () => mac?.readyState === WebSocket.OPEN;
  const queuedCount = () => Number(count.get()?.count ?? 0);
  function send(frame: FeishuRelayFrame) {
    if (connected())
      mac?.send(JSON.stringify(frame), (error) => {
        if (error) options.onError?.("socket-write");
      });
  }
  const sendStatus = () => send({ type: "feishu.status", queuedCount: queuedCount() });

  async function postReply(
    item: FeishuInbound,
    text: string,
    kind: "ack" | "answer",
    replyInThread: boolean,
  ) {
    for (const chunk of replyChunks(text, `${kind}:${item.messageId}`)) {
      await transport.reply({ messageId: item.messageId, replyInThread, ...chunk });
    }
  }

  function acknowledge(item: FeishuInbound) {
    const ongoing = acknowledgements.get(item.id);
    if (ongoing) return ongoing;
    const row = find.get(item.id);
    if (row?.status !== "queued" || row.acknowledged) return Promise.resolve();
    const task = postReply(
      item,
      `已收到并记入队列 #${item.id}，开发机上线后自动同步处理`,
      "ack",
      true,
    )
      .then(() => {
        markAck.run(item.id);
      })
      .finally(() => {
        acknowledgements.delete(item.id);
      });
    acknowledgements.set(item.id, task);
    return task;
  }

  function cancelAckTimer(id: string) {
    clearTimeout(ackTimers.get(id));
    ackTimers.delete(id);
  }

  function scheduleAck(item: FeishuInbound) {
    if (ackTimers.has(item.id) || find.get(item.id)?.acknowledged) return;
    ackTimers.set(
      item.id,
      setTimeout(() => {
        ackTimers.delete(item.id);
        supervise(acknowledge(item), "topic-ack");
      }, options.onlineReplyTimeoutMs ?? 15_000),
    );
  }

  function acknowledgeOfflineQueue() {
    if (closing || connected()) return;
    for (const row of unacknowledged.all(IN_FLIGHT)) {
      const item = decodeItem(row.item_json);
      if (!active.get(item.id)?.replying) {
        cancelAckTimer(item.id);
        supervise(acknowledge(item), "topic-ack");
      }
    }
  }

  function drain() {
    if (!connected() || closing || active.size >= IN_FLIGHT) return;
    const rows = select.all(IN_FLIGHT + preparing.size);
    for (const row of rows) {
      const item = decodeItem(row.item_json);
      if (active.has(item.id) || preparing.has(item.id)) continue;
      scheduleAck(item);
      active.set(item.id, { item, replying: false });
      send({ type: "feishu.inbound", item });
      if (active.size >= IN_FLIGHT) break;
    }
  }

  async function mirrorImages(item: FeishuInbound) {
    if (!attachments || !transport.downloadImage || item.attachments.length === 0) return;
    preparing.add(item.id);
    try {
      const mirrored = [];
      for (const image of item.attachments) {
        try {
          const bytes = await transport.downloadImage(item.messageId, image.imageKey);
          const contentType = imageMediaType(bytes);
          if (!contentType) {
            mirrored.push(image);
            continue;
          }
          const key = mirroredImageKey(item.messageId, image.imageKey, image.name, contentType);
          const url = await storeAttachment(attachments, key, bytes, contentType);
          const attachment = { ...image, url, name: key.slice(key.lastIndexOf("/") + 1) };
          mirrored.push(validAttachment(attachment) ? attachment : image);
        } catch {
          options.onError?.("attachment-mirror");
          mirrored.push(image);
        }
      }
      saveItem.run(JSON.stringify({ ...item, attachments: mirrored }), item.id);
    } finally {
      preparing.delete(item.id);
    }
  }

  async function receive(raw: unknown) {
    if (closing) return;
    const time = now();
    const item = parseInbound(raw, options, time);
    if (!item || !remember(item.messageId, time)) return;
    if (insert.run(item.id, item.messageId, item.createdAt, JSON.stringify(item)).changes === 0) {
      if (!connected()) await acknowledge(item);
      return;
    }
    const online = connected();
    if (online) scheduleAck(item);
    const offlineAck = online ? Promise.resolve() : acknowledge(item);
    // Keep the intake recoverable even when Feishu's download endpoint is unavailable.
    const results = await Promise.allSettled([offlineAck, mirrorImages(item)]);
    sendStatus();
    drain();
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
  }

  async function processFrame(frame: FeishuMacFrame, socket: WebSocket) {
    if (socket !== mac) return;
    if (frame.type === "feishu.notify") {
      const receiveId = frame.chatId ?? frame.unionId ?? options.ownerUnionId;
      const receiveType = frame.chatId ? "chat_id" : "union_id";
      let ok = false;
      if (receiveId) {
        const key = `notify:${receiveType}:${receiveId}:${frame.dedupeKey}`;
        const sendNotification = async () => {
          for (const chunk of replyChunks(frame.text, key)) {
            await transport.notify({ receiveId, receiveType, ...chunk });
          }
        };
        let task = notifications.get(key);
        if (!task) {
          task = sendNotification().finally(() => {
            notifications.delete(key);
          });
          notifications.set(key, task);
        }
        try {
          await task;
          ok = true;
        } catch {
          options.onError?.("notification");
        }
      }
      if (socket === mac) send({ type: "feishu.notify.result", dedupeKey: frame.dedupeKey, ok });
      return;
    }

    const delivery = active.get(frame.ticketId);
    if (!delivery || delivery.replying || delivery.item.messageId !== frame.messageId) return;
    delivery.replying = true;
    cancelAckTimer(frame.ticketId);
    try {
      await acknowledgements.get(frame.ticketId)?.catch(() => options.onError?.("topic-ack"));
      if (frame.type === "feishu.reply") {
        await postReply(delivery.item, frame.replyText, "answer", frame.replyInThread);
      }
      update.run(frame.type === "feishu.reply" ? "answered" : "received", frame.ticketId);
    } catch (cause) {
      await acknowledge(delivery.item).catch(() => options.onError?.("topic-ack"));
      socket.close(1011);
      throw cause;
    } finally {
      active.delete(frame.ticketId);
    }
    sendStatus();
    drain();
  }

  const server = NodeHttp.createServer((request, response) => {
    if (!authorized(request)) return json(response, 401);
    const url = URL.parse(request.url ?? "/", "http://relay.invalid");
    if (!url || url.origin !== "http://relay.invalid") return json(response, 400);
    if (request.method === "GET" && url.pathname === FEISHU_RELAY_HEALTH_PATH) {
      return json(response, 200, {
        ok: true,
        macConnected: connected(),
        queuedCount: queuedCount(),
      });
    }
    if (request.method === "PUT" && url.pathname === "/api/attachments") {
      if (!attachments) return json(response, 503);
      supervise(
        uploadAttachment(attachments, request, url).then(
          ({ status, body }) => json(response, status, body),
          () => {
            options.onError?.("attachment-upload");
            if (!response.destroyed) json(response, 502);
          },
        ),
        "attachment-response",
      );
      return;
    }
    return json(response, 404);
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: FEISHU_RELAY_MAX_FRAME });
  server.on("upgrade", (request, socket, head) => {
    if (!authorized(request)) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    const url = URL.parse(request.url ?? "/", "http://relay.invalid");
    if (
      url?.origin !== "http://relay.invalid" ||
      url.pathname !== FEISHU_RELAY_WS_PATH ||
      url.searchParams.get("role") !== "mac-client"
    ) {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }
    if (mac || closing) {
      socket.end("HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n");
      return;
    }
    wss.handleUpgrade(request, socket, head, (client) => {
      mac = client;
      pong = true;
      client.on("pong", () => {
        pong = true;
      });
      client.on("error", () => options.onError?.("socket"));
      client.on("message", (data, isBinary) => {
        const decoded = isBinary ? undefined : decodeMac(frameText(data));
        if (decoded?._tag !== "Some") {
          client.close(1008);
          return;
        }
        supervise(processFrame(decoded.value, client), "topic-reply");
      });
      client.once("close", () => {
        mac = undefined;
        for (const [id, delivery] of active) {
          cancelAckTimer(id);
          if (delivery.replying) continue;
          active.delete(id);
          if (!closing) supervise(acknowledge(delivery.item), "topic-ack");
        }
        acknowledgeOfflineQueue();
      });
      sendStatus();
      drain();
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port, options.host, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (cause) {
    wss.close();
    db.close();
    throw cause;
  }
  server.on("error", () => options.onError?.("http-server"));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Relay requires a TCP listener");
  acknowledgeOfflineQueue();
  const heartbeat = setInterval(() => {
    if (!mac || !connected()) {
      acknowledgeOfflineQueue();
      return;
    }
    if (!pong) mac.terminate();
    else {
      pong = false;
      mac.ping();
      sendStatus();
    }
  }, 25_000).unref();

  return {
    url: `http://${address.family === "IPv6" ? "[" + address.address + "]" : address.address}:${address.port}`,
    receive,
    async [Symbol.asyncDispose]() {
      closing = true;
      clearInterval(heartbeat);
      for (const id of ackTimers.keys()) cancelAckTimer(id);
      mac?.terminate();
      wss.close();
      const stopped = new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      server.closeAllConnections();
      await Promise.allSettled([...tasks, ...acknowledgements.values()]);
      try {
        await stopped;
      } finally {
        db.close();
      }
    },
  };
}
