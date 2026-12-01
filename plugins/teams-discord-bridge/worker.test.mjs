import * as NodeAssert from "node:assert/strict";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";
import * as NodeTest from "node:test";
import { discordChannel, teamsChannel } from "./worker.mjs";

NodeTest.test("Discord polls and posts only in the configured channel", async () => {
  const channelId = "123456789012345678";
  const userId = "123456789012345679";
  const calls = [];
  const channel = discordChannel(
    { channelId, userIds: [userId], token: "mock" },
    async (url, init) => {
      calls.push({ url, ...init });
      if (init.method === "POST") return new Response(null, { status: 201 });
      const message = {
        id: "123456789012345680",
        channel_id: channelId,
        content: "t3 status",
        author: { id: userId },
      };
      return Response.json([
        message,
        { ...message, channel_id: "other" },
        { ...message, content: "private prompt" },
        { ...message, author: { id: "other" } },
        { ...message, author: { id: userId, bot: true } },
        { ...message, webhook_id: "webhook" },
      ]);
    },
  );
  NodeAssert.deepEqual(
    (await channel.read()).map(({ command }) => command),
    ["t3 status"],
  );
  await channel.send("T3 Code needs approval.");
  NodeAssert.equal(
    calls[0].url,
    `https://discord.com/api/v10/channels/${channelId}/messages?limit=25`,
  );
  NodeAssert.equal(calls[1].url, `https://discord.com/api/v10/channels/${channelId}/messages`);
  NodeAssert.equal(calls[1].headers.Authorization, "Bot mock");
  NodeAssert.equal(calls[1].redirect, "error");
  NodeAssert.deepEqual(JSON.parse(calls[1].body), {
    content: "T3 Code needs approval.",
    allowed_mentions: { parse: [] },
  });
});

NodeTest.test("Teams scopes Graph polling and posts only to its configured workflow", async () => {
  const config = {
    clientId: "00000000-0000-0000-0000-000000000001",
    tenantId: "00000000-0000-0000-0000-000000000002",
    teamId: "00000000-0000-0000-0000-000000000003",
    userIds: ["00000000-0000-0000-0000-000000000004"],
    clientSecret: "mock",
    channelId: "19:configured@thread.tacv2",
    workflowUrl: "https://test.logic.azure.com/mock?sig=secret",
  };
  const calls = [];
  const channel = teamsChannel(config, async (url, init) => {
    calls.push({ url, ...init });
    if (url === config.workflowUrl) return new Response(null, { status: 202 });
    if (url.startsWith("https://login.microsoftonline.com/")) {
      return Response.json({ access_token: "mock-graph", expires_in: 3600 });
    }
    NodeAssert.ok(url.startsWith("https://graph.microsoft.com/"));
    const user = { id: config.userIds[0], userIdentityType: "aadUser" };
    const channelIdentity = { teamId: config.teamId, channelId: config.channelId };
    const message = {
      id: "1234",
      createdDateTime: "2026-01-01T00:00:00Z",
      messageType: "message",
      channelIdentity,
      from: { user },
      body: { content: "<p>t3 latest</p>", contentType: "html" },
    };
    return Response.json({
      value: [
        message,
        { ...message, from: { user: { ...user, tenantId: "other" } } },
        { ...message, channelIdentity: { ...channelIdentity, channelId: "other" } },
        { ...message, deletedDateTime: message.createdDateTime },
        { ...message, from: { user, application: { id: config.userIds[0] } } },
      ],
    });
  });
  NodeAssert.deepEqual(
    (await channel.read()).map(({ command }) => command),
    ["t3 latest"],
  );
  await channel.read();
  await channel.send("T3 Code run completed.");
  NodeAssert.equal(calls.length, 4);
  NodeAssert.equal(
    calls[0].url,
    `https://login.microsoftonline.com/${config.tenantId}/oauth2/v2.0/token`,
  );
  NodeAssert.equal(
    calls[1].url,
    `https://graph.microsoft.com/v1.0/teams/${config.teamId}/channels/${encodeURIComponent(config.channelId)}/messages?$top=25`,
  );
  NodeAssert.equal(calls[1].headers.Authorization, "Bearer mock-graph");
  NodeAssert.equal(calls[3].url, config.workflowUrl);
  NodeAssert.equal(calls[3].headers.Authorization, undefined);
  const card = JSON.parse(calls[3].body);
  NodeAssert.equal(card.attachments[0].content.body[0].text, "T3 Code run completed.");
});

NodeTest.test(
  "the package worker subscribes, replies to a command, and forwards a milestone",
  async (t) => {
    const stateDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-bridge-worker-"));
    t.after(() => NodeFSP.rm(stateDir, { recursive: true, force: true }));
    const channelId = "123456789012345678";
    const userId = "123456789012345679";
    await NodeFSP.writeFile(
      NodePath.join(stateDir, "teams-discord-bridge.json"),
      JSON.stringify({
        discord: { token: "mock", channelId, userIds: [userId], threadIds: ["chosen"] },
      }),
      { mode: 0o600 },
    );
    const mockSource = `
import { parentPort as mockPort } from "node:worker_threads";
const schedule = setInterval;
globalThis.setInterval = (fn) => schedule(fn, 10);
let message;
globalThis.fetch = async (url, init) => {
  if (new URL(url).hostname !== "discord.com") throw new Error("Unexpected HTTP target");
  if (init.method === "POST") {
    mockPort.postMessage({ sent: JSON.parse(init.body).content });
    return new Response(null, { status: 201 });
  }
  message ??= {
    id: (BigInt(Date.now() - 1420070400000) << 22n).toString(),
    channel_id: ${JSON.stringify(channelId)},
    author: { id: ${JSON.stringify(userId)} },
    content: "t3 status",
  };
  return Response.json([message]);
};
`;
    const source =
      mockSource + (await NodeFSP.readFile(new URL("./worker.mjs", import.meta.url), "utf8"));
    const worker = new NodeWorkerThreads.Worker(
      new URL(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`),
      { workerData: { stateDir }, env: {}, execArgv: [] },
    );
    t.after(() => worker.terminate());
    const sent = new Set();
    for await (const [message] of NodeEvents.on(worker, "message", {
      signal: AbortSignal.timeout(4_000),
    })) {
      if (message.subscribe) {
        NodeAssert.deepEqual(message.subscribe, ["chosen"]);
        worker.postMessage("subscribed", []);
        worker.postMessage(
          { threadId: "outside", type: "thread.run_settled", outcome: "failed" },
          [],
        );
        worker.postMessage(
          { threadId: "chosen", type: "thread.run_settled", outcome: "completed" },
          [],
        );
      }
      if (message.sent) sent.add(message.sent);
      if (sent.size >= 2) break;
    }
    NodeAssert.deepEqual([...sent].sort(), [
      "T3 Code run completed.",
      "The T3 Code bridge is active for this channel.",
    ]);
  },
);
