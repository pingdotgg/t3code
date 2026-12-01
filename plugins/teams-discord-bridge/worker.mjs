import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";

const { parentPort, workerData } = NodeWorkerThreads;

const SNOWFLAKE = /^\d{17,20}$/;
const GUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const THREAD_ID = /^[A-Za-z0-9._:-]{1,120}$/;
const CHANNEL = /^19:[A-Za-z0-9_.-]{1,128}@thread\.tacv2$/;
const SECRET = /^[^\r\n\0]{1,2048}$/;
const CONFIG_LIMIT = 32 * 1024;
const RESPONSE_LIMIT = 2 * 1024 * 1024;
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const valid = (pattern, value) => typeof value === "string" && pattern.test(value);
const list = (pattern, values) =>
  Array.isArray(values) &&
  values.length > 0 &&
  values.length <= 64 &&
  values.every((value) => valid(pattern, value));
const command = (text) => (text === "t3 status" || text === "t3 latest" ? text : null);

function workflowUrl(value) {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.hash &&
      (url.hostname.endsWith(".logic.azure.com") ||
        url.hostname.endsWith(".environment.api.powerplatform.com"))
    );
  } catch {
    return false;
  }
}

async function readConfig(stateDir) {
  const file = await NodeFSP.open(
    NodePath.join(stateDir, "teams-discord-bridge.json"),
    NodeFS.constants.O_RDONLY |
      (NodeFS.constants.O_NOFOLLOW ?? 0) |
      (NodeFS.constants.O_NONBLOCK ?? 0),
  );
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.size > CONFIG_LIMIT ||
      (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))
    ) {
      throw new Error("Invalid configuration file");
    }
    const buffer = Buffer.alloc(CONFIG_LIMIT + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > CONFIG_LIMIT) throw new Error("Invalid configuration file");
    const config = JSON.parse(buffer.toString("utf8", 0, length));
    if (!object(config) || (!config.discord && !config.teams)) throw new Error("Missing service");
    const { discord, teams } = config;
    if (
      discord !== undefined &&
      (!object(discord) ||
        !valid(SECRET, discord.token) ||
        !valid(SNOWFLAKE, discord.channelId) ||
        !list(SNOWFLAKE, discord.userIds) ||
        !list(THREAD_ID, discord.threadIds))
    )
      throw new Error("Invalid Discord configuration");
    if (
      teams !== undefined &&
      (!object(teams) ||
        !valid(GUID, teams.clientId) ||
        !valid(GUID, teams.tenantId) ||
        !valid(GUID, teams.teamId) ||
        !valid(SECRET, teams.clientSecret) ||
        !valid(CHANNEL, teams.channelId) ||
        !list(GUID, teams.userIds) ||
        !list(THREAD_ID, teams.threadIds) ||
        !workflowUrl(teams.workflowUrl))
    )
      throw new Error("Invalid Teams configuration");
    return config;
  } finally {
    await file.close();
  }
}

async function request(fetcher, url, init, json = true) {
  const response = await fetcher(url, {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok || !json) {
    await response.body?.cancel();
    if (!response.ok) throw new Error("Bridge HTTP request failed");
    return;
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Bridge response was empty");
  const decoder = new TextDecoder("utf8", { fatal: true });
  let content = "";
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > RESPONSE_LIMIT) throw new Error("Bridge response exceeded size limit");
      content += decoder.decode(value, { stream: true });
    }
    return JSON.parse(content + decoder.decode());
  } finally {
    await reader.cancel();
  }
}

export function discordChannel(config, fetcher = fetch) {
  const url = `https://discord.com/api/v10/channels/${config.channelId}/messages`;
  const headers = { Authorization: `Bot ${config.token}`, "Content-Type": "application/json" };
  const users = new Set(config.userIds);
  return {
    threadIds: config.threadIds,
    async read() {
      const messages = await request(fetcher, url + "?limit=25", { headers });
      if (!Array.isArray(messages) || messages.length > 25)
        throw new Error("Invalid Discord response");
      return messages.flatMap((message) => {
        if (
          !valid(SNOWFLAKE, message?.id) ||
          message.channel_id !== config.channelId ||
          message.webhook_id != null ||
          message.author?.bot ||
          !users.has(message.author?.id)
        )
          return [];
        const action = command(typeof message.content === "string" ? message.content.trim() : null);
        return action === null
          ? []
          : [
              {
                id: message.id,
                createdAt: Number(BigInt(message.id) >> 22n) + 1_420_070_400_000,
                command: action,
              },
            ];
      });
    },
    async send(content) {
      await request(
        fetcher,
        url,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
        },
        false,
      );
    },
  };
}

export function teamsChannel(config, fetcher = fetch) {
  const tokenUrl = `https://login.microsoftonline.com/${config.tenantId}/oauth2/v2.0/token`;
  const messagesUrl = `https://graph.microsoft.com/v1.0/teams/${config.teamId}/channels/${encodeURIComponent(config.channelId)}/messages?$top=25`;
  const users = new Set(config.userIds.map((id) => id.toLowerCase()));
  let token;
  return {
    threadIds: config.threadIds,
    async read() {
      if (!token || Date.now() >= token.expiresAt) {
        const result = await request(fetcher, tokenUrl, {
          method: "POST",
          body: new URLSearchParams({
            client_id: config.clientId,
            client_secret: config.clientSecret,
            grant_type: "client_credentials",
            scope: "https://graph.microsoft.com/.default",
          }),
        });
        if (!valid(SECRET, result?.access_token) || !Number.isFinite(result.expires_in)) {
          throw new Error("Invalid Microsoft Graph token response");
        }
        token = {
          value: result.access_token,
          expiresAt: Date.now() + Math.max(0, result.expires_in - 60) * 1000,
        };
      }
      const { value } = await request(fetcher, messagesUrl, {
        headers: { Authorization: `Bearer ${token.value}` },
      });
      if (!Array.isArray(value) || value.length > 25)
        throw new Error("Invalid Microsoft Graph response");
      return value.flatMap((message) => {
        const user = message?.from?.user;
        const channel = message?.channelIdentity;
        if (
          message?.messageType !== "message" ||
          message.deletedDateTime ||
          message.from?.application ||
          !valid(GUID, channel?.teamId) ||
          channel.teamId.toLowerCase() !== config.teamId.toLowerCase() ||
          channel.channelId !== config.channelId ||
          user?.userIdentityType !== "aadUser" ||
          (user.tenantId != null &&
            (!valid(GUID, user.tenantId) ||
              user.tenantId.toLowerCase() !== config.tenantId.toLowerCase())) ||
          !valid(GUID, user.id) ||
          !users.has(user.id.toLowerCase()) ||
          typeof message.id !== "string" ||
          typeof message.body?.content !== "string"
        )
          return [];
        const text = message.body.content.trim();
        const plain =
          message.body.contentType === "text"
            ? text
            : /^(?:<p>|<div>)(t3 (?:status|latest))(?:<\/p>|<\/div>)$/.exec(text)?.[1];
        const action = command(plain);
        return action === null
          ? []
          : [
              {
                id: message.id,
                createdAt: Date.parse(message.createdDateTime),
                command: action,
              },
            ];
      });
    },
    async send(text) {
      await request(
        fetcher,
        config.workflowUrl,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            type: "message",
            attachments: [
              {
                contentType: "application/vnd.microsoft.card.adaptive",
                content: {
                  $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
                  type: "AdaptiveCard",
                  version: "1.2",
                  body: [{ type: "TextBlock", text, wrap: true }],
                },
              },
            ],
          }),
        },
        false,
      );
    },
  };
}

function notification(event) {
  switch (event.type) {
    case "thread.run_settled":
      return `T3 Code run ${event.outcome}.`;
    case "thread.needs_input":
      return event.kind === "approval" ? "T3 Code needs approval." : "T3 Code has a question.";
    case "thread.input_resolved":
      return "T3 Code closed an input request.";
  }
}

function channelWorker(channel) {
  const activeSince = Date.now();
  const seen = new Map();
  const threadIds = new Set(channel.threadIds);
  let latest;
  let tail = Promise.resolve();
  let pending = 0;
  let polling = false;
  const enqueue = (work) => {
    if (pending >= 16) return false;
    pending += 1;
    tail = tail
      .then(work)
      .catch(() => undefined)
      .finally(() => {
        pending -= 1;
      });
    return true;
  };
  setInterval(() => {
    if (polling) return;
    polling = enqueue(async () => {
      try {
        const messages = await channel.read();
        const now = Date.now();
        const cutoff = Math.max(activeSince, now - 90_000);
        for (const [id, time] of seen) if (time <= cutoff) seen.delete(id);
        let replies = 0;
        for (const { id, createdAt, command } of messages) {
          if (seen.has(id) || !(createdAt > cutoff && createdAt <= now)) continue;
          if (seen.size >= 256) break;
          seen.set(id, createdAt);
          if (replies >= 3) continue;
          const reply =
            command === "t3 status"
              ? "The T3 Code bridge is active for this channel."
              : (latest ?? "No T3 Code milestone has arrived since the bridge started.");
          await channel.send(reply).catch(() => undefined);
          replies += 1;
        }
      } finally {
        polling = false;
      }
    });
  }, 10_000);
  return (event) => {
    if (!threadIds.has(event.threadId)) return;
    const message = notification(event);
    if (message === undefined) return;
    latest = message;
    enqueue(() => channel.send(message));
  };
}

async function main(port, stateDir) {
  const { discord, teams } = await readConfig(stateDir);
  const channels = [
    ...(discord ? [discordChannel(discord)] : []),
    ...(teams ? [teamsChannel(teams)] : []),
  ];
  const workers = channels.map(channelWorker);
  port.on("message", (event) => {
    if (event === "subscribed") return;
    for (const worker of workers) worker(event);
    port.postMessage("ack", []);
  });
  port.postMessage({ subscribe: [...new Set(channels.flatMap(({ threadIds }) => threadIds))] }, []);
}

if (parentPort) {
  main(parentPort, workerData.stateDir).catch(() => {
    parentPort.postMessage("configuration-error", []);
    parentPort.close();
  });
}
