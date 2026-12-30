import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  GuestMessageId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2Run,
  OrchestrationV2RunStatus,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { TeamRelayThreadShareLevel } from "@t3tools/contracts/teamRelay";
import {
  teamRelayConversationKey,
  teamRelayThreadActionAllowed,
  type TeamRelayChatChannel,
  type TeamRelayChatHistory,
  type TeamRelayChatOverview,
  type TeamRelayThreadActivityEntry,
} from "@t3tools/contracts/teamRelayChat";
import * as DateTime from "effect/DateTime";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import type { TeamRelayLiveState } from "./teamRelay.ts";
import { displayName, type MessagingTimelineItem } from "./teamRelayMessaging.ts";
import { threadHostOnline } from "./teamRelayThreadInvites.ts";

/**
 * Threads other people shared, as every client's Threads list and thread view show them. The relay
 * holds a shared thread as mirrored messages plus comments; here they become the projection the
 * thread timeline draws. No I/O.
 */

export interface SharedThreadRow {
  /** Its conversation key, `g:<groupId>`. */
  readonly key: string;
  readonly groupId: string;
  readonly title: string;
  /** Who shared it; null for this person's own. */
  readonly sharedBy: string | null;
  /** The owner's copy of The Hub is running, so the agent can be messaged. */
  readonly hostOnline: boolean;
  readonly lastActivityAt: number;
  /** Something happened since they last looked. */
  readonly unread: boolean;
  /** Comments they haven't read. */
  readonly unreadCount: number;
}

/**
 * A bot's thread opens from its conversation. This person's own is in their list already, so it
 * shows here only once people have commented on it, which its own view doesn't show.
 */
const isListed = (channel: TeamRelayChatChannel) =>
  channel.kind === "t3_thread" &&
  channel.member &&
  (channel.owner !== true || channel.lastMessage !== undefined) &&
  channel.botThread !== true &&
  channel.threadDeleted !== true;

/** The relay lists a shared thread's owner as its one member. */
export const sharedThreadOwnerName = (
  channel: Pick<TeamRelayChatChannel, "members">,
  overview: Pick<TeamRelayChatOverview, "people">,
): string | null => {
  const owner = channel.members[0];
  return owner === undefined ? null : displayName(owner, overview.people);
};

/** Threads other people shared, and this person's own with comments, newest activity first. */
export function sharedThreadRows(
  overview: TeamRelayChatOverview,
  pings: Readonly<Record<string, number>> = {},
  /** The one on screen is being read. */
  openGroupId: string | null = null,
): ReadonlyArray<SharedThreadRow> {
  return overview.channels
    .filter(isListed)
    .map((channel) => {
      const key = teamRelayConversationKey({ _tag: "group", groupId: channel.groupId });
      return {
        key,
        groupId: channel.groupId,
        title: channel.name,
        sharedBy: channel.owner === true ? null : sharedThreadOwnerName(channel, overview),
        hostOnline: channel.hostOnline === true,
        lastActivityAt: Math.max(channel.lastActivityAt, pings[key] ?? 0),
        unread:
          channel.groupId !== openGroupId &&
          // An owner's agent talks in their own list; only comments are news here.
          ((channel.unreadCount ?? 0) > 0 ||
            (channel.owner !== true && (pings[key] ?? 0) > channel.lastActivityAt)),
        unreadCount: channel.groupId === openGroupId ? 0 : (channel.unreadCount ?? 0),
      };
    })
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt || a.title.localeCompare(b.title));
}

/** The rows a search of the Threads list keeps: by title, or by who shared it. */
export function matchSharedThreadRows(
  rows: ReadonlyArray<SharedThreadRow>,
  query: string,
): ReadonlyArray<SharedThreadRow> {
  const needle = query.trim().toLowerCase();
  if (needle === "") return rows;
  return rows.filter(
    (row) =>
      row.title.toLowerCase().includes(needle) ||
      row.sharedBy?.toLowerCase().includes(needle) === true,
  );
}

/**
 * What this person can do from the shared view. An owner can only comment here: they message
 * their agent, stop it and answer it in their own thread.
 */
export interface SharedThreadAccess {
  readonly level: TeamRelayThreadShareLevel;
  readonly deleted: boolean;
  /** Someone else's thread whose host is away: only reading and comments work. */
  readonly hostOffline: boolean;
  readonly comment: boolean;
  readonly prompt: boolean;
  /** Their level lets them message the agent once the host is back. */
  readonly promptWhenOnline: boolean;
  readonly interrupt: boolean;
  readonly answer: boolean;
}

export function sharedThreadAccess(input: {
  readonly channel: TeamRelayChatChannel;
  readonly pages: ReadonlyArray<TeamRelayChatHistory>;
  readonly live: TeamRelayLiveState | null;
  /** Seconds since the epoch. */
  readonly now: number;
}): SharedThreadAccess {
  const { channel } = input;
  const level = channel.owner === true ? "full" : (channel.level ?? "view");
  const deleted = channel.threadDeleted === true;
  const hostOffline =
    channel.owner !== true &&
    threadHostOnline({
      channel,
      activity: [...input.pages.flatMap((page) => page.activity), ...(input.live?.activity ?? [])],
      now: input.now,
    }) === false;
  const allowed = (action: Parameters<typeof teamRelayThreadActionAllowed>[1]) =>
    !deleted && teamRelayThreadActionAllowed(level, action);
  const agentAllowed = (action: Parameters<typeof teamRelayThreadActionAllowed>[1]) =>
    channel.owner !== true && allowed(action);
  const promptWhenOnline = agentAllowed("send_prompt");
  return {
    level,
    deleted,
    hostOffline,
    comment: allowed("comment"),
    prompt: promptWhenOnline && !hostOffline,
    promptWhenOnline,
    interrupt: agentAllowed("interrupt") && !hostOffline,
    answer: agentAllowed("answer_approval") && !hostOffline,
  };
}

/** Where the page before these starts, or null when they reach the thread's first message. */
export function sharedThreadOlderCursor(pages: ReadonlyArray<TeamRelayChatHistory>): number | null {
  const last = pages.at(-1);
  if (last?.hasMore !== true) return null;
  const oldest = Math.min(
    ...last.messages.map((message) => message.createdAt),
    ...last.activity.map((entry) => entry.createdAt),
  );
  return Number.isFinite(oldest) ? oldest : null;
}

/** Approvals the agent is waiting on, by each request's newest state. */
export function sharedThreadRequests(items: ReadonlyArray<MessagingTimelineItem>) {
  const latest = new Map<
    string,
    Extract<TeamRelayThreadActivityEntry["activity"], { _tag: "request" }>
  >();
  for (const item of items)
    if (item.kind === "activity" && item.entry.activity._tag === "request")
      latest.set(item.entry.activity.requestId, item.entry.activity);
  return [...latest.values()].filter((request) => request.status === "pending");
}

/**
 * What became of an action sent to the owner's copy of The Hub: null once it's done, or when
 * there is none.
 */
export function sharedThreadActionState(
  items: ReadonlyArray<MessagingTimelineItem>,
  actionId: string | null,
): { readonly state: "sending" } | { readonly state: "refused"; readonly reason: string } | null {
  if (actionId === null) return null;
  for (const item of items) {
    const activity = item.kind === "activity" ? item.entry.activity : null;
    if (activity?._tag === "actionResult" && activity.actionId === actionId)
      return activity.outcome === "done"
        ? null
        : { state: "refused", reason: activity.reason ?? "" };
  }
  return { state: "sending" };
}

/** The line above the composer: why the agent can't be messaged, or how the last action is doing. */
export function sharedThreadStatus(
  input: {
    readonly access: SharedThreadAccess;
    readonly action: ReturnType<typeof sharedThreadActionState>;
    /** The owner's name. */
    readonly owner: string;
  },
  resolve: M = mSource,
): string | null {
  const { access, action } = input;
  const name = input.owner;
  if (access.deleted)
    return resolve(msg("The owner deleted this thread. You can still read it here."));
  if (access.hostOffline)
    return access.promptWhenOnline
      ? resolve(
          msg`${{ name }}'s copy of The Hub is offline. You can comment now and message the agent when it's back.`,
        )
      : resolve(
          msg`${{ name }}'s copy of The Hub is offline. New messages show up when it's back.`,
        );
  if (action?.state === "refused")
    return action.reason === ""
      ? resolve(msg("That didn't go through."))
      : resolve(msg`That didn't go through: ${{ reason: action.reason }}`);
  return action?.state === "sending"
    ? resolve(msg`Sending to ${{ name }}'s copy of The Hub…`)
    : null;
}

const WORKING: ReadonlySet<string> = new Set(["preparing", "starting", "running", "waiting"]);
const SHARED_PROVIDER = ProviderInstanceId.make("shared-thread");

const seconds = (value: number) => DateTime.makeUnsafe(value * 1000);

/** The turn under way: the newest run's state, unless its host went away in the middle of it. */
function activeRun(
  items: ReadonlyArray<MessagingTimelineItem>,
  threadId: ThreadId,
): OrchestrationV2Run | null {
  const states = items.flatMap((item) =>
    item.kind === "activity" && item.entry.activity._tag === "run"
      ? [{ ...item.entry.activity, at: item.entry.createdAt }]
      : [],
  );
  const newest = states.at(-1);
  if (newest === undefined || !WORKING.has(newest.status)) return null;
  const began = states.find((state) => state.runId === newest.runId && WORKING.has(state.status));
  const startedAt = seconds(began?.at ?? newest.at);
  return {
    id: RunId.make(newest.runId),
    threadId,
    ordinal: 1,
    providerInstanceId: SHARED_PROVIDER,
    modelSelection: { instanceId: SHARED_PROVIDER, model: "shared" },
    providerThreadId: null,
    userMessageId: MessageId.make(`${newest.runId}:prompt`),
    rootNodeId: null,
    activeAttemptId: null,
    status: newest.status as OrchestrationV2RunStatus,
    requestedAt: startedAt,
    startedAt,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
}

/** Rows by the relay entry they came from, so an unchanged one keeps its identity. */
type SharedThreadRowCache = WeakMap<object, OrchestrationV2ProjectedTurnItem>;

interface SharedThreadProjectionInput {
  readonly channel: Pick<TeamRelayChatChannel, "groupId" | "name">;
  readonly people: TeamRelayChatOverview["people"];
  /** From `mergeConversation`. */
  readonly items: ReadonlyArray<MessagingTimelineItem>;
  readonly hostOffline: boolean;
  /** Ends a message that was too long to send whole. */
  readonly truncatedNote: string;
}

/** Projects one open shared thread, again and again as it grows. Make one per open view. */
export function createSharedThreadProjector() {
  const cache: SharedThreadRowCache = new WeakMap();
  return (input: SharedThreadProjectionInput) => sharedThreadProjection(input, cache);
}

/**
 * The shared thread as its timeline draws it: the mirrored messages, with people's comments where
 * they were made. A message sent twice (once as it happened, once when the thread was shared
 * again) shows once, at its earliest time.
 */
function sharedThreadProjection(
  input: SharedThreadProjectionInput,
  cache: SharedThreadRowCache,
): OrchestrationV2ThreadProjection {
  const threadId = ThreadId.make(input.channel.groupId);
  const rows: OrchestrationV2ProjectedTurnItem[] = [];
  const shown = new Set<string>();
  const row = (
    source: object,
    id: string,
    at: number,
    body:
      | { readonly role: "assistant"; readonly text: string }
      | { readonly role: "user"; readonly text: string; readonly commenter?: string },
  ) => {
    const position = rows.length;
    const cached = cache.get(source);
    if (cached !== undefined) {
      const next = cached.position === position ? cached : { ...cached, position };
      cache.set(source, next);
      rows.push(next);
      return;
    }
    const itemId = TurnItemId.make(id);
    const time = seconds(at);
    const base = {
      id: itemId,
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: position,
      status: "completed" as const,
      title: null,
      startedAt: time,
      completedAt: time,
      updatedAt: time,
      messageId: MessageId.make(id),
      text: body.text,
      attachments: [],
    };
    const made: OrchestrationV2ProjectedTurnItem = {
      position,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: itemId,
      item:
        body.role === "assistant"
          ? { ...base, type: "assistant_message", streaming: false }
          : {
              ...base,
              type: "user_message",
              createdBy: "user",
              creationSource: "web",
              inputIntent: "turn_start",
              ...(body.commenter === undefined
                ? {}
                : {
                    context: {
                      version: 1,
                      records: [],
                      guest: {
                        guestMessageId: GuestMessageId.make(id),
                        name: body.commenter,
                        text: body.text,
                        comment: true,
                      },
                    },
                  }),
            },
    };
    cache.set(source, made);
    rows.push(made);
  };
  for (const item of input.items) {
    if (item.kind === "message") {
      const { message } = item;
      row(message, message.id, message.createdAt, {
        role: "user",
        text: message.content,
        commenter: displayName(message.author, input.people),
      });
      continue;
    }
    const { activity, createdAt } = item.entry;
    if (activity._tag !== "message" || activity.role === "system") continue;
    if (activity.text.trim() === "" || shown.has(activity.messageId)) continue;
    shown.add(activity.messageId);
    row(item.entry, activity.messageId, createdAt, {
      role: activity.role,
      text: activity.truncated ? `${activity.text}…\n\n${input.truncatedNote}` : activity.text,
    });
  }
  const run = input.hostOffline ? null : activeRun(input.items, threadId);
  const times = input.items.map((item) =>
    item.kind === "message" ? item.message.createdAt : item.entry.createdAt,
  );
  const createdAt = seconds(times[0] ?? 0);
  const updatedAt = seconds(times.at(-1) ?? 0);
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("shared-thread"),
      title: input.channel.name,
      providerInstanceId: SHARED_PROVIDER,
      modelSelection: { instanceId: SHARED_PROVIDER, model: "shared" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "web",
      createdAt,
      updatedAt,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    runs: run === null ? [] : [run],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: rows,
    updatedAt,
  };
}
