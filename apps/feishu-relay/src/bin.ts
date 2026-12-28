#!/usr/bin/env node
// oxlint-disable effecttsgo/global-console -- standalone Node CLI
// oxlint-disable-next-line t3code/namespace-node-imports -- process event methods live on the default export
import NodeProcess from "node:process";

import { cosAttachmentStore } from "./attachments.ts";
import { makeFeishuTransport } from "./feishuTransport.ts";
import { startFeishuRelay } from "./relay.ts";

const env = NodeProcess.env;
const required = (key: string) => {
  const value = env[key];
  if (!value) throw new Error("Missing relay configuration");
  return value;
};
const list = (value: string | undefined) =>
  value
    ?.split(",")
    .map((id) => id.trim())
    .filter(Boolean) ?? [];
const onError = (stage: string) => console.error("Feishu relay:", stage);

function apiOrigin(value: string | undefined) {
  if (value === undefined) return undefined;
  const url = URL.parse(value);
  if (
    !url ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1")) ||
    url.origin + "/" !== url.href
  ) {
    throw new Error("Invalid Feishu API origin");
  }
  return url.origin;
}

async function main() {
  const appId = required("FEISHU_APP_ID");
  const domain = apiOrigin(env.FEISHU_API_ORIGIN);
  const feishu = makeFeishuTransport({
    appId,
    appSecret: required("FEISHU_APP_SECRET"),
    ...(domain === undefined ? {} : { domain }),
    ...(env.FEISHU_VERIFICATION_TOKEN ? { verificationToken: env.FEISHU_VERIFICATION_TOKEN } : {}),
    ...(env.FEISHU_ENCRYPT_KEY ? { encryptKey: env.FEISHU_ENCRYPT_KEY } : {}),
    onError,
  });
  const attachments = env.COS_BUCKET
    ? await cosAttachmentStore({
        bucket: env.COS_BUCKET,
        region: required("COS_REGION"),
        secretId: required("COS_SECRET_ID"),
        secretKey: required("COS_SECRET_KEY"),
        ...(env.COS_PUBLIC_BASE ? { publicBase: env.COS_PUBLIC_BASE } : {}),
      })
    : undefined;
  await using relay = await startFeishuRelay({
    host: env.FEISHU_RELAY_HOST ?? "127.0.0.1",
    port: Number(env.FEISHU_RELAY_PORT ?? env.PORT ?? 8787),
    databasePath: env.FEISHU_RELAY_DB ?? env.PIPELINE_RELAY_DB_PATH ?? "feishu-relay.sqlite",
    token: required("PIPELINE_RELAY_TOKEN"),
    botOpenId: required("FEISHU_BOT_OPEN_ID"),
    appId,
    ...(env.FEISHU_TENANT_KEY ? { tenantKey: env.FEISHU_TENANT_KEY } : {}),
    ...(env.FEISHU_OWNER_UNION_ID ? { ownerUnionId: env.FEISHU_OWNER_UNION_ID } : {}),
    allowlistOnly: env.FEISHU_ALLOWLIST_ONLY !== "false",
    allowedChatIds: list(env.FEISHU_ALLOWED_CHAT_IDS),
    noMentionChatIds: list(env.FEISHU_NO_MENTION_CHAT_IDS),
    ...(attachments ? { attachments } : {}),
    ...(env.FEISHU_ONLINE_REPLY_TIMEOUT_MS
      ? { onlineReplyTimeoutMs: Number(env.FEISHU_ONLINE_REPLY_TIMEOUT_MS) }
      : {}),
    transport: feishu.transport,
    onError,
  });
  const stop = feishu.start(relay.receive);
  console.log("Feishu relay listening", relay.url);
  const shutdown = Promise.withResolvers<void>();
  const signal = () => shutdown.resolve();
  NodeProcess.once("SIGTERM", signal);
  NodeProcess.once("SIGINT", signal);
  try {
    await shutdown.promise;
  } finally {
    NodeProcess.off("SIGTERM", signal);
    NodeProcess.off("SIGINT", signal);
    await stop();
  }
}

await main().catch(() => {
  console.error("Feishu relay failed to start or stop. Check its environment and database path.");
  NodeProcess.exit(1);
});
