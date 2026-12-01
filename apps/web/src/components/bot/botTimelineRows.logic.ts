import { isBotChatMessage, MessageId } from "@t3tools/contracts";

import type { TimelineEntry } from "../../session-logic";
import {
  deriveUnsettledRunId,
  groupOwnUserMessages,
  type MessagesTimelineRow,
  type MessagesTimelineRowsInput,
} from "../chat/MessagesTimeline.logic";

export type BotTimelineRowsInput = Pick<
  MessagesTimelineRowsInput,
  "timelineEntries" | "latestRun" | "runningRunId" | "isWorking" | "pendingApprovalRequestIds"
>;

/**
 * A Bot's thread reads as a chat: your messages, its replies to them, what it sends you with
 * `send_to_user`, and what it asks or what fails. Its progress, tools, wakes and routine turns stay
 * out; while it runs, one typing row shows its latest progress line.
 */
/** The Bot's opening line, shown before the user's first message; no turn ever wrote it. */
export interface BotGreeting {
  readonly text: string;
  readonly createdAt: string;
}

/**
 * A Bot opens either with its greeting or with the server's setup prompt as its first message;
 * the prompt is written for the Bot, so the user never sees it.
 */
export function deriveBotTimelineRows(
  input: BotTimelineRowsInput,
  greeting: BotGreeting | null = null,
): MessagesTimelineRow[] {
  const setupPromptId =
    greeting === null
      ? input.timelineEntries.find(
          (entry) => entry.kind === "message" && entry.message.role === "user",
        )?.id
      : undefined;
  const running = input.isWorking && input.latestRun?.turnEnded !== true;
  const activeRunId = running
    ? deriveUnsettledRunId(input.latestRun ?? null, input.runningRunId ?? null)
    : null;
  // A turn's reply is its last message with text: models often end on an empty one after tools.
  const lastReplyByRun = new Map<string, string>();
  for (const entry of input.timelineEntries) {
    if (entry.kind !== "message" || entry.message.role !== "assistant") continue;
    if (entry.message.text.trim() === "") continue;
    lastReplyByRun.set(entry.message.runId ?? entry.id, entry.message.id);
  }
  const finalReplyIds = new Set(lastReplyByRun.values());
  // Turns a wake or routine started answer only through `send_to_user`. What started a run is
  // the first message or wake in it; older runs can arrive without it, and then stay visible.
  // A message the user sends into such a turn makes it theirs, so its reply shows.
  const runStarts = new Map<string, boolean>();
  const userRunIds = new Set<string>();
  for (const entry of input.timelineEntries) {
    const start =
      entry.kind === "work" && entry.entry.itemType === "notification"
        ? { runId: entry.entry.runId, private: true }
        : entry.kind === "message" && entry.message.role === "user"
          ? {
              runId: entry.message.runId,
              private: entry.id !== setupPromptId && !isBotChatMessage(chatSender(entry.message)),
            }
          : null;
    if (!start?.runId) continue;
    if (!runStarts.has(start.runId)) runStarts.set(start.runId, start.private);
    if (entry.kind === "message" && !start.private) userRunIds.add(start.runId);
  }
  const privateRunIds = new Set(
    [...runStarts].flatMap(([runId, isPrivate]) =>
      isPrivate && !userRunIds.has(runId) ? [runId] : [],
    ),
  );
  // Each turn that starts a signed-out MCP server notes it again; the chat keeps the newest.
  const latestSignInByServer = new Map<string, string>();
  for (const entry of input.timelineEntries) {
    const server = entry.kind === "work" ? mcpSignInServer(entry.entry) : undefined;
    if (server !== undefined) latestSignInByServer.set(server, entry.id);
  }
  const signInIds = new Set(latestSignInByServer.values());
  const rows: MessagesTimelineRow[] = greeting === null ? [] : [greetingRow(greeting)];
  for (const entry of input.timelineEntries) {
    if (entry.id === setupPromptId) continue;
    if (
      entry.kind === "message" &&
      entry.message.role === "user" &&
      entry.message.scheduledTaskId !== undefined
    )
      continue;
    const row = botRow(
      entry,
      finalReplyIds,
      privateRunIds,
      activeRunId,
      input.pendingApprovalRequestIds,
      signInIds,
    );
    if (row !== null) rows.push(row);
  }
  // A private turn types nothing to the user; the avatar still shows the Bot thinking.
  if (
    running &&
    !(activeRunId !== null && privateRunIds.has(activeRunId)) &&
    !input.pendingApprovalRequestIds?.size
  ) {
    const detail = progressLine(input.timelineEntries, activeRunId);
    rows.push({
      kind: "bot-typing",
      id: "bot-typing",
      createdAt: null,
      ...(detail === undefined ? {} : { detail }),
    });
  }
  return groupOwnUserMessages(rows);
}

function greetingRow(greeting: BotGreeting): MessagesTimelineRow {
  return botMessageRow(
    MessageId.make("bot-greeting"),
    greeting.text,
    greeting.createdAt,
    null,
    false,
  );
}

/** A message the Bot wrote to the user outside a reply: its greeting, or `send_to_user`. */
function botMessageRow(
  id: MessageId,
  text: string,
  createdAt: string,
  runId: Extract<TimelineEntry, { kind: "sent-message" }>["runId"],
  meta: boolean,
): MessagesTimelineRow {
  return {
    kind: "message",
    id,
    createdAt,
    message: {
      id,
      role: "assistant",
      text,
      runId,
      createdAt,
      updatedAt: createdAt,
      streaming: false,
    },
    showAssistantMeta: meta,
    showAssistantCopyButton: meta,
    assistantCopyStreaming: false,
    botAvatar: true,
  };
}

/** Messages from before `createdBy` was recorded were the user's own. */
function chatSender(message: Extract<TimelineEntry, { kind: "message" }>["message"]) {
  return { ...message, createdBy: message.createdBy ?? "user" };
}

function botRow(
  entry: TimelineEntry,
  finalReplyIds: ReadonlySet<string>,
  privateRunIds: ReadonlySet<string>,
  activeRunId: string | null,
  pendingApprovalRequestIds: MessagesTimelineRowsInput["pendingApprovalRequestIds"],
  signInIds: ReadonlySet<string>,
): MessagesTimelineRow | null {
  switch (entry.kind) {
    case "message": {
      // A chat has no steering: a message sent while the Bot works is just the next message.
      const { inputIntent: _inputIntent, ...message } = entry.message;
      const reply = message.role === "assistant";
      if (
        reply &&
        (!finalReplyIds.has(message.id) ||
          (activeRunId !== null && message.runId === activeRunId) ||
          (message.runId !== null && privateRunIds.has(message.runId)))
      )
        return null;
      return {
        kind: "message",
        id: entry.id,
        createdAt: entry.createdAt,
        message,
        ...(entry.projectedItem === undefined ? {} : { projectedItem: entry.projectedItem }),
        showAssistantMeta: reply,
        showAssistantCopyButton: reply,
        assistantCopyStreaming: message.streaming,
        ...(reply ? { botAvatar: true as const } : {}),
      };
    }
    case "work": {
      const work = entry.entry;
      const item = work.projectedItem?.item;
      const shown =
        work.questionAnswer !== undefined ||
        work.tone === "error" ||
        work.sourceActivityKind === "runtime.error" ||
        (work.itemType === "error" && work.toolLifecycleStatus === "failed") ||
        (item?.type === "approval_request" && pendingApprovalRequestIds?.has(item.requestId)) ||
        signInIds.has(entry.id);
      return shown
        ? {
            kind: "work",
            id: entry.id,
            createdAt: entry.createdAt,
            groupedEntries: [work],
            isExpandedToolGroup: false,
          }
        : null;
    }
    case "event":
      // The Bot's reply names the workers it starts; the panel lists them.
      return entry.projectedItem.item.type === "thread_created"
        ? null
        : {
            kind: "event",
            id: entry.id,
            createdAt: entry.createdAt,
            projectedItem: entry.projectedItem,
          };
    case "proposed-plan":
      return {
        kind: "proposed-plan",
        id: entry.id,
        createdAt: entry.createdAt,
        proposedPlan: entry.proposedPlan,
      };
    case "html-render":
      return {
        kind: "html-render",
        id: entry.id,
        createdAt: entry.createdAt,
        htmlRender: entry.htmlRender,
      };
    case "sent-message":
      return botMessageRow(
        MessageId.make(entry.id),
        entry.text,
        entry.createdAt,
        entry.runId,
        true,
      );
    case "mcp-app":
      return {
        kind: "mcp-app",
        id: entry.id,
        createdAt: entry.createdAt,
        sourceThreadId: entry.sourceThreadId,
        itemId: entry.itemId,
        revision: entry.revision,
        mcpApp: entry.mcpApp,
      };
  }
}

/** The MCP server a "Sign in" notice is for: only the user can sign the Bot's session in. */
function mcpSignInServer(
  work: Extract<TimelineEntry, { kind: "work" }>["entry"],
): string | undefined {
  const payload = work.structuredPayload;
  return payload?.type === "system_notice" ? payload.mcpSignIn?.server : undefined;
}

/** The last line of the running turn's latest progress message, as plain text. */
function progressLine(
  entries: ReadonlyArray<TimelineEntry>,
  activeRunId: string | null,
): string | undefined {
  const progress = entries.findLast(
    (entry) =>
      entry.kind === "message" &&
      entry.message.role === "assistant" &&
      entry.message.runId === activeRunId &&
      entry.message.text.trim() !== "",
  );
  if (progress?.kind !== "message") return undefined;
  return progress.message.text
    .trim()
    .split("\n")
    .findLast((line) => line.trim() !== "")
    ?.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replaceAll("`", "")
    .trim();
}
