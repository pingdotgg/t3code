// oxlint-disable effecttsgo/node-builtin-import -- Vite dev middleware runs outside the Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { DeskResult } from "../src/components/desk/paint.logic.ts";
import { scheduleWake } from "../src/components/desk/schedule.logic.ts";

type Stored = { readonly lastCovered: string; readonly result: DeskResult };
export type ColumnBody =
  | { readonly state: "night" }
  | { readonly state: "ready"; readonly result: DeskResult }
  | { readonly state: "error"; readonly message: string };

const deskHome = NodePath.join(NodeOS.homedir(), ".openclaw", "desk");
const statePath = NodePath.join(NodeOS.homedir(), ".t3", "desk-telegram.json");

const readJson = <T>(path: string): T | null => {
  try {
    return JSON.parse(NodeFS.readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
};

const dublinHour = (now: Date) =>
  Number(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Dublin",
      hour: "2-digit",
      hourCycle: "h23",
    }).format(now),
  );

export const isStuckSwap = (text: string) => {
  const value = text.toLowerCase();
  const money = /\b(swap|deposit|withdraw(?:al)?|bridge|transfer|funds|intent)\b/.test(value);
  const stuck =
    /\b(stuck|pending|never (?:landed|arrived)|not (?:received|arrived|landed)|missing|didn'?t (?:arrive|land)|lost)\b/.test(
      value,
    );
  return money && stuck;
};

export const readTelegramColumn = async (now = new Date()): Promise<ColumnBody> => {
  const stored = readJson<Stored>(statePath);
  if (dublinHour(now) >= 22 || dublinHour(now) < 6) {
    return stored ? { state: "ready", result: stored.result } : { state: "night" };
  }
  const config = readJson<{ telegram?: { chats?: { id: string; title: string }[] } }>(
    NodePath.join(deskHome, "config.json"),
  );
  const secrets = readJson<{
    telegramApiId?: number;
    telegramApiHash?: string;
    telegramSession?: string;
  }>(NodePath.join(deskHome, "secrets.json"));
  const chats = config?.telegram?.chats ?? [];
  if (
    !secrets?.telegramApiId ||
    !secrets.telegramApiHash ||
    !secrets.telegramSession ||
    chats.length === 0
  ) {
    return { state: "error", message: "Telegram is not connected on this Mac." };
  }
  const lastCovered = stored
    ? new Date(stored.lastCovered)
    : new Date(now.getTime() - 6 * 3_600_000);
  const span = scheduleWake("telegram", now, lastCovered);
  if (span === null) return stored ? { state: "ready", result: stored.result } : { state: "night" };
  try {
    const telegram =
      await import("/Users/evanmcgrane/Documents/attention-desk/node_modules/telegram/index.js");
    const sessions =
      await import("/Users/evanmcgrane/Documents/attention-desk/node_modules/telegram/sessions/index.js");
    const client = new telegram.TelegramClient(
      new sessions.StringSession(secrets.telegramSession),
      Number(secrets.telegramApiId),
      secrets.telegramApiHash,
      { connectionRetries: 2 },
    );
    await client.connect();
    const items: DeskResult["items"][number][] = [];
    try {
      const me = await client.getMe();
      const myId = me.id?.toString() ?? "";
      for (const chat of chats.slice(0, 40)) {
        const messages = await client.getMessages(chat.id, { limit: 20 });
        for (const message of messages) {
          const text = message.message as string | undefined;
          const sent = new Date((message.date as number) * 1000);
          if (!text || sent < lastCovered) continue;
          const sender = message.senderId?.toString() ?? "";
          if (sender === myId || !isStuckSwap(text)) continue;
          items.push({
            id: `${chat.id}:${message.id}`,
            title: text.slice(0, 180),
            reason: chat.title,
          });
        }
      }
    } finally {
      await client.disconnect();
    }
    const result: DeskResult =
      items.length === 0
        ? { show: false, threadId: `telegram-${span.to}`, items: [] }
        : { show: true, threadId: `telegram-${span.to}`, items };
    NodeFS.mkdirSync(NodePath.join(NodeOS.homedir(), ".t3"), { recursive: true });
    NodeFS.writeFileSync(statePath, JSON.stringify({ lastCovered: now.toISOString(), result }), {
      mode: 0o600,
    });
    return { state: "ready", result };
  } catch {
    return { state: "error", message: "Telegram could not be read." };
  }
};

export const bindTelegramThread = (input: {
  readonly threadId: string;
  readonly environmentId: string;
  readonly suggested?: string;
}) => {
  const stored = readJson<Stored>(statePath);
  if (!stored) return;
  const items = stored.result.items.map((item, index) =>
    input.suggested !== undefined && index === 0 ? { ...item, suggested: input.suggested } : item,
  );
  NodeFS.writeFileSync(
    statePath,
    JSON.stringify({
      lastCovered: stored.lastCovered,
      result: {
        ...stored.result,
        threadId: input.threadId,
        environmentId: input.environmentId,
        items,
      },
    }),
    { mode: 0o600 },
  );
};
