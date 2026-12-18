// oxlint-disable effecttsgo/node-builtin-import -- Vite dev middleware and its disk tests run outside the Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { SlackTranscript, SlackUser } from "../src/components/desk/slackTranscript";

export type SlackApiMessage = {
  user?: string;
  username?: string;
  bot_id?: string;
  text?: string;
  ts?: string;
  thread_ts?: string;
  reply_count?: number;
  files?: { name?: string; title?: string }[];
  reactions?: { name: string; count: number; users?: string[] }[];
};

export type SlackResponse = {
  ok?: boolean;
  error?: string;
  team_id?: string;
  user_id?: string;
  channel?: { name?: string };
  user?: {
    name?: string;
    profile?: { display_name?: string; real_name?: string; image_48?: string };
  };
  message?: SlackApiMessage;
  messages?: SlackApiMessage[];
  has_more?: boolean;
  response_metadata?: { next_cursor?: string };
};

type Key = { channel: string; threadTs: string };
type Stored = Omit<SlackTranscript, "users">;
type Call = (method: string, params: Record<string, string>) => Promise<SlackResponse>;

function read<T>(path: string): T | null {
  try {
    return JSON.parse(NodeFS.readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}
function save(path: string, value: unknown) {
  const temp = path + "." + process.pid + ".tmp";
  NodeFS.writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
  NodeFS.renameSync(temp, path);
}

export function createSlackTranscripts(dir: string, call: Call) {
  const pathFor = ({ channel, threadTs }: Key) => {
    if (!/^[A-Z0-9]+$/.test(channel) || !/^\d+\.\d+$/.test(threadTs))
      throw new Error("Invalid Slack thread");
    return NodePath.join(dir, channel + "-" + threadTs + ".json");
  };
  const usersPath = NodePath.join(dir, "users.json");
  const users = read<Record<string, SlackUser>>(usersPath) ?? {};
  let viewer: string | undefined;
  async function reactionsFor(message: SlackApiMessage) {
    if (!message.reactions?.length) return [];
    viewer ??= (await call("auth.test", {})).user_id;
    const id = viewer;
    if (!id) throw new Error("Missing Slack user");
    return message.reactions.map(({ name, count, users }) => ({
      name,
      count,
      mine: users?.includes(id) ?? false,
    }));
  }
  function participantIds(messages: Stored["messages"]) {
    const ids = new Set<string>();
    for (const { user, text } of messages) {
      if (/^[UW][A-Z0-9]+$/.test(user)) ids.add(user);
      for (const match of text.matchAll(/<@([A-Z0-9]+)/g)) ids.add(match[1]!);
    }
    return ids;
  }
  function withUsers(stored: Stored): SlackTranscript {
    const people: Record<string, SlackUser> = {};
    for (const id of participantIds(stored.messages)) {
      const person = users[id];
      if (person) people[id] = person;
    }
    return { ...stored, users: people };
  }
  function cached(key: Key) {
    const stored = read<Stored>(pathFor(key));
    return stored ? withUsers(stored) : null;
  }

  async function resolveUsers(ids: Iterable<string>) {
    let changed = false;
    for (const user of ids) {
      if (users[user]) continue;
      const response = await call("users.info", { user }).catch(() => null);
      if (!response || response.error === "missing_scope") break;
      const profile = response?.user?.profile;
      const name = profile?.display_name || profile?.real_name || response?.user?.name;
      if (name) {
        const avatar = profile?.image_48;
        users[user] = { name, ...(avatar?.startsWith("https://") ? { avatar } : {}) };
        changed = true;
      }
    }
    if (changed) {
      NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
      save(usersPath, users);
    }
  }

  const channels = new Map<string, string>();
  const authors = new Map<string, string>();
  async function cardDetails(key: Key, messageTs: string, senderId?: string, cachedOnly = false) {
    const { channel } = key;
    const messageKey = channel + "/" + messageTs;
    let author = senderId ?? authors.get(messageKey);
    let channelName = channels.get(channel);
    if (!cachedOnly && (!author || !channelName)) {
      const stored = read<Stored>(pathFor(key));
      author ??= stored?.messages.find((m) => m.ts === messageTs)?.user;
      channelName ??= stored?.channelName;
    }
    // Older board snapshots only kept the ask timestamp. Recover that one message without opening its thread.
    if (!cachedOnly && !author) {
      const response = await call("reactions.get", { channel, timestamp: messageTs }).catch(
        () => null,
      );
      if (response?.message?.ts === messageTs) author = response.message.user;
    }
    if (!cachedOnly && (!channelName || channelName === channel)) {
      channelName = (await call("conversations.info", { channel }).catch(() => null))?.channel
        ?.name;
    }
    if (channelName) channels.set(channel, channelName);
    if (author && !cachedOnly) {
      if (!senderId) authors.set(messageKey, author);
      await resolveUsers([author]);
    }
    const sender = author ? users[author] : undefined;
    return { ...(sender ? { sender } : {}), ...(channelName ? { channelName } : {}) };
  }

  async function load(key: Key, direction: "latest" | "older") {
    const path = pathFor(key);
    const previous = read<Stored>(path);
    const older = direction === "older";
    if (older && !previous?.hasOlder) throw new Error("No earlier Slack messages");
    const { channel, threadTs } = key;
    const entries = new Map(previous?.messages.map((m) => [m.ts, m]));
    // Snapshots from before reactions stored only counts. Backfill just the affected messages.
    for (const entry of entries.values()) {
      if (entry.reactions.some((r) => r.mine === undefined)) {
        const response = await call("reactions.get", { channel, timestamp: entry.ts }).catch(
          () => null,
        );
        if (response?.message) entry.reactions = await reactionsFor(response.message);
      }
    }
    const oldest = previous?.messages.at(-1)?.ts;
    const latest = previous?.messages[1]?.ts;

    let cursor = "";
    let hasOlder = previous?.hasOlder ?? false;
    do {
      const page = await call("conversations.replies", {
        channel,
        ts: threadTs,
        limit: "200",
        ...(older && latest ? { latest } : !older && oldest ? { oldest } : {}),
        ...(cursor ? { cursor } : {}),
      });
      for (const m of page.messages ?? []) {
        if (!m.ts) continue;
        const user = m.user || m.username || m.bot_id || "Slack";
        const text = m.text ?? "";

        const files = m.files?.flatMap((file) => file.name || file.title || []);
        entries.set(m.ts, {
          ...(files?.length ? { files } : {}),
          ts: m.ts,
          user,
          text,
          reactions: await reactionsFor(m),
        });
      }
      cursor = page.response_metadata?.next_cursor ?? "";
      // Slack repeats the root even when the bounds exclude it. Only catch-up can span several pages.
      if (!previous || older) {
        hasOlder = Boolean(page.has_more || cursor);
        break;
      }
    } while (cursor);
    if (!entries.has(threadTs)) throw new Error("Slack did not return this thread");
    const channelName =
      channels.get(channel) ??
      previous?.channelName ??
      (await call("conversations.info", { channel }).catch(() => null))?.channel?.name ??
      channel;
    const messages = [...entries.values()].sort((a, b) => Number(a.ts) - Number(b.ts));
    const stored = { channelName, messages, hasOlder };
    NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
    save(path, stored);
    await resolveUsers(participantIds(messages));
    return withUsers(stored);
  }

  // Reads and writes share a file. A poll that started before a click must not overwrite it.
  const pending = new Map<string, Promise<unknown>>();
  async function withThread<T>(key: Key, operation: () => Promise<T>): Promise<T> {
    const path = pathFor(key);
    const previous = pending.get(path);
    const task = previous ? previous.then(operation, operation) : operation();
    pending.set(path, task);
    try {
      return await task;
    } finally {
      if (pending.get(path) === task) pending.delete(path);
    }
  }
  function sync(key: Key, direction: "latest" | "older") {
    return withThread(key, () => load(key, direction));
  }
  function react(key: Key, ts: string, name: string, action: "add" | "remove") {
    return withThread(key, async () => {
      const path = pathFor(key);
      const stored = read<Stored>(path);
      const entry = stored?.messages.find((m) => m.ts === ts);
      if (!stored || !entry || !/^[-+a-zA-Z0-9_]+(?:::\w[\w-]*)?$/.test(name))
        throw new Error("Invalid reaction target");
      const target = { channel: key.channel, timestamp: ts };
      const response = await call(action === "add" ? "reactions.add" : "reactions.remove", {
        ...target,
        name,
      });
      if (!response.ok) throw new Error("Reaction was refused");
      // Slack acknowledges writes without counts. Read only the changed message.
      const current = await call("reactions.get", target).catch(() => null);
      if (current?.message) entry.reactions = await reactionsFor(current.message);
      else {
        const mine = action === "add";
        const prior = entry.reactions.find((r) => r.name === name);
        const count = (prior?.count ?? 0) + Number(mine) - Number(prior?.mine ?? false);
        entry.reactions = entry.reactions.filter((r) => r.name !== name);
        if (count > 0) entry.reactions.push({ name, count, mine });
      }
      save(path, stored);
      return entry.reactions;
    });
  }
  return { cached, sync, react, cardDetails };
}
