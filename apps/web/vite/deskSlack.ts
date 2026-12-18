// oxlint-disable effecttsgo/node-builtin-import -- Vite dev middleware and its disk tests run outside the Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  createSlackTranscripts,
  type SlackApiMessage,
  type SlackResponse,
} from "./deskSlackTranscript.ts";
import {
  readWatch,
  ticketLookup,
  type SearchPage,
  type WatchConfig,
  type WatchState,
} from "./deskSlackWatch.ts";
import { createSlackFeedback } from "./deskSlackFeedback.ts";
import { isArchived } from "../src/components/desk/slackFeedback.ts";
import { postSlackReply } from "./deskSlackReply.ts";
import type { DeskResult } from "../src/components/desk/paint.logic.ts";
import {
  mergeSlackItems,
  slackCards,
  type SlackSourceMessage,
} from "../src/components/desk/slack.logic.ts";
import { scheduleWake } from "../src/components/desk/schedule.logic.ts";

type Stored = {
  readonly workspace?: string;
  readonly watch?: WatchState;
  readonly lastCovered: string;
  readonly suggestionFor?: string;
  readonly result: DeskResult;
};

export type SlackColumnBody =
  | { readonly state: "night" }
  | { readonly state: "ready"; readonly result: DeskResult }
  | { readonly state: "error"; readonly message: string };

const home = NodePath.join(NodeOS.homedir(), ".openclaw", "desk");
const watchPath = NodePath.join(NodeOS.homedir(), ".t3", "desk-slack-watch.json");
const statePath = NodePath.join(NodeOS.homedir(), ".t3", "desk-slack.json");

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

const dublinHourStart = (now: Date, hour: number) => {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Dublin",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const value = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  const wall = Date.UTC(value("year"), value("month") - 1, value("day"), hour, 0);
  const shown = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Dublin",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(wall));
  const num = (type: string) => Number(shown.find((part) => part.type === type)?.value);
  const shownUtc = Date.UTC(num("year"), num("month") - 1, num("day"), num("hour"), num("minute"));
  return new Date(wall - (shownUtc - wall));
};

const retryAfter = new Map<string, number>();
const slackCall = async <T = SlackResponse>(
  token: string,
  method: string,
  params: Record<string, string>,
): Promise<T> => {
  if ((retryAfter.get(method) ?? 0) > Date.now())
    throw new Error("Slack is rate limiting " + method);
  const write = method === "reactions.add" || method === "reactions.remove";
  const fields = new URLSearchParams(params);
  const response = await fetch("https://slack.com/api/" + method + (write ? "" : "?" + fields), {
    signal: AbortSignal.timeout(15000),
    redirect: "error",
    headers: { Authorization: "Bearer " + token },
    ...(write ? { method: "POST", body: fields } : {}),
  });
  if (response.status === 429)
    retryAfter.set(method, Date.now() + (Number(response.headers.get("retry-after")) || 60) * 1000);
  if (!response.ok) throw new Error(`Slack ${method} failed (${response.status})`);
  const json = (await response.json()) as T & Pick<SlackResponse, "error" | "ok">;
  if (method === "users.info" && json.error === "missing_scope") return json;
  if (
    (method === "reactions.add" && json.error === "already_reacted") ||
    (method === "reactions.remove" && json.error === "no_reaction")
  )
    return { ok: true } as T;
  if (!json.ok) throw new Error(`Slack ${method} was refused`);
  return json;
};

const transcripts = createSlackTranscripts(
  NodePath.join(NodeOS.homedir(), ".t3", "desk-slack-threads"),
  (method, params) => {
    const token = readJson<{ slackUserToken?: string }>(
      NodePath.join(home, "secrets.json"),
    )?.slackUserToken;
    if (!token) throw new Error("Slack is not connected");
    return slackCall(token, method, params);
  },
);

function feedbackFor(stored: Stored) {
  if (!stored.workspace) throw new Error("Missing Slack workspace");
  return createSlackFeedback(NodePath.dirname(statePath), stored.workspace);
}

export function changeSlackFeedback(form: FormData) {
  const stored = readJson<Stored>(statePath);
  const item = stored?.result.items.find(
    (card) =>
      !card.hidden && card.id === form.get("id") && card.messageTs === form.get("messageTs"),
  );
  const version = form.get("version");
  const action = form.get("action");
  const note = form.get("note");
  if (
    !stored ||
    !item ||
    typeof version !== "string" ||
    !/^\d+$/.test(version) ||
    (action !== "valuable" &&
      action !== "reject" &&
      action !== "done" &&
      action !== "restore" &&
      action !== "clear" &&
      action !== "note" &&
      action !== "undo")
  )
    throw new Error("Invalid Slack suggestion");
  return feedbackFor(stored).update(item, {
    action,
    version: Number(version),
    ...(typeof note === "string" ? { note } : {}),
  });
}

export function recentSlackFeedback() {
  const stored = readJson<Stored>(statePath);
  return stored?.workspace ? feedbackFor(stored).recent() : [];
}

function threadForCard(id: string) {
  const stored = readJson<Stored>(statePath);
  const item = stored?.result.items.find((card) => card.id === id && !card.hidden);
  if (!stored || !item?.channel || !item.threadTs || isArchived(feedbackFor(stored).get(item)))
    throw new Error("Missing card");
  return { channel: item.channel, threadTs: item.threadTs };
}

export async function changeSlackReaction(form: FormData) {
  const id = form.get("id"),
    ts = form.get("ts"),
    name = form.get("name"),
    action = form.get("action");
  if (
    typeof id !== "string" ||
    typeof ts !== "string" ||
    typeof name !== "string" ||
    (action !== "add" && action !== "remove")
  )
    throw new Error("Invalid Slack reaction");
  return transcripts.react(threadForCard(id), ts, name, action);
}

export async function sendSlackReply(form: FormData) {
  const id = form.get("id");
  const document = form.get("document");
  const file = form.get("file");
  if (
    typeof id !== "string" ||
    typeof document !== "string" ||
    document.length > 256 * 1024 ||
    typeof file === "string" ||
    (file && (file.size === 0 || file.size > 25 * 1024 * 1024))
  )
    throw new Error("Invalid draft");
  const key = threadForCard(id);
  const token = readJson<{ slackUserToken?: string }>(
    NodePath.join(home, "secrets.json"),
  )?.slackUserToken;
  if (!token || !transcripts.cached(key)) throw new Error("Open this Slack thread first");
  await postSlackReply(fetch, token, key, JSON.parse(document), file);
}

export const readSlackTranscript = async (id: string, mode: string) => {
  const key = threadForCard(id);
  if (mode === "cached") return transcripts.cached(key);
  if (mode !== "older" && mode !== "latest") throw new Error("Unknown mode");
  return transcripts.sync(key, mode);
};

const REPLIES_PAGE_LIMIT = 5;

const threadReplies = async (token: string, channel: string, threadTs: string) => {
  const messages: SlackApiMessage[] = [];
  let cursor = "";
  for (let page = 0; page < REPLIES_PAGE_LIMIT; page += 1) {
    const json = await slackCall(token, "conversations.replies", {
      channel,
      ts: threadTs,
      limit: "200",
      ...(cursor ? { cursor } : {}),
    });
    messages.push(...(json.messages ?? []));
    cursor = json.response_metadata?.next_cursor ?? "";
    if (!cursor) break;
  }
  return messages;
};

const sourceMessage = (channel: string, message: SlackApiMessage): SlackSourceMessage | null => {
  if (!message.ts) return null;
  return {
    channel,
    ts: message.ts,
    ...(message.user === undefined ? {} : { user: message.user }),
    ...(message.text === undefined ? {} : { text: message.text }),
    ...(message.thread_ts === undefined ? {} : { threadTs: message.thread_ts }),
  };
};

const readSnapshot = async (now: Date): Promise<SlackColumnBody> => {
  let stored = readJson<Stored>(statePath);
  // Identify pre-feedback snapshots once, even if the next scheduled read is hours away.
  let auth: SlackResponse | undefined;
  if (stored && !stored.workspace) {
    const token = readJson<{ slackUserToken?: string }>(
      NodePath.join(home, "secrets.json"),
    )?.slackUserToken;
    if (!token) throw new Error("Slack is not connected");
    auth = await slackCall<SlackResponse>(token, "auth.test", {});
    if (!auth.team_id) throw new Error("Missing Slack workspace");
    stored = { ...(readJson<Stored>(statePath) ?? stored), workspace: auth.team_id };
    NodeFS.writeFileSync(statePath, JSON.stringify(stored), { mode: 0o600 });
  }
  // Older snapshots stored the last assistant response from the entire hour on the first card.
  const verified = (items: DeskResult["items"]) =>
    items.map(({ suggested, ...item }) =>
      suggested && item.messageTs && stored?.suggestionFor === item.id + "/" + item.messageTs
        ? { ...item, suggested }
        : item,
    );
  const existing: SlackColumnBody = stored
    ? { state: "ready", result: { ...stored.result, items: verified(stored.result.items) } }
    : { state: "night" };
  const hour = dublinHour(now);
  if (hour >= 22 || hour < 6) {
    return existing;
  }

  const config = readJson<{ slackChannels?: string[] }>(NodePath.join(home, "config.json"));
  const secrets = readJson<{
    slackUserToken?: string;
    helpScoutAppId?: string;
    helpScoutAppSecret?: string;
  }>(NodePath.join(home, "secrets.json"));
  const token = secrets?.slackUserToken;
  const channels = config?.slackChannels ?? [];
  if (!token || channels.length === 0) {
    return { state: "error", message: "Slack is not connected on this Mac." };
  }

  const lastCovered = stored ? new Date(stored.lastCovered) : dublinHourStart(now, 6);
  const span = scheduleWake("slack", now, lastCovered);
  const watchConfig = readJson<WatchConfig>(watchPath);
  if (span === null && (!watchConfig || stored?.watch || stored?.result.watchIncomplete)) {
    return existing;
  }

  auth ??= await slackCall<SlackResponse>(token, "auth.test", {});
  if (!auth.team_id || (stored && auth.team_id !== stored.workspace))
    throw new Error("Check the Slack workspace for this Desk.");
  const feedback = stored && feedbackFor(stored);
  const evanUserId = auth.user_id ?? "";
  const oldest = String(Math.floor(lastCovered.getTime() / 1000));
  const sources: SlackSourceMessage[] = [];
  const hot = new Set<string>();
  for (const card of stored?.result.items ?? []) {
    if (
      card.watch ||
      !card.channel ||
      !card.threadTs ||
      card.hidden ||
      isArchived(feedback?.get(card))
    )
      continue;
    const { channel, threadTs } = card;
    const cached = transcripts.cached({ channel, threadTs });
    if (!cached) continue;
    hot.add(channel + "/" + threadTs);
    for (const { ts, user, text } of cached.messages)
      sources.push({ channel, threadTs, ts, user, text });
  }
  for (const channel of span ? channels : []) {
    const history = await slackCall(token, "conversations.history", {
      channel,
      oldest,
      limit: "100",
    });
    const seenThreads = new Set<string>();
    for (const message of history.messages ?? []) {
      const source = sourceMessage(channel, message);
      if (source) sources.push(source);
      const threadTs =
        message.thread_ts && message.thread_ts !== message.ts
          ? message.thread_ts
          : message.reply_count
            ? message.ts
            : undefined;
      if (!threadTs || seenThreads.has(threadTs) || hot.has(channel + "/" + threadTs)) continue;
      seenThreads.add(threadTs);
      try {
        for (const reply of await threadReplies(token, channel, threadTs)) {
          const source = sourceMessage(channel, reply);
          if (source) sources.push(source);
        }
      } catch {
        // The parent message is already in the list. A failed reply read still counts it.
      }
    }
  }
  const messages = slackCards(sources, evanUserId);
  const fresh = messages.map((message) => ({
    id: message.id,
    title: message.text,
    reason: "Mentioned Evan with a question or request",
    ...(message.channel === undefined ? {} : { channel: message.channel }),
    ...(message.threadTs === undefined ? {} : { threadTs: message.threadTs }),
    ...(message.senderId ? { senderId: message.senderId } : {}),
    ...(message.messageTs === undefined ? {} : { messageTs: message.messageTs }),
  }));
  const watch =
    watchConfig && watchConfig.workspace === auth.team_id
      ? await readWatch(
          watchConfig,
          now.getTime(),
          evanUserId,
          stored?.watch,
          async (params) => {
            const response = await slackCall<{ messages: SearchPage }>(
              token,
              "search.messages",
              params,
            );
            return response.messages;
          },
          ticketLookup(secrets),
        )
      : undefined;
  const previous = (stored?.result.items ?? []).filter(
    (item) =>
      !item.watch ||
      (watch &&
        (!watch.closed.has(item.id + "/" + item.messageTs) || isArchived(feedback?.get(item)))),
  );
  const incoming = (watch?.items ?? []).filter(
    (item) =>
      !isArchived(feedback?.get(item)) ||
      previous.some((p) => p.id === item.id && p.messageTs === item.messageTs),
  );
  const items = verified(mergeSlackItems(previous, [...incoming, ...fresh]));
  const threadId = stored?.result.threadId ?? `slack-${span?.to ?? now.toISOString()}`;
  const result: DeskResult =
    items.length === 0
      ? { show: false, threadId, items: [] }
      : {
          show: true,
          threadId,
          ...(stored?.result.environmentId ? { environmentId: stored.result.environmentId } : {}),
          items,
        };
  const next: Stored = {
    ...stored,
    workspace: auth.team_id,
    lastCovered: span ? now.toISOString() : lastCovered.toISOString(),
    ...(watch ? { watch: watch.state } : {}),
    result: {
      ...result,
      ...(watchConfig && (!watch || watch.incomplete) ? { watchIncomplete: true } : {}),
    },
  };
  NodeFS.mkdirSync(NodePath.join(NodeOS.homedir(), ".t3"), { recursive: true });
  NodeFS.writeFileSync(statePath, JSON.stringify(next), { mode: 0o600 });
  return { state: "ready", result: next.result };
};

// Poll only when this Desk has a watchlist. The Dublin wake schedule gates actual network reads.
export function refreshSlackWatch() {
  if (NodeFS.existsSync(watchPath))
    void readSlackColumn().catch(() => {
      /* The board reports connection errors on its own read. */
    });
}

let reading: Promise<SlackColumnBody> | undefined;
export async function readSlackColumn(
  now = new Date(),
  includeArchive = false,
): Promise<SlackColumnBody> {
  reading ??= readSnapshot(now).finally(() => {
    reading = undefined;
  });
  const body = await reading;
  if (body.state !== "ready") return body;
  const stored = readJson<Stored>(statePath);
  if (!stored) throw new Error("Missing Slack snapshot");
  const store = feedbackFor(stored);
  const items = [],
    archived = [];
  for (const item of body.result.items) {
    if (item.watch && !includeArchive) continue;
    const feedback = store.get(item);
    if (isArchived(feedback)) {
      if (includeArchive && feedback) archived.push({ ...item, feedback });
    } else items.push(includeArchive && feedback ? { ...item, feedback } : item);
  }
  return {
    ...body,
    result: {
      ...body.result,
      show: items.length > 0,
      items,
      ...(includeArchive ? { archived } : {}),
    },
  };
}

export async function readSlackCards(): Promise<SlackColumnBody> {
  const body = await readSlackColumn(new Date(), true);
  if (body.state !== "ready") return body;
  async function enrich(cards: DeskResult["items"], cachedOnly: boolean) {
    const items = [];
    for (const item of cards) {
      const { channel, threadTs, messageTs } = item;
      if (!channel || !threadTs || !messageTs || item.hidden) {
        items.push(item);
        continue;
      }
      const details = await transcripts
        .cardDetails({ channel, threadTs }, messageTs, item.senderId, cachedOnly)
        .catch(() => ({}));
      items.push({ ...item, ...details });
    }
    return items;
  }
  const items = await enrich(body.result.items, false);
  const archived = await enrich(body.result.archived ?? [], true);
  return { ...body, result: { ...body.result, items, archived } };
}

export const bindSlackThread = (input: {
  readonly threadId: string;
  readonly environmentId: string;
  readonly suggested?: string;
  readonly suggestionFor?: string;
}) => {
  const stored = readJson<Stored>(statePath);
  if (!stored) return;
  const decisions = stored.workspace && feedbackFor(stored);
  const active = stored.result.items.filter(
    (item) => !item.watch && (!decisions || !isArchived(decisions.get(item))),
  );
  const first = active[0];
  const saveDraft =
    first?.messageTs &&
    active.length === 1 &&
    input.suggested &&
    input.suggestionFor === first.id + "/" + first.messageTs;
  const items = saveDraft
    ? stored.result.items.map((item) =>
        item === first ? { ...first, suggested: input.suggested! } : item,
      )
    : stored.result.items;
  const next: Stored = {
    ...stored,
    ...(saveDraft && input.suggestionFor ? { suggestionFor: input.suggestionFor } : {}),
    result: {
      ...stored.result,
      show: stored.result.show,
      threadId: input.threadId,
      environmentId: input.environmentId,
      items,
    },
  };
  NodeFS.writeFileSync(statePath, JSON.stringify(next), { mode: 0o600 });
};
