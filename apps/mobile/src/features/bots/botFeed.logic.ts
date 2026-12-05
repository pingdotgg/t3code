import {
  isBotChatMessage,
  isCompactionCommandMessage,
  MessageId,
  type OrchestrationV2TurnItem,
  type ThreadId,
} from "@t3tools/contracts";

import {
  threadFeedRunIsUnsettled,
  type ThreadFeedActivity,
  type ThreadFeedEntry,
  type ThreadFeedLatestRun,
} from "@t3tools/client-runtime/work-log/thread-feed";

/** One row at the end of a running Bot's chat, in place of its tools and progress. */
export interface BotTypingFeedEntry {
  readonly type: "bot-typing";
  readonly id: "bot-typing";
  readonly createdAt: string;
  /** The last line of the running turn's latest progress message. */
  readonly detail?: string;
}

/** The Bot's opening line, shown before the user's first message; no turn ever wrote it. */
export interface BotGreeting {
  readonly threadId: ThreadId;
  readonly text: string;
  readonly createdAt: string;
}

export interface BotFeedInput {
  readonly threadId: ThreadId;
  readonly latestRun: ThreadFeedLatestRun | null;
  /** The Bot waits on the user's approval or answer, so it is not typing. */
  readonly awaitingUser: boolean;
  readonly greeting: BotGreeting | null;
}

type ActivityGroup = Extract<ThreadFeedEntry, { readonly type: "activity-group" }>;
type MessageEntry = Extract<ThreadFeedEntry, { readonly type: "message" }>;
type SentMessageEntry = Extract<ThreadFeedEntry, { readonly type: "sent-message" }>;

// Rows that stand on their own in a chat, as on web, where they are timeline events.
const BOT_EVENT_ITEM_TYPES = new Set<OrchestrationV2TurnItem["type"]>([
  "fork",
  "handoff",
  "run_interrupt_request",
  "run_interrupt_result",
  "secret_request",
  "feedback_request",
  "link_request",
  // The thread's own divider: the Bot's context was compacted here.
  "compaction",
  "subagent",
]);

function botShowsActivity(activity: ThreadFeedActivity): boolean {
  if (activity.workEntry.questionAnswer !== undefined) return true;
  const { item } = activity.projectedItem;
  if (BOT_EVENT_ITEM_TYPES.has(item.type)) return true;
  // Only the user can sign the Bot's session in to an MCP server.
  // A provider's own "not signed in" notice stays out; the Bot's Tools section shows that.
  if (item.type === "system_notice") return item.mcpSignIn?.requested === true;
  if (item.type !== "error") return false;
  if (item.status === "failed") return true;
  // A usage limit still being waited out shows on its recovery card instead.
  return (
    item.retry === undefined &&
    !(item.failure.class === "usage_limit" && item.status !== "completed")
  );
}

/** The last assistant message with text in each response: models often end on an empty one after tools. */
function finalReplyIds(feed: ReadonlyArray<ThreadFeedEntry>): ReadonlySet<string> {
  const lastByResponse = new Map<string, string>();
  let unkeyedResponse = 0;
  for (const entry of feed) {
    if (entry.type !== "message") continue;
    if (entry.message.role === "user") {
      unkeyedResponse += 1;
      continue;
    }
    if (entry.message.text.trim() === "") continue;
    const key = entry.message.runId ? `run:${entry.message.runId}` : `unkeyed:${unkeyedResponse}`;
    lastByResponse.set(key, entry.message.id);
  }
  return new Set(lastByResponse.values());
}

function progressLine(
  feed: ReadonlyArray<ThreadFeedEntry>,
  activeRunId: string | null,
): string | undefined {
  const progress = feed.findLast(
    (entry) =>
      entry.type === "message" &&
      entry.message.role === "assistant" &&
      entry.message.runId === activeRunId &&
      entry.message.text.trim() !== "",
  );
  if (progress?.type !== "message") return undefined;
  return progress.message.text
    .trim()
    .split("\n")
    .findLast((line) => line.trim() !== "")
    ?.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replaceAll("`", "")
    .trim();
}

/** A message the Bot wrote to the user outside a reply: its greeting, or `send_to_user`. */
function botMessage(
  id: MessageId,
  threadId: ThreadId,
  text: string,
  createdAt: string,
  runId: MessageEntry["message"]["runId"],
): MessageEntry {
  return {
    type: "message",
    id,
    createdAt,
    message: {
      id,
      role: "assistant",
      text,
      attachments: [],
      runId,
      streaming: false,
      visibility: "synthetic",
      sourceThreadId: threadId,
      createdAt,
      updatedAt: createdAt,
    },
  };
}

/**
 * A Bot's chat: your messages, its replies to them, what it sends you with `send_to_user`, and what
 * it asks or what fails. Turns a wake or routine starts stay private, as does the setup prompt
 * opening a greeting-less Bot. Keep one deriver per feed: unchanged rows keep their identity,
 * which the list's row memoization relies on.
 */
export function createBotFeedDeriver() {
  const groups = new WeakMap<ActivityGroup, ActivityGroup | null>();
  let greetingRow: Extract<ThreadFeedEntry, { readonly type: "message" }> | null = null;
  let typingRow: BotTypingFeedEntry | null = null;

  const filterGroup = (group: ActivityGroup): ActivityGroup | null => {
    const cached = groups.get(group);
    if (cached !== undefined) return cached;
    const activities = group.activities.filter(botShowsActivity);
    // Its neighbors are hidden, so a kept group never continues another work log.
    const next =
      activities.length === 0
        ? null
        : activities.length === group.activities.length && !group.continuesWorkLog
          ? group
          : {
              type: "activity-group" as const,
              id: group.id,
              createdAt: group.createdAt,
              runId: group.runId,
              activities,
            };
    groups.set(group, next);
    return next;
  };

  const sentRows = new WeakMap<SentMessageEntry, MessageEntry>();

  const greeting = (input: BotGreeting) => {
    if (
      greetingRow === null ||
      greetingRow.message.text !== input.text ||
      greetingRow.createdAt !== input.createdAt ||
      greetingRow.message.sourceThreadId !== input.threadId
    ) {
      greetingRow = botMessage(
        MessageId.make("bot-greeting"),
        input.threadId,
        input.text,
        input.createdAt,
        null,
      );
    }
    return greetingRow;
  };

  const sent = (entry: SentMessageEntry, threadId: ThreadId) => {
    let row = sentRows.get(entry);
    if (row === undefined) {
      row = botMessage(
        MessageId.make(entry.id),
        threadId,
        entry.text,
        entry.createdAt,
        entry.runId,
      );
      sentRows.set(entry, row);
    }
    return row;
  };

  return (
    feed: ReadonlyArray<ThreadFeedEntry>,
    input: BotFeedInput,
  ): {
    readonly rows: ReadonlyArray<ThreadFeedEntry>;
    readonly typing: BotTypingFeedEntry | null;
  } => {
    const setupPromptId =
      input.greeting === null
        ? feed.find((entry) => entry.type === "message" && entry.message.role === "user")?.id
        : undefined;
    const running = threadFeedRunIsUnsettled(input.latestRun) && input.latestRun.turnEnded !== true;
    const activeRunId = running ? (input.latestRun?.runId ?? null) : null;
    const replies = finalReplyIds(feed);
    // Turns a wake or routine started answer only through `send_to_user`. What started a run is
    // the first message or wake in it; older runs can arrive without it, and then stay visible.
    // A message the user sends into such a turn makes it theirs, so its reply shows.
    const runStarts = new Map<string, boolean>();
    const userRunIds = new Set<string>();
    const noteStart = (runId: string | null | undefined, isPrivate: boolean) => {
      if (runId && !runStarts.has(runId)) runStarts.set(runId, isPrivate);
    };
    for (const entry of feed) {
      if (entry.type === "activity-group") {
        for (const activity of entry.activities) {
          const { item } = activity.projectedItem;
          if (item.type === "notification") noteStart(item.runId, true);
        }
      } else if (entry.type === "message" && entry.message.role === "user") {
        const sender = { ...entry.message, createdBy: entry.message.createdBy ?? "user" };
        const isPrivate = entry.id !== setupPromptId && !isBotChatMessage(sender);
        noteStart(entry.message.runId, isPrivate);
        if (!isPrivate && entry.message.runId) userRunIds.add(entry.message.runId);
      }
    }
    const privateRunIds = new Set(
      [...runStarts].flatMap(([runId, isPrivate]) =>
        isPrivate && !userRunIds.has(runId) ? [runId] : [],
      ),
    );
    const rows: ThreadFeedEntry[] = input.greeting === null ? [] : [greeting(input.greeting)];
    for (const entry of feed) {
      if (entry.id === setupPromptId) continue;
      if (entry.type === "message") {
        const { message } = entry;
        // Another agent's message, like a routine's, is the Bot's business, not the user's chat.
        if (
          message.role === "user" &&
          !isBotChatMessage({ ...message, createdBy: message.createdBy ?? "user" })
        )
          continue;
        if (
          message.role === "assistant" &&
          (!replies.has(message.id) ||
            (activeRunId !== null && message.runId === activeRunId) ||
            (message.runId !== null && privateRunIds.has(message.runId)))
        )
          continue;
        // A chat has no steering: a message sent while the Bot works is just the next message.
        const { inputIntent: _inputIntent, ...plain } = message;
        rows.push(message.inputIntent === undefined ? entry : { ...entry, message: plain });
      } else if (entry.type === "sent-message") {
        rows.push(sent(entry, input.threadId));
      } else if (entry.type === "activity-group") {
        const group = filterGroup(entry);
        if (group !== null) rows.push(group);
      } else if (entry.type === "html-render" || entry.type === "mcp-app") {
        rows.push(entry);
      }
    }
    // A private turn types nothing to the user; the avatar still shows the Bot thinking. A
    // compaction shows its own divider instead.
    if (
      !running ||
      input.awaitingUser ||
      (activeRunId !== null &&
        (privateRunIds.has(activeRunId) ||
          feed.some(
            (entry) =>
              (entry.type === "message" &&
                entry.message.runId === activeRunId &&
                isCompactionCommandMessage(entry.message)) ||
              (entry.type === "activity-group" &&
                entry.runId === activeRunId &&
                entry.activities.some(
                  (activity) => activity.projectedItem.item.type === "compaction",
                )),
          )))
    ) {
      return { rows, typing: null };
    }
    const detail = progressLine(feed, activeRunId);
    const createdAt = input.latestRun?.startedAt ?? feed.at(-1)?.createdAt ?? "";
    if (typingRow === null || typingRow.detail !== detail || typingRow.createdAt !== createdAt) {
      typingRow = {
        type: "bot-typing",
        id: "bot-typing",
        createdAt,
        ...(detail === undefined ? {} : { detail }),
      };
    }
    return { rows, typing: typingRow };
  };
}
