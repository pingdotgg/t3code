// oxlint-disable effecttsgo/global-fetch, effecttsgo/node-builtin-import -- real Node HTTP requests to the ephemeral test listener
import * as NodeBuffer from "node:buffer";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { FeishuRelayFrame, type FeishuInbound } from "@t3tools/contracts/pipelineFeishuProtocol";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";
import WebSocket from "ws";

import type { AttachmentStore } from "./attachments.ts";

import { startFeishuRelay, type FeishuTransport } from "./relay.ts";

const decodeFrame = Schema.decodeUnknownSync(Schema.fromJsonString(FeishuRelayFrame));

const token = "relay-test-token";

function event(id: string, question: string) {
  return {
    sender: { sender_type: "user", sender_id: { open_id: "ou_customer" } },
    message: {
      message_id: id,
      chat_id: "oc_product",
      chat_type: "group",
      message_type: "text",
      content: JSON.stringify({ text: question }),
      mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" } }],
    },
  };
}

describe("Feishu relay", () => {
  it("persists the offline ticket and acknowledges a Feishu replay only once", async () => {
    const replies: unknown[] = [];
    await using relay = await startFeishuRelay({
      host: "127.0.0.1",
      port: 0,
      databasePath: ":memory:",
      token,
      botOpenId: "ou_bot",
      transport: {
        reply: (reply) => {
          replies.push(reply);
          return Promise.resolve();
        },
        notify: () => Promise.resolve(),
      },
    });
    const inbound = event("om_offline", "@_user_1 Where is billing configured?");
    await Promise.all([relay.receive(inbound), relay.receive(inbound)]);
    expect(replies).toEqual([
      {
        messageId: "om_offline",
        replyInThread: true,
        text: expect.stringMatching(/^已收到并记入队列 #fsh_/),
        uuid: expect.stringMatching(/^[a-f0-9]{40}$/),
      },
    ]);
    const response = await fetch(new URL("/healthz", relay.url), {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(await response.json()).toEqual({ ok: true, macConnected: false, queuedCount: 1 });
  });
});

it("drains persistent tickets over an authenticated socket and forwards verified image uploads", async () => {
  await using directory = await NodeFSP.mkdtempDisposable(
    NodePath.join(NodeOS.tmpdir(), "feishu-relay-"),
  );
  const databasePath = NodePath.join(directory.path, "relay.sqlite");
  const replies: Array<Parameters<FeishuTransport["reply"]>[0]> = [];
  const uploads: Array<Parameters<AttachmentStore["put"]>[0]> = [];
  const image = NodeBuffer.Buffer.from("89504e470d0a1a0a00010203", "hex");
  const options = {
    host: "127.0.0.1",
    port: 0,
    databasePath,
    token,
    botOpenId: "ou_bot",
    allowlistOnly: true,
    allowedChatIds: ["oc_product"],
    noMentionChatIds: ["oc_product", "oc_blocked"],
    attachments: {
      put: (upload: Parameters<AttachmentStore["put"]>[0]) => {
        uploads.push(upload);
        return Promise.resolve("https://images.example.test/" + upload.key);
      },
    },
    transport: {
      reply: (reply: Parameters<FeishuTransport["reply"]>[0]) => {
        replies.push(reply);
        return Promise.resolve();
      },
      notify: () => Promise.resolve(),
      downloadImage: () => Promise.resolve(image),
    },
  };
  const plain = event("om_post", "How is checkout configured?");
  const post = {
    ...plain,
    message: {
      ...plain.message,
      message_type: "post",
      mentions: [],
      content: JSON.stringify({
        zh_cn: {
          title: "Checkout",
          content: [
            [
              { tag: "a", text: "How does checkout work?", href: "https://ignored.example.test" },
              { tag: "img", image_key: "img_screenshot" },
            ],
          ],
        },
      }),
    },
  };
  {
    await using relay = await startFeishuRelay(options);
    await relay.receive({ ...post, message: { ...post.message, chat_id: "oc_blocked" } });
    expect(replies).toHaveLength(0);
    await relay.receive(post);
    expect(replies).toHaveLength(1);
  }
  await using relay = await startFeishuRelay(options);
  await relay.receive(post);
  expect(replies).toHaveLength(1);
  const health = new URL("/healthz", relay.url);
  expect((await fetch(health)).status).toBe(401);
  expect(uploads).toEqual([
    expect.objectContaining({
      key: expect.stringMatching(/^pipeline\/[a-f0-9-]+\/screenshot-1\.png$/),
      headers: { "x-cos-acl": "public-read" },
      bytes: image,
    }),
  ]);

  const uploadUrl = new URL("/api/attachments", relay.url);
  const headers = { authorization: `Bearer ${token}` };
  for (const key of [
    "pipeline/123/screenshot.png",
    "pipeline/70e04eea-45f1-4c0b-966f-83ddf2ce966b/../secret",
    "pipeline/70e04eea-45f1-4c0b-966f-83ddf2ce966b/encoded%2Fpath.png",
    "pipeline/70e04eea-45f1-4c0b-966f-83ddf2ce966b/invalid.png\n",
    "other/70e04eea-45f1-4c0b-966f-83ddf2ce966b/screenshot.png",
  ]) {
    uploadUrl.searchParams.set("key", key);
    const response = await fetch(uploadUrl, { method: "PUT", headers, body: image });
    expect(response.status).toBe(400);
  }
  expect(uploads).toHaveLength(1);
  const key = "pipeline/70e04eea-45f1-4c0b-966f-83ddf2ce966b/screenshot.png";
  uploadUrl.searchParams.set("key", key);
  const upload = await fetch(uploadUrl, { method: "PUT", headers, body: image });
  expect(upload.status).toBe(201);
  expect(await upload.json()).toEqual({ key, publicUrl: "https://images.example.test/" + key });
  expect(uploads[1]?.headers).toEqual({ "x-cos-acl": "public-read" });

  const endpoint = new URL("/api/feishu-relay/ws?role=mac-client", relay.url);
  endpoint.protocol = "ws:";
  const denied = new WebSocket(endpoint);
  const denial = Promise.withResolvers<number | undefined>();
  denied.on("error", () => {});
  denied.once("unexpected-response", (_request, response) => {
    denial.resolve(response.statusCode);
    denied.terminate();
  });
  expect(await denial.promise).toBe(401);

  const socket = new WebSocket(endpoint, { headers });
  const answer = Promise.withResolvers<void>();
  const drained = Promise.withResolvers<FeishuInbound>();
  socket.on("error", (error) => {
    answer.reject(error);
    drained.reject(error);
  });
  socket.on("message", (bytes) => {
    const frame = decodeFrame(bytes.toString());
    if (frame.type === "feishu.inbound") drained.resolve(frame.item);
    if (frame.type === "feishu.status" && frame.queuedCount === 0) answer.resolve();
  });
  const item = await drained.promise;
  expect(item).toMatchObject({
    messageId: "om_post",
    text: "Checkout\nHow does checkout work?",
    attachments: [
      {
        imageKey: "img_screenshot",
        url: expect.stringContaining("https://images.example.test/pipeline/"),
      },
    ],
  });
  socket.send(
    JSON.stringify({
      type: "feishu.reply",
      ticketId: item.id,
      messageId: item.messageId,
      replyText: "<at id=all> " + "🧪".repeat(3100),
      replyInThread: true,
    }),
  );
  await answer.promise;
  const status = await fetch(health, { headers });
  expect(await status.json()).toEqual({ ok: true, macConnected: true, queuedCount: 0 });
  expect(
    replies.slice(1).map(({ text, replyInThread }) => [Array.from(text).length, replyInThread]),
  ).toEqual([
    [3000, true],
    [112, true],
  ]);
  expect(replies[1]?.text).toContain("＜at id=all>");
  expect(replies[1]?.uuid).not.toBe(replies[2]?.uuid);

  const late = Promise.withResolvers<FeishuInbound>();
  socket.on("message", (bytes) => {
    const frame = decodeFrame(bytes.toString());
    if (frame.type === "feishu.inbound" && frame.item.messageId === "om_late")
      late.resolve(frame.item);
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let lateItem: FeishuInbound;
  try {
    await relay.receive(event("om_late", "Waiting for a Mac reply"));
    lateItem = await late.promise;
    expect(replies).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(replies[3]).toMatchObject({
      messageId: "om_late",
      replyInThread: true,
      text: expect.stringContaining("已收到并记入队列 #" + lateItem.id),
    });
  } finally {
    vi.useRealTimers();
  }
  expect(await (await fetch(health, { headers })).json()).toMatchObject({ queuedCount: 1 });
  const caughtUp = Promise.withResolvers<void>();
  socket.on("message", (bytes) => {
    const frame = decodeFrame(bytes.toString());
    if (frame.type === "feishu.status" && frame.queuedCount === 0) caughtUp.resolve();
  });
  socket.send(
    JSON.stringify({
      type: "feishu.reply",
      ticketId: lateItem.id,
      messageId: lateItem.messageId,
      replyText: "Late answer",
      replyInThread: true,
    }),
  );
  await caughtUp.promise;
  expect(replies[4]).toMatchObject({
    messageId: "om_late",
    text: "Late answer",
    replyInThread: true,
  });
});
