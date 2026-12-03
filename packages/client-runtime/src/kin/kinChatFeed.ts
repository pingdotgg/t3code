// @effect-diagnostics globalDate:off - Pure view helpers format host ISO times for React render, outside an Effect runtime.
import { kinNow } from "./kinNow.ts";
import { kinMessageText } from "./kinMessagePage.ts";
import {
  EnvironmentAuthorizationError,
  KIN_TEXT_LOCALE,
  KinTaskCardState,
  type EnvironmentId,
  type KinChatHistoryInput,
  type KinChatId,
  type KinMessage,
  type KinOrgsListResult,
  type KinPersonId,
  type KinRecordKey,
  type KinWidget,
  kinIsBrief,
  kinThreadLinksAsWords,
  kinWhenFormat,
  scanKinDocFences,
} from "@t3tools/contracts";
import { KIN_VISUAL_FILE_SCHEME } from "@t3tools/shared/kinVisual";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";

import { formatConjunctionList } from "../listFormat.ts";
import { kinAttachmentSummary } from "./kinAttachments.ts";
import { kinMessageOnMyClock } from "./kinAway.ts";
import { kinHostLink, type KinRouteHost } from "./kinHost.ts";
import {
  applyKinChatHistory,
  emptyKinChat,
  type KinChatClosedReason,
  type KinChatState,
} from "./kinInboxModel.ts";
import { kinTapAnswersChoice, kinTapLine } from "./kinTap.ts";
import { kinLinkLabel, kinSafeWebUrl } from "./kinLinks.ts";
import { kinAskTurnKey, kinPostedReplyWakeup, kinReplyKey, type KinHeldDraft } from "./kinLive.ts";
import { kinReplyButtons, type KinReplyButton } from "./kinReplyButtons.ts";
import { kinPlainTables, kinSentences } from "./kinScreenState.ts";
import type { KinSynced } from "./kinStreams.ts";

export const KIN_HISTORY_PAGE_SIZE = 50;

// Screen state

export type KinChatScreenState =
  | { readonly _tag: "loading" }
  | { readonly _tag: "offline" }
  | { readonly _tag: "noHost" }
  /** The route's environment isn't paired with this device. */
  | { readonly _tag: "unpaired" }
  | { readonly _tag: "unauthorized" }
  | { readonly _tag: "noIdentity" }
  | { readonly _tag: "error"; readonly message: string; readonly retry: "orgs" | "chat" }
  /** The stream ended: the viewer left, or the host refused the chat. */
  | { readonly _tag: "gone"; readonly reason: "left" | KinChatClosedReason }
  | {
      readonly _tag: "ready";
      readonly environmentId: EnvironmentId;
      readonly connected: boolean;
      /** Known to be unreachable; false while the first attempt is still under way. */
      readonly offline: boolean;
      readonly chat: KinSynced<KinChatState>;
      /** The stream failed after the feed loaded; shown above the cached list. */
      readonly error: string | null;
    };

const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);

/** The same host rules as the inbox (`kinInboxScreenState`), over one chat's stream. */
export function kinChatScreenState(
  host: KinRouteHost,
  chat: AsyncResult.AsyncResult<KinSynced<KinChatState>, unknown> | null,
): KinChatScreenState {
  if (host._tag === "searching") return { _tag: "loading" };
  if (host._tag === "none") return { _tag: "noHost" };
  if (host._tag === "unpaired") return { _tag: "unpaired" };
  if (host.probe._tag === "unauthorized") return { _tag: "unauthorized" };
  if (host.probe._tag === "noIdentity") return { _tag: "noIdentity" };
  if (host.probe._tag === "error" && !host.probe.transient) {
    return { _tag: "error", message: host.probe.message, retry: "orgs" };
  }
  const loaded = chat === null ? null : Option.getOrNull(AsyncResult.value(chat));
  if (host.probe._tag === "error" && loaded === null) {
    return { _tag: "error", message: "Couldn't reach Avalon Flow.", retry: "orgs" };
  }
  const offline = kinHostLink(host) === "offline";
  if (chat === null || chat._tag === "Initial") {
    return offline ? { _tag: "offline" } : { _tag: "loading" };
  }
  let message: string | null = null;
  if (chat._tag === "Failure") {
    const error = Cause.squash(chat.cause);
    if (isAuthorizationError(error)) return { _tag: "unauthorized" };
    const text = error instanceof Error && error.message.length > 0 ? error.message : null;
    message = text ?? "Avalon Flow didn't answer.";
  }
  if (loaded !== null) {
    const { value } = loaded;
    if (value.left) return { _tag: "gone", reason: "left" };
    if (value.closed !== null) return { _tag: "gone", reason: value.closed };
    return {
      _tag: "ready",
      environmentId: host.environmentId,
      connected: host.connected,
      offline,
      chat: loaded,
      // Offline, the notice already says why the feed stopped.
      error: host.connected ? message : null,
    };
  }
  if (offline) return { _tag: "offline" };
  if (!host.connected) return { _tag: "loading" };
  return { _tag: "error", message: message ?? "Avalon Flow didn't answer.", retry: "chat" };
}

/** Why a chat can't be shown, in words: never the host's reason code. */
export function kinChatGoneCopy(reason: "left" | KinChatClosedReason): {
  readonly title: string;
  readonly detail: string;
} {
  switch (reason) {
    case "left":
      return {
        title: "You were removed from this chat",
        detail: "Ask the chat's owner to add you back.",
      };
    case "disabled":
      return {
        title: "Avalon Flow is turned off on this server",
        detail: "Ask whoever runs Avalon Flow here to turn it back on, then come back.",
      };
    case "limit":
      return {
        title: "Too many chats are open",
        detail: "Close a few chats on this device, then open this one again.",
      };
    case "not_found":
    case "not_allowed":
      return {
        title: "This chat isn't available",
        detail: "It may have been removed, or you're no longer a member.",
      };
    default:
      return {
        title: "This chat isn't available",
        detail: "Avalon Flow couldn't open this chat. Go back to your chats and open it again.",
      };
  }
}

// Paging

/** The next "Load earlier" page, or null when nothing older can exist. */
export function kinEarlierPage(
  chatId: KinChatId,
  messages: ReadonlyArray<KinMessage>,
  exhausted: boolean,
  /** The chat's seq at its last clear, 0 when it never was: its first message is the next. */
  clearedSeq: number,
): KinChatHistoryInput | null {
  const oldest = messages[0];
  if (exhausted || oldest === undefined || oldest.seq <= clearedSeq + 1) return null;
  return { chatId, beforeSeq: oldest.seq, limit: KIN_HISTORY_PAGE_SIZE };
}

/** "Load earlier" pages held under the stream, and the page in flight. */
export interface KinPaging {
  readonly earlier: KinChatState;
  /** The stream's oldest seq when the first earlier page was read. */
  readonly anchorSeq: number | null;
  readonly exhausted: boolean;
  /** The page in flight, by request number. */
  readonly request: number | null;
  readonly error: string | null;
}

export const initialKinPaging: KinPaging = {
  earlier: emptyKinChat,
  anchorSeq: null,
  exhausted: false,
  request: null,
  error: null,
};

/**
 * The paging that still fits the stream. Earlier pages end where the stream started when they
 * were read; once a reset or reload moves the stream's start later, they would leave a hole.
 */
export function kinActivePaging(paging: KinPaging, live: KinChatState): KinPaging {
  if (paging.anchorSeq === null) return paging;
  const oldest = live.messages[0]?.seq;
  return live.needsHistoryReload || oldest === undefined || oldest > paging.anchorSeq
    ? initialKinPaging
    : paging;
}

/** Earlier pages under the live stream. The stream's copy of a message or widget wins. */
export function mergeKinFeed(live: KinChatState, earlier: KinChatState): KinChatState {
  if (earlier.messages.length === 0 && earlier.widgets.length === 0) return live;
  const merged = applyKinChatHistory(earlier, {
    messages: live.messages,
    widgets: live.widgets,
    hasMore: false,
  });
  // Reactions stay the stream's: its backlog carries the chat's whole live set, older pages too.
  return { ...live, messages: merged.messages, widgets: merged.widgets };
}

// Rows

export interface KinFeedViewer {
  readonly personId: KinPersonId | null;
  readonly agentNames: ReadonlyMap<string, string>;
  /** The reader's first name, for a brief's greeting. */
  readonly firstName?: string | null;
  /** Agents the host marks retired; absent reads as none. */
  readonly retiredAgents?: ReadonlySet<string>;
  /** People by member id, in a group whose members are loaded; a role stands in without it. */
  readonly memberNames?: ReadonlyMap<string, string>;
}

export type KinFeedRow =
  | {
      readonly type: "message";
      readonly key: string;
      readonly message: KinMessage;
      readonly footerInFeed?: true;
      readonly own: boolean;
      /** Who wrote it, for others' messages; the author line shows only when `showAuthor`. */
      readonly authorLabel: string;
      readonly authorKind: "agent" | "person";
      readonly showAuthor: boolean;
      /** The row above is a bubble by the same author, so this one sits tight under it. */
      readonly continues: boolean;
    }
  | {
      readonly type: "footer";
      readonly key: string;
      readonly message: KinMessage;
      readonly buttons?: ReadonlyArray<KinReplyButton>;
    }
  /** A reply still streaming. Its key is its durable message's, so the bubble stays in place. */
  | {
      readonly type: "draft";
      readonly key: string;
      readonly draft: KinHeldDraft;
      readonly authorLabel: string;
      readonly showAuthor: boolean;
      readonly continues: boolean;
    }
  | {
      readonly type: "system";
      readonly key: string;
      readonly message: KinMessage;
      /** A notice's heading, when the host gave it one as its own first paragraph. */
      readonly title: string | null;
      /** What the line reads; a no-reply notice drops its "send it again" ask. */
      readonly text: string;
      /** The notice that no agent is running offers the way to Agents. */
      readonly openAgents: boolean;
      /** The viewer's message to send again when the lead didn't answer it; null offers nothing. */
      readonly retry: string | null;
      /** The task or project a hand-off notice is about, to open from the line; null for none. */
      readonly open: KinNoticeOpen | null;
      /** The Team-room discussion the line names, to open from it; null for none. */
      readonly discussionId: string | null;
    }
  /**
   * Words carried into this chat (`relay`): `sent_by` what one agent asked another, `reply_from`
   * the answer or a Team-room outcome (`discussionId` links it). With `personLabel`, a person's
   * words an agent passed on ("Sent by Rhea, via Chief of staff"), `text` their words alone.
   * `summary` is the one line an agent's row folds to; null keeps the row open (`kinRelaySummary`).
   */
  | {
      readonly type: "relay";
      readonly key: string;
      readonly message: KinMessage;
      readonly relay: "sent_by" | "reply_from";
      readonly agentLabel: string;
      readonly discussionId: string | null;
      readonly summary: string | null;
      readonly personLabel?: string;
      readonly text?: string;
      /** "Sent after reading: mail from …": the outside text the sending turn had read. */
      readonly afterReading?: string;
    }
  /**
   * A centred time divider: it starts each local day and any message after a quiet gap
   * (`KIN_TIME_GAP_MS`). `label` is relative to the day the rows were built on.
   */
  | { readonly type: "day"; readonly key: string; readonly label: string }
  | {
      readonly type: "fold";
      readonly key: string;
      readonly runId: string;
      readonly count: number;
      readonly authors: ReadonlyArray<string>;
      /** The run's last `decision` message body, if it reached one. */
      readonly decision: string | null;
      /** The Team-room discussion the run is, or null for any other run. */
      readonly discussionId: string | null;
      /** The discussion is still going, as its host last said; false for any other run. */
      readonly open: boolean;
      readonly expanded: boolean;
      /** The run's latest seq, seen once the fold is on screen. */
      readonly lastSeq: number;
    };

type KinFoldFeedRow = Extract<KinFeedRow, { readonly type: "fold" }>;

/** "Tech lead and Agent talked it over": who a folded run's agents are, and whether they still are. */
export const kinFoldTalk = (row: Pick<KinFoldFeedRow, "authors" | "open">) =>
  `${row.authors.length === 0 ? "Agents" : formatConjunctionList(row.authors, KIN_TEXT_LOCALE)} ${row.open ? "are still talking it over" : "talked it over"}`;

/** A folded run's decision, as its first line in plain text; the decision itself is markdown. */
export const kinFoldDecision = (row: Pick<KinFoldFeedRow, "decision">) =>
  row.decision === null
    ? null
    : (row.decision
        .split("\n")
        .find((line) => line.trim().length > 0)
        ?.replace(/[*_`#>]/g, "")
        .trim() ?? "");

const ROLE_LABELS = { owner: "Owner", member: "Member", guest: "Guest" } as const;

function kinAuthorLabel(message: KinMessage, viewer: KinFeedViewer): string {
  const { author } = message;
  if (author._tag === "agent") return viewer.agentNames.get(author.agentId) ?? "Agent";
  if (author._tag === "human")
    return viewer.memberNames?.get(author.memberId) ?? ROLE_LABELS[message.authorRole];
  return "Avalon Flow";
}

/**
 * A teammate's request passed on reads `Zoya asked Chief of staff:\n"…"`, so an agent reading the
 * chat never takes it for the owner's own words; under its "Sent by" header only the quote shows.
 */
const kinRelayWords = (body: string) => {
  const quoted = /^[^\n]+ asked [^\n]+:\n"([\s\S]*)"$/.exec(body);
  return quoted?.[1] ?? body;
};

/**
 * The first line an agent's relayed words fold to, as T3 folds a message from another thread:
 * the full reply already sits in the chat it came from. A reply holding a card, a chart or visual,
 * or ending on a question stays open (null), so nothing the owner may act on hides behind a tap.
 */
function kinRelaySummary(
  message: Pick<KinMessage, "body" | "widgetId">,
  kind: "sent_by" | "reply_from",
): string | null {
  const lines: Array<string> = [];
  let fenced = false;
  for (const line of message.body.split(/\r?\n/)) {
    if (/^\s{0,3}(```|~~~)/.test(line)) fenced = !fenced;
    else if (!fenced && line.trim() !== "") lines.push(line);
  }
  const summary = kinPlainText(lines[0] ?? "");
  if (kind === "sent_by") return summary;
  const asks = /\?$/.test(kinPlainText(lines.at(-1) ?? ""));
  if (message.widgetId !== null || scanKinDocFences(message.body).found.length > 0 || asks)
    return null;
  return summary;
}

const kinRelayAfterReading = (relay: NonNullable<KinMessage["relay"]>) =>
  relay.afterReading === undefined
    ? {}
    : { afterReading: `Sent after reading: ${relay.afterReading}` };

const isSystem = (message: KinMessage) =>
  message.kind === "system" || message.author._tag === "system";

type SystemRow = Extract<KinFeedRow, { readonly type: "system" }>;

/** What a notice opens: a task ("W-7", "M-2") or a project ("P-2"). */
export type KinNoticeOpen = {
  readonly key: KinRecordKey;
  readonly kind: "task" | "project";
  readonly label: string;
};
// The host's notices of a task or project that came to someone (`assignNotices.ts`).
const HANDED = "kin-assign-";
const NOTICE_KEY = /\b([A-Z]{1,4})-(\d{1,6})\b/;
/** The one entry a hand-off notice names, to open from it; a list of several opens none. */
const kinNoticeOpen = (message: Pick<KinMessage, "messageId" | "body">) => {
  if (!message.messageId.startsWith(HANDED) || message.body.includes("\n")) return null;
  const found = NOTICE_KEY.exec(message.body);
  if (found === null) return null;
  const key: KinRecordKey = `${found[1]}-${found[2]}`;
  const project = found[1] === "P";
  return {
    key,
    kind: project ? "project" : "task",
    label: project ? "Open project" : "Open task",
  } satisfies KinNoticeOpen;
};

// The no-agent notice leads with a heading paragraph ("No agent is running\n\nNobody is …").
const NOTICE_HEADING = /^([^\n.:!?]{1,60})\n\n([\s\S]+)$/;
const noticeHeading = (body: string) => {
  const found = NOTICE_HEADING.exec(body);
  return found === null ? { title: null, text: body } : { title: found[1]!, text: found[2]! };
};
// `hostBackup.ts` posts it while no agent is awake.
const NO_AGENT_NOTICE = "kin-no-lead:";

// The host's notices for a reply that never came (KinReplyBridge); their ids carry the wake-up.
const FAILED_NOTICES = ["kin-no-reply:", "kin-partway:", "kin-failed:"];
const retryNotice = (message: KinMessage) =>
  kinFailedTurnNotice(message) || message.messageId.startsWith("kin-retrying:");
/** The host's notice for a turn that ended without its reply; "trying again" is not one. */
export const kinFailedTurnNotice = (message: Pick<KinMessage, "messageId">) =>
  FAILED_NOTICES.some((prefix) => message.messageId.startsWith(prefix));
/**
 * What each retry notice could send again: the viewer's words when the last thing they sent before
 * it was typed. The notice names only its wake-up, so this is the feed's best reading; after a tap
 * it offers nothing, since the host gives a tap back to its card to be tapped again.
 */
function retryInputs(messages: ReadonlyArray<KinMessage>, personId: KinPersonId | null) {
  const inputs = new Map<string, string | null>();
  let last: string | null = null;
  for (const message of messages) {
    const own = message.author._tag === "human" && message.author.personId === personId;
    // Retry resends words, and the host brings back their files; a picture alone has none.
    if (own && message.kind === "text" && message.status === "posted")
      last = message.body.trim() === "" ? null : message.body;
    else if (own && message.kind === "widget_action") last = null;
    else if (retryNotice(message)) inputs.set(message.messageId, last);
  }
  return inputs;
}
// "Trying again" stops offering Retry once the agent speaks: the host's own retry worked.
const hostRetrying = (message: KinMessage) => message.messageId.startsWith("kin-retrying:");
// The host rewrites a "trying again" line this way once its retry worked; a healed failure says nothing.
const healedRetry = (message: KinMessage) =>
  hostRetrying(message) && message.body.endsWith("Tried again and it worked.");
// Hosts before Retry asked the owner to resend in the notice itself.
const RETRY_HINT = /\s*Send your message again[^.]*\.\s*$/;
// The host's reason for a reply it withheld unexpectedly says nothing the owner can act on but Retry.
const WITHHELD_UNEXPECTED =
  /'s reply couldn't be posted: (?:Kin|Avalon Flow) couldn't post it for a reason it didn't expect[\s\S]*$/;
const noticeText = (body: string) =>
  body.replace(RETRY_HINT, "").replace(WITHHELD_UNEXPECTED, "'s reply didn't arrive.");

// A deleted message stays in its run, so deleting one doesn't split the fold in two.
const foldRunId = (message: KinMessage) =>
  message.author._tag === "agent" ? message.floorRunId : null;

type MessageRow = Extract<KinFeedRow, { readonly type: "message" }>;

// A bridged reply shares its draft's key, so the list keeps the bubble when the message lands.
const messageRowKey = (message: KinMessage) =>
  message.author._tag === "agent" && message.clientMessageId?.startsWith("reply:")
    ? message.clientMessageId
    : message.messageId;

// A card tap shows as the button's label and the card's title, never its JSON or the card itself.
const shownMessage = (message: KinMessage): KinMessage => {
  // Bills added from Money ride on their card's message; they show in its review list.
  if (isSystem(message) && message.widgetId?.startsWith("bills:") === true)
    return { ...message, body: "", attachments: [] };
  // A host card's body is its inbox summary; the card says the same, so it isn't repeated.
  if (isSystem(message) && message.widgetId !== null)
    return message.body === "" ? message : { ...message, body: "" };
  if (message.kind !== "widget_action") return message;
  return { ...message, body: kinTapLine(message.body), widgetId: null };
};

// Rows for unchanged messages keep their identity, so one new message doesn't redraw every bubble.
const messageRows = new WeakMap<KinMessage, MessageRow>();

function messageRow(message: KinMessage, fields: Omit<MessageRow, "type" | "key" | "message">) {
  const held = messageRows.get(message);
  if (
    held !== undefined &&
    held.own === fields.own &&
    held.authorLabel === fields.authorLabel &&
    held.authorKind === fields.authorKind &&
    held.showAuthor === fields.showAuthor &&
    held.continues === fields.continues
  ) {
    return held;
  }
  const row: MessageRow = {
    type: "message",
    key: messageRowKey(message),
    message: shownMessage(message),
    ...fields,
  };
  messageRows.set(message, row);
  return row;
}

/** A quiet spell this long between two messages puts a time divider before the second. */
const KIN_TIME_GAP_MS = 30 * 60_000;

type DayRow = Extract<KinFeedRow, { readonly type: "day" }>;
const dayRows = new WeakMap<KinMessage, DayRow>();

function dayRow(first: KinMessage, key: string, now: Date): DayRow {
  const label = kinTimeDividerLabel(first.createdAt, now);
  const held = dayRows.get(first);
  if (held !== undefined && held.key === key && held.label === label) return held;
  const row: DayRow = { type: "day", key, label };
  dayRows.set(first, row);
  return row;
}

const gapBefore = (previousAt: string | null, at: string) =>
  previousAt !== null && Date.parse(at) - Date.parse(previousAt) >= KIN_TIME_GAP_MS;

// Agents by agent id, so a draft (which names only its agent) groups with the messages before it.
const authorKey = (message: KinMessage) =>
  message.author._tag === "system"
    ? "system"
    : message.author._tag === "agent"
      ? `agent:${message.author.agentId}`
      : message.author.memberId;

// The server's `isAgentHandoff` (apps/server/src/kin/chat/sharing.ts); the two must say the same.
// What one agent passed another is that agent's input: a device may still hold rows sent before.
const handoffPrefixes = ["kin-handoff:", "kin-handoff-back:"] as const;
const isAgentHandoff = (message: KinMessage) =>
  message.discussionId === undefined &&
  message.relay?.personId === undefined &&
  handoffPrefixes.some((prefix) => message.messageId.startsWith(prefix));

type FeedEntry = KinMessage | KinHeldDraft;

const FLOOR_RUN_ID = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

// A Team-room ask spends a floor grant; team_say writes into the discussion's synthetic run.
function teamCardScope(card: KinMessage, reply: KinMessage) {
  return (
    card.discussionId === undefined &&
    card.floorRunId !== null &&
    FLOOR_RUN_ID.test(card.floorRunId) &&
    reply.discussionId !== undefined &&
    reply.floorRunId === `team:${reply.discussionId}`
  );
}

function sameCardTurn(card: KinMessage, entry: FeedEntry) {
  if (entry.sourceWakeupId === undefined || entry.sourceWakeupId !== card.sourceWakeupId)
    return false;
  if ("draftId" in entry)
    return (
      card.author._tag === "agent" &&
      card.author.agentId === entry.agentId &&
      card.floorRunId === null &&
      card.discussionId === undefined
    );
  return (
    entry.kind === "text" &&
    entry.status === "posted" &&
    entry.author._tag === "agent" &&
    card.author._tag === "agent" &&
    entry.author.agentId === card.author.agentId &&
    entry.author.threadId === card.author.threadId &&
    entry.orgId === card.orgId &&
    entry.chatId === card.chatId &&
    ((entry.floorRunId === card.floorRunId && entry.discussionId === card.discussionId) ||
      teamCardScope(card, entry)) &&
    entry.relay === undefined
  );
}

function isStandaloneCard(message: KinMessage) {
  return (
    message.sourceWakeupId !== undefined &&
    message.author._tag === "agent" &&
    message.kind === "text" &&
    message.status === "posted" &&
    message.relay === undefined &&
    message.widgetId !== null &&
    message.body.trim() === ""
  );
}

// Move only card-only rows, and never across another turn. Keep each card in its original order.
function replyBeforeCards(
  messages: ReadonlyArray<KinMessage>,
  drafts: ReadonlyArray<KinHeldDraft>,
) {
  const entries: ReadonlyArray<FeedEntry> =
    drafts.length === 0 ? messages : [...messages, ...drafts];
  const ordered: FeedEntry[] = [];
  const teamCardRuns = new Map<KinMessage, string>();
  let cards: KinMessage[] = [];
  for (const entry of entries) {
    const draft = "draftId" in entry;
    const card = !draft && isStandaloneCard(entry);
    if (
      cards.length > 0 &&
      (!sameCardTurn(cards[0]!, entry) ||
        (!draft && !card && (entry.widgetId !== null || entry.body.trim() === "")))
    ) {
      ordered.push(...cards);
      cards = [];
    }
    if (card) cards.push(entry);
    else {
      ordered.push(entry);
      if (!draft && cards.length > 0 && teamCardScope(cards[0]!, entry)) {
        for (const held of cards) teamCardRuns.set(held, entry.floorRunId!);
        ordered.push(...cards);
        cards = [];
      }
    }
  }
  ordered.push(...cards);
  return { ordered: placeDeferredAsks(ordered), teamCardRuns };
}

// An unrelated row can break the ordinary grouping; only these asks still belong below their words.
function placeDeferredAsks(entries: ReadonlyArray<FeedEntry>): ReadonlyArray<FeedEntry> {
  const asks: Array<{ entry: KinMessage; index: number }> = [];
  for (const [index, entry] of entries.entries()) {
    if (!("draftId" in entry) && entry.ordinaryTurnAsk === true && isStandaloneCard(entry))
      asks.push({ entry, index });
  }
  if (asks.length === 0) return entries;
  const lastReply = new Map<string, number>();
  for (const [index, entry] of entries.entries()) {
    if ("draftId" in entry || kinPostedReplyWakeup(entry) === undefined) continue;
    const turn = kinAskTurnKey(entry);
    if (turn !== null) lastReply.set(turn, index);
  }
  const moved = new Set<number>();
  const after = new Map<number, KinMessage[]>();
  for (const { entry, index } of asks) {
    const turn = kinAskTurnKey(entry);
    const at = turn === null ? undefined : lastReply.get(turn);
    if (at === undefined || at <= index) continue;
    moved.add(index);
    const group = after.get(at);
    if (group === undefined) after.set(at, [entry]);
    else group.push(entry);
  }
  return moved.size === 0
    ? entries
    : entries.flatMap((entry, index) =>
        moved.has(index) ? [] : [entry, ...(after.get(index) ?? [])],
      );
}

type ReplyFooterRow = Extract<KinFeedRow, { type: "footer" }>;

const deferredFooters = new WeakMap<
  MessageRow,
  { readonly body: MessageRow; readonly footer: ReplyFooterRow }
>();

function deferredFooter(row: MessageRow) {
  let held = deferredFooters.get(row);
  if (held === undefined) {
    held = {
      body: { ...row, footerInFeed: true },
      footer: { type: "footer", key: `footer:${row.key}`, message: row.message },
    };
    deferredFooters.set(row, held);
  }
  return held;
}

// Mirrors `replyGroupKey` in apps/server/src/kin/chat/KinChatRepository.ts (used by
// apps/server/src/kin/chat/ownMessages.ts). `messageForViewer` in
// apps/server/src/kin/chat/messageView.ts strips `clientMessageId` for human viewers, so
// consecutive same-turn text bubbles without keys also group by `sourceWakeupId`.
const CONTINUATION_SUFFIX = /~b(?:[2-9]|[1-9][0-9]+)$/;
const REPLY_KEY_PREFIX = /^(?:send:)?(?:reply:|kin-send:)/;

function continuesReply(previous: KinMessage, next: KinMessage) {
  if (
    next.seq !== previous.seq + 1 ||
    previous.progress === true ||
    next.progress === true ||
    previous.author._tag !== "agent" ||
    previous.status !== "posted" ||
    previous.kind !== "text" ||
    previous.widgetId !== null ||
    next.widgetId !== null ||
    previous.form === "brief" ||
    next.form === "brief" ||
    previous.turnChanges !== undefined ||
    previous.body.trim() === "" ||
    next.body.trim() === "" ||
    previous.floorRunId !== next.floorRunId ||
    previous.discussionId !== next.discussionId ||
    !sameCardTurn(previous, next)
  )
    return false;
  const key = previous.clientMessageId;
  const continuation = next.clientMessageId;
  if (key === undefined && continuation === undefined) return true;
  return (
    key !== undefined &&
    REPLY_KEY_PREFIX.test(key) &&
    continuation !== undefined &&
    CONTINUATION_SUFFIX.test(continuation) &&
    continuation.replace(CONTINUATION_SUFFIX, "") === key.replace(CONTINUATION_SUFFIX, "")
  );
}

function cardFooterAnchors(rows: ReadonlyArray<KinFeedRow>) {
  const anchors = new Map<number, number>();
  for (let index = 1; index < rows.length; index += 1) {
    const card = rows[index]!;
    const reply = rows[index - 1]!;
    if (
      card.type !== "message" ||
      !isStandaloneCard(card.message) ||
      reply.type !== "message" ||
      reply.message.body.trim() === "" ||
      !sameCardTurn(card.message, reply.message)
    )
      continue;
    const firstCard = index;
    while (index + 1 < rows.length) {
      const next = rows[index + 1]!;
      if (
        next.type !== "message" ||
        !isStandaloneCard(next.message) ||
        !sameCardTurn(next.message, reply.message)
      )
        break;
      index += 1;
    }
    for (let i = firstCard - 1; i >= 0; i -= 1) {
      const words = rows[i]!;
      if (
        words.type !== "message" ||
        words.message.body.trim() === "" ||
        !sameCardTurn(card.message, words.message)
      )
        break;
      anchors.set(i, index);
    }
  }
  return anchors;
}

// Do this after folding: neither a collapsed discussion nor an intervening row lends out footers.
function placeReplyFooters(rows: ReadonlyArray<KinFeedRow>, buttonsInMenu: boolean) {
  const replyButtons = (message: Parameters<typeof kinReplyButtons>[0]) =>
    buttonsInMenu ? [] : kinReplyButtons(message);
  const anchors = cardFooterAnchors(rows);
  const footers = new Map<number, ReplyFooterRow[]>();
  const out: KinFeedRow[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const first = rows[index]!;
    if (first.type === "message") {
      let last = first;
      let group: MessageRow[] | undefined;
      while (index + 1 < rows.length) {
        const next = rows[index + 1]!;
        if (next.type !== "message" || !continuesReply(last.message, next.message)) break;
        (group ??= [first]).push(next);
        last = next;
        index += 1;
      }
      const anchor = anchors.get(index);
      if (group !== undefined) {
        for (const row of group) out.push(deferredFooter(row).body);
        const buttons = replyButtons({
          ...last.message,
          links: group.flatMap((row) => row.message.links ?? []),
        });
        if (buttons.length > 0 || (last.message.turnChanges?.count ?? 0) > 0) {
          const footer: ReplyFooterRow = {
            ...deferredFooter(last).footer,
            buttons,
          };
          if (anchor === undefined) out.push(footer);
          else addFooter(anchor, footer);
        }
      } else if (
        anchor !== undefined &&
        ((first.message.turnChanges?.count ?? 0) > 0 || replyButtons(first.message).length > 0)
      ) {
        const held = deferredFooter(first);
        out.push(held.body);
        addFooter(anchor, held.footer);
      } else out.push(first);
    } else out.push(first);
    const after = footers.get(index);
    if (after !== undefined) out.push(...after);
  }
  return out;

  function addFooter(anchor: number, footer: ReplyFooterRow) {
    const existing = footers.get(anchor);
    if (existing === undefined) footers.set(anchor, [footer]);
    else existing.push(footer);
  }
}

// Only a posted reply clears a turn's updates: a turn that failed, was stopped or skipped keeps them.
function repliedTurns(messages: ReadonlyArray<KinMessage>) {
  const turns = new Set<string>();
  for (const message of messages) {
    const wakeupId = kinPostedReplyWakeup(message);
    if (wakeupId !== undefined) turns.add(wakeupId);
  }
  return turns;
}

/**
 * A floor run of two or more consecutive messages from more than one agent folds into one line;
 * an expanded run lists its messages after that line. One agent's run shows as grouped bubbles.
 */
export function buildKinFeedRows(
  messages: ReadonlyArray<KinMessage>,
  viewer: KinFeedViewer,
  expandedRuns: ReadonlySet<string>,
  now: Date = kinNow(),
  drafts: ReadonlyArray<KinHeldDraft> = [],
  /**
   * The Team room, where discussions are the point: each opens by default under its line, and
   * `expandedRuns` lists the ones the viewer closed.
   */
  openRuns = false,
  /** The host's `clearUpdates`: a turn's progress updates go once its reply is posted. */
  clearUpdates = false,
  /** A reply's buttons live in its message menu, so a footer row holds only its receipt. */
  buttonsInMenu = false,
): ReadonlyArray<KinFeedRow> {
  const replied = clearUpdates ? repliedTurns(messages) : null;
  const visible = messages
    .filter(
      (message) =>
        message.status !== "dismissed" &&
        !(
          message.progress === true &&
          message.sourceWakeupId !== undefined &&
          replied?.has(message.sourceWakeupId) === true
        ) &&
        !isAgentHandoff(message) &&
        !healedRetry(message) &&
        !(message.kind === "widget_action" && kinTapAnswersChoice(message.body)),
    )
    .map((message) => kinMessageOnMyClock(message));
  const { ordered, teamCardRuns } = replyBeforeCards(visible, drafts);
  const runOf = (message: KinMessage) => teamCardRuns.get(message) ?? foldRunId(message);
  const rows: KinFeedRow[] = [];
  const foldKeys = new Set<string>();
  let previousAuthor: string | null = null;
  let previousDay: string | null = null;
  let previousAt: string | null = null;

  const startDay = (message: KinMessage) => {
    // An older card under a newer reply does not start a backwards time divider.
    if (message.widgetId !== null && previousAt !== null && message.createdAt < previousAt) return;
    const day = kinLocalDayKey(message.createdAt);
    const gap = gapBefore(previousAt, message.createdAt);
    previousAt = message.createdAt;
    if (day === previousDay && !gap) return;
    const key = day === previousDay ? `time:${messageRowKey(message)}` : `day:${day}`;
    previousDay = day;
    previousAuthor = null;
    rows.push(dayRow(message, key, now));
  };

  const retries = retryInputs(messages, viewer.personId);
  // A card keeps its place when it changes, so a host retry that only updated one ("Done.") shows
  // as that card's change coming after the notice.
  const lastCardChange = visible.reduce(
    (latest, message) =>
      message.widgetId === null ? latest : Math.max(latest, message.changeSeq ?? -1),
    -1,
  );
  const cardChangedSince = (notice: KinMessage) =>
    notice.changeSeq !== undefined && lastCardChange > notice.changeSeq;
  const openRetries: number[] = [];
  const closeRetries = (which: (row: SystemRow) => boolean) => {
    for (let at = openRetries.length - 1; at >= 0; at--) {
      const index = openRetries[at]!;
      const row = rows[index] as SystemRow;
      if (!which(row)) continue;
      rows[index] = { ...row, retry: null };
      openRetries.splice(at, 1);
    }
  };

  // "Trying again" lines since anyone last spoke. The next notice is the latest word on the same
  // unanswered message, so it replaces them and is the only one that offers Retry.
  let retryingRows: number[] = [];
  const superseded = new Set<number>();

  const pushMessage = (message: KinMessage) => {
    startDay(message);
    const passedOn = message.relay?.personId === undefined ? undefined : message.relay;
    if (passedOn !== undefined && message.author._tag === "agent") {
      rows.push({
        type: "relay",
        key: message.messageId,
        message,
        relay: "sent_by",
        agentLabel: viewer.agentNames.get(passedOn.agentId) ?? kinAuthorLabel(message, viewer),
        discussionId: null,
        summary: null,
        personLabel: passedOn.personName ?? "A teammate",
        text: kinRelayWords(message.body),
        ...kinRelayAfterReading(passedOn),
      });
      previousAuthor = null;
      return;
    }
    if (isSystem(message) && message.relay !== undefined) {
      rows.push({
        type: "relay",
        key: message.messageId,
        message,
        relay: message.relay.kind,
        agentLabel: viewer.agentNames.get(message.relay.agentId) ?? "Another agent",
        discussionId: message.discussionId ?? null,
        summary: kinRelaySummary(message, message.relay.kind),
        ...kinRelayAfterReading(message.relay),
      });
      previousAuthor = null;
      return;
    }
    // Host cards (memory changes, routines) arrive as system messages carrying a widget, a
    // worker's screenshots as one carrying files, and Kin's own page as a brief: all draw as
    // messages, not a line.
    if (
      isSystem(message) &&
      message.widgetId === null &&
      (message.attachments ?? []).length === 0 &&
      !kinIsBrief(message.body, message.form)
    ) {
      const notice = retryNotice(message);
      const retry =
        notice && !(hostRetrying(message) && cardChangedSince(message))
          ? (retries.get(message.messageId) ?? null)
          : null;
      if (notice) {
        for (const index of retryingRows) superseded.add(index);
        retryingRows = hostRetrying(message) ? [rows.length] : [];
        closeRetries(() => true);
      }
      if (retry !== null) openRetries.push(rows.length);
      const noAgent = message.messageId.startsWith(NO_AGENT_NOTICE);
      rows.push({
        type: "system",
        key: message.messageId,
        message,
        // The client offers Retry, so the host's "send it again" ask is dropped.
        ...(noAgent
          ? noticeHeading(message.body)
          : { title: null, text: notice ? noticeText(message.body) : message.body }),
        openAgents: noAgent,
        retry,
        open: kinNoticeOpen(message),
        discussionId: message.discussionId ?? null,
      });
      previousAuthor = null;
      return;
    }
    retryingRows = [];
    const own = message.author._tag === "human" && message.author.personId === viewer.personId;
    // Writing again answers the notice, so it stops offering to resend.
    if (own && message.kind === "text" && message.status === "posted") closeRetries(() => true);
    if (message.author._tag === "agent") closeRetries((row) => hostRetrying(row.message));
    const author = authorKey(message);
    rows.push(
      messageRow(message, {
        own,
        authorLabel: kinAuthorLabel(message, viewer),
        authorKind: message.author._tag === "agent" ? "agent" : "person",
        showAuthor: !own && previousAuthor !== author,
        continues: previousAuthor === author,
      }),
    );
    previousAuthor = author;
  };

  const pushDraft = (draft: KinHeldDraft) => {
    const day = kinLocalDayKey(draft.startedAt);
    const gap = gapBefore(previousAt, draft.startedAt);
    previousAt = draft.startedAt;
    if (day !== previousDay || gap) {
      rows.push({
        type: "day",
        key: day === previousDay ? `time:${kinReplyKey(draft.draftId)}` : `day:${day}`,
        label: kinTimeDividerLabel(draft.startedAt, now),
      });
      previousDay = day;
      previousAuthor = null;
    }
    const author = `agent:${draft.agentId}`;
    rows.push({
      type: "draft",
      key: kinReplyKey(draft.draftId),
      draft,
      authorLabel: viewer.agentNames.get(draft.agentId) ?? "Agent",
      showAuthor: previousAuthor !== author,
      continues: previousAuthor === author,
    });
    previousAuthor = author;
  };

  for (let index = 0; index < ordered.length;) {
    const first = ordered[index]!;
    if ("draftId" in first) {
      pushDraft(first);
      index += 1;
      continue;
    }
    const runId = runOf(first);
    if (runId === null) {
      pushMessage(first);
      index += 1;
      continue;
    }
    const run: KinMessage[] = [first];
    let end = index + 1;
    while (end < ordered.length) {
      const entry = ordered[end]!;
      if ("draftId" in entry || runOf(entry) !== runId) break;
      run.push(entry);
      end += 1;
    }
    if (new Set(run.map(authorKey)).size < 2) {
      run.forEach(pushMessage);
      index = end;
      continue;
    }
    startDay(first);
    const authors = [...new Set(run.map((message) => kinAuthorLabel(message, viewer)))];
    const decision =
      run.findLast((message) => message.intent === "decision" && message.status !== "deleted")
        ?.body ?? null;
    const last = run.reduce((latest, message) => (message.seq > latest.seq ? message : latest));
    const expanded = expandedRuns.has(runId) !== openRuns;
    // Keyed by run so a page prepended into the run keeps the row; a run split by another
    // author falls back to its first message.
    const key = foldKeys.has(`fold:${runId}`)
      ? `fold:${runId}:${first.messageId}`
      : `fold:${runId}`;
    foldKeys.add(key);
    rows.push({
      type: "fold",
      key,
      runId,
      count: run.length,
      authors,
      decision,
      discussionId: last.discussionId ?? null,
      open: last.discussionId !== undefined && last.discussionOpen === true,
      expanded,
      lastSeq: last.seq,
    });
    previousAuthor = null;
    if (expanded) run.forEach(pushMessage);
    else previousAt = last.createdAt;
    index = end;
  }
  return placeReplyFooters(
    superseded.size === 0 ? rows : rows.filter((_, index) => !superseded.has(index)),
    buttonsInMenu,
  );
}

/** The local calendar day of an ISO time, as `2026-11-08`. */
function kinLocalDayKey(iso: string): string {
  const date = new Date(iso);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

const kinWeekdayFormat = kinWhenFormat("day");
const kinFullDateFormat = kinWhenFormat("dateYear");

/** A day separator: "Today", "Yesterday", "Mon, 3 Nov", or with the year once it differs. */
export function kinDayLabel(iso: string, now: Date = kinNow()): string {
  const day = kinLocalDayKey(iso);
  if (day === kinLocalDayKey(now.toISOString())) return "Today";
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (day === kinLocalDayKey(yesterday.toISOString())) return "Yesterday";
  const date = new Date(iso);
  return date.getFullYear() === now.getFullYear()
    ? kinWeekdayFormat.format(date)
    : kinFullDateFormat.format(date);
}

const kinDividerTimeFormat = kinWhenFormat("time");

/** A time divider: "Today 12:55 PM", "Yesterday 9:10 AM", "Mon, 3 Nov 8:02 AM". */
function kinTimeDividerLabel(iso: string, now: Date = kinNow()): string {
  return `${kinDayLabel(iso, now)} ${kinDividerTimeFormat.format(new Date(iso))}`;
}

// Accessibility

const MARKDOWN_LINK = /!?\[([^\]]*)\]\(\s*<?([^)\s>]+)>?[^)]*\)/g;
const BARE_URL = /<?(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])>?/g;

/** Markdown read aloud: link text without its address, no markers, one sentence per line. */
export function kinPlainText(markdown: string): string {
  return kinPlainTables(kinThreadLinksAsWords(markdown))
    .split("\n")
    .filter((line) => !/^\s*(```|~~~)/.test(line))
    .map((line) =>
      line
        .replace(MARKDOWN_LINK, "$1")
        .replace(/^\s*(#{1,6}\s+|>\s?|[-*+]\s+(\[[ xX]\]\s+)?|\d+[.)]\s+)/, "")
        .replace(/\*\*|__|~~|[*`]/g, "")
        .trim(),
    )
    .filter((line) => line.length > 0)
    .map((line) => (/[.!?…:;,]$/.test(line) ? line : `${line}.`))
    .join(" ");
}

export interface KinMessageLink {
  /** The link text, plus its real host when the text doesn't name it. */
  readonly label: string;
  readonly href: string;
}

/** The web links in a message, in order, for the bubble's accessibility actions. */
export function kinMessageLinks(markdown: string): ReadonlyArray<KinMessageLink> {
  const links: KinMessageLink[] = [];
  const add = (text: string, href: string) => {
    const url = kinSafeWebUrl(href);
    if (url !== null) links.push({ label: kinLinkLabel(text.trim() || href, url), href: url.href });
  };
  const rest = markdown.replace(MARKDOWN_LINK, (match, label: string, href: string) => {
    if (!match.startsWith("!")) add(label, href);
    return " ";
  });
  for (const match of rest.matchAll(BARE_URL)) add(match[1]!, match[1]!);
  return links.filter((link, index) => links.findIndex((l) => l.href === link.href) === index);
}

/** What a tapped Kin link opens: web links only, so a bubble can't dial, text or deep-link. */
export function kinLinkToOpen(href: string): string | null {
  return kinSafeWebUrl(href)?.href ?? null;
}

const NOTE_URL = /https:\/\/[^\s<>()]+[^\s<>().,;:!?'"]/g;

/** One of Kin's own notes as words and the web addresses in them, each to open as a link. */
export function kinNoteParts(
  text: string,
): ReadonlyArray<{ readonly text: string; readonly href: string | null }> {
  const parts: Array<{ text: string; href: string | null }> = [];
  let at = 0;
  for (const match of text.matchAll(NOTE_URL)) {
    const href = kinLinkToOpen(match[0]);
    if (href === null) continue;
    if (match.index > at) parts.push({ text: text.slice(at, match.index), href: null });
    parts.push({ text: match[0], href });
    at = match.index + match[0].length;
  }
  if (at < text.length || parts.length === 0) parts.push({ text: text.slice(at), href: null });
  return parts;
}

const escapeNoteText = (text: string) => text.replace(/[\\`*_[\]{}()#+.!|~<>&-]/g, "\\$&");

/**
 * A note with a web address as Markdown whose only markup is its links, so the chat opens them as
 * it opens an agent's; null for a note with none, which stays plain words.
 */
export function kinNoteMarkdown(text: string): string | null {
  const parts = kinNoteParts(text);
  if (parts.every((part) => part.href === null)) return null;
  return parts
    .map((part) =>
      part.href === null
        ? escapeNoteText(part.text)
        : `[${escapeNoteText(part.text)}](${part.href})`,
    )
    .join("");
}

/**
 * Agents write message bodies, and loading `![](https://x.example/p.png?d=…)` would send data out
 * the moment the chat opens. Every image resolves to an empty source: the renderer keeps its
 * placeholder and requests nothing.
 */
export const kinImageSource = () => ({ uri: "" });

const MARKDOWN_IMAGE = /!\[([^\]]*)\](?:\(([^)]*)\)|\[[^\]]*\])/g;
const HTML_IMAGE = /<img\b[^>]*>/gi;
const imageAsText = (alt: string) => (alt.trim() ? `Image: ${alt.trim()}` : "Image");

/**
 * The body a bubble renders: images become text before parsing, so no build (even one without
 * the native parser) can load or open an agent's image URL.
 */
export const kinBodyMarkdown = (body: string) =>
  kinThreadLinksAsWords(body)
    .replace(MARKDOWN_IMAGE, (_match, alt: string) => imageAsText(alt))
    .replace(HTML_IMAGE, "Image");

const KIN_DOC_FILE = new RegExp(`^${KIN_VISUAL_FILE_SCHEME}([A-Za-z0-9_-]{1,200})$`, "i");

/** The file a doc's image source names (`kin-file:<id>`, as the host keeps it), or null. */
export function kinDocFileId(src: string): string | null {
  const written = src.trim();
  const bare = /^<([^>]*)>/.exec(written)?.[1] ?? written.split(/\s/, 1)[0] ?? "";
  return KIN_DOC_FILE.exec(bare)?.[1]?.toLowerCase() ?? null;
}

/**
 * The body a doc's reader renders: as a bubble's, except an inline image of a `kin-file:` keeps
 * its place, its source written by `src`. The host serves a doc's reader only the doc's own files.
 */
export const kinDocMarkdown = (
  body: string,
  src: (id: string) => string = (id) => `${KIN_VISUAL_FILE_SCHEME}${id}`,
) =>
  kinThreadLinksAsWords(body)
    .replace(MARKDOWN_IMAGE, (_match, alt: string, destination: string | undefined) => {
      const id = destination === undefined ? null : kinDocFileId(destination);
      return id === null ? imageAsText(alt) : `![${alt}](${src(id)})`;
    })
    .replace(HTML_IMAGE, "Image");

/** A standalone image block, drawn as text in its place. */
export const kinImageText = (image: { readonly alt: string | null }) =>
  image.alt?.trim() ? `Image: ${image.alt.trim()}` : "Image";

/** The bubble's one VoiceOver label: "Tech lead, agent. Payments test fixed. 9:30." */
export function kinMessageLabel(row: MessageRow, time: string): string {
  const { message } = row;
  const deleted = message.status === "deleted";
  const withdrawn = kinWithdrawnLine(row);
  if (withdrawn !== null) return kinSentences([withdrawn, time]);
  const parts = [
    row.own
      ? "You"
      : `${row.authorLabel}, ${row.authorKind}${message.progress === true ? ", update" : ""}`,
  ];
  if (deleted) parts.push("Message deleted");
  else {
    parts.push(kinPlainText(kinMessageText(message, (title) => title)));
    if (message.attachments !== undefined) parts.push(kinAttachmentSummary(message.attachments));
  }
  parts.push(time);
  if (message.status === "suggested") parts.push("Suggestion, not sent yet");
  else if (message.editedAt !== null && !deleted)
    parts.push(message.author._tag === "agent" ? "Updated" : "Edited");
  return kinSentences(parts);
}

/** A message its agent took back, as the one line everyone sees; null for any other message. */
export function kinWithdrawnLine(row: MessageRow): string | null {
  const { withdrawn } = row.message;
  if (withdrawn === undefined) return null;
  return `${row.own ? "You" : row.authorLabel} withdrew a message: ${withdrawn.why}`;
}

/** The mark under a changed message: an agent puts the current version in place, a person edits. */
export function kinChangedMark(message: KinMessage, time: (iso: string) => string): string | null {
  if (message.editedAt === null || message.status !== "posted") return null;
  return message.author._tag === "agent" ? `Updated ${time(message.editedAt)}` : "Edited";
}

// Follow-the-end

/** The latest seq a feed row shows; day lines show none. */
export function kinRowSeq(row: KinFeedRow): number {
  switch (row.type) {
    case "message":
    case "system":
    case "relay":
      return row.message.seq;
    case "fold":
      return row.lastSeq;
    case "day":
    case "draft":
    case "footer":
      return 0;
  }
}

/**
 * Messages from others past `seenSeq`, the latest seq the reader has had on screen. The
 * "New messages" pill shows while this is above zero and the reader is away from the end.
 */
export function kinUnseenCount(
  messages: ReadonlyArray<KinMessage>,
  seenSeq: number,
  viewerPersonId: KinPersonId | null,
): number {
  let count = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.seq <= seenSeq) break;
    const own = message.author._tag === "human" && message.author.personId === viewerPersonId;
    // An update is shown without a notification, so it is never news to catch up on.
    if (!own && message.status !== "dismissed" && !isSystem(message) && message.progress !== true)
      count += 1;
  }
  return count;
}

/** The viewer's own seen mark: the stream's opening one, moved by their member's read events. */
export function kinOwnReadSeq(
  state: Pick<KinChatState, "readSeq" | "reads">,
  viewerMemberId: string | null,
): number | null {
  if (state.readSeq === null) return null;
  const moved = viewerMemberId === null ? 0 : (state.reads[viewerMemberId] ?? 0);
  return Math.max(state.readSeq, moved);
}

/** The mark the "New" line was placed from, and the latest seq held then: later arrivals fall below it. */
export type KinNewLineHold = {
  readonly chatId: string;
  readonly mark: number;
  readonly upTo: number;
};

/**
 * The line is placed once, from the viewer's seen mark as the chat opens, and stays there while it
 * is open: opening moves that mark at once, and a later move never places it again.
 */
export function kinNextNewLineHold(
  held: KinNewLineHold | null,
  chatId: string,
  mark: number | null,
  latestSeq: number,
): KinNewLineHold | null {
  if (held !== null && held.chatId === chatId) return held;
  if (mark === null) return null;
  return { chatId, mark, upTo: Math.max(latestSeq, mark) };
}

/**
 * The message the "New" line goes above: the first after the mark, up to `upTo`, that the viewer
 * did not write. Null when there is none, or when what has loaded starts after the mark.
 */
export function kinNewLineSeq(
  messages: ReadonlyArray<KinMessage>,
  hold: KinNewLineHold | null,
  viewerPersonId: KinPersonId | null,
): number | null {
  if (hold === null || messages.length === 0 || messages[0]!.seq > hold.mark + 1) return null;
  for (const message of messages) {
    if (message.seq <= hold.mark) continue;
    if (message.seq > hold.upTo) return null;
    const own = message.author._tag === "human" && message.author.personId === viewerPersonId;
    if (!own && message.status === "posted") return message.seq;
  }
  return null;
}

export const latestKinSeq = (messages: ReadonlyArray<KinMessage>) =>
  messages[messages.length - 1]?.seq ?? 0;

/**
 * The seq to mark read, or null. Only while the reader sees the end, past the last seq marked or
 * already tried, and while the inbox counts anything unread (`null` while the inbox hasn't loaded).
 * A refused seq stays tried until the caller rearms it, so a failing host isn't asked on every render.
 */
export function kinSeqToMarkRead(input: {
  readonly seesEnd: boolean;
  readonly latestSeq: number;
  readonly markedSeq: number;
  readonly attemptedSeq: number;
  readonly unread: number | null;
}): number | null {
  const sent = Math.max(input.markedSeq, input.attemptedSeq);
  if (!input.seesEnd || input.latestSeq <= sent || input.unread === 0) return null;
  return input.latestSeq;
}

/** What a chat has left to mark read: the Team room shows no count, but its "new" dot clears on read. */
export const kinUnreadToMark = (
  summary: { readonly unread: number; readonly fresh?: boolean | undefined } | undefined,
) => (summary === undefined ? null : summary.fresh === true ? 1 : summary.unread);

/** Whether a refused mark may be retried: the reader came back online or back to the chat. */
export const kinMarkReadRearms = (
  was: { readonly connected: boolean; readonly focused: boolean },
  now: { readonly connected: boolean; readonly focused: boolean },
) => (now.connected && !was.connected) || (now.focused && !was.focused);

// Header

const isTaskState = Schema.is(KinTaskCardState);

/** The header's live status, from task widgets only, never from message text (DESIGN 8.2). */
export function kinChatStatusLine(widgets: ReadonlyArray<KinWidget>): string | null {
  let working = 0;
  for (const widget of widgets) {
    if (widget.type !== "task" || widget.closedAt !== null) continue;
    if (isTaskState(widget.state) && widget.state.status === "working") working += 1;
  }
  if (working === 0) return null;
  return working === 1 ? "Working on 1 task" : `Working on ${working} tasks`;
}

/** The viewer and agent names from the host's `kin.orgs.list` answer. */
export function kinFeedViewer(orgs: KinOrgsListResult | null, orgId: string | null): KinFeedViewer {
  if (orgs === null) return { personId: null, agentNames: new Map() };
  const org = orgs.orgs.find((candidate) => candidate.orgId === orgId) ?? orgs.orgs[0];
  const me = orgs.me.find((entry) => entry.orgId === org?.orgId) ?? orgs.me[0];
  return {
    personId: me?.personId ?? null,
    firstName: me?.displayName?.trim().split(/\s+/)[0] ?? null,
    agentNames: new Map(org?.agents.map((agent) => [agent.agentId, agent.displayName]) ?? []),
    retiredAgents: new Set(
      org?.agents.flatMap((agent) => (agent.retired ? [agent.agentId] : [])) ?? [],
    ),
  };
}

/** Words in an open chat and its rows. */
export const KIN_CHAT_COPY = {
  back: "Back to chats",
  showWithdrawn: "Show what it said",
  hideWithdrawn: "Hide what it said",
  loadingEarlier: "Loading earlier messages…",
  none: "No messages yet",
  sayHello: (agentName: string) => `Say hello to ${agentName}`,
  stopAgain: "Try stopping again",
  stopAgent: (name: string) => `Stop ${name}`,
  stopAll: "Stop all",
  earlierFailed: "Couldn't load earlier messages.",
  empty: "Everyone in this chat reads what you write here.",
  emptyDirect: "It reads every message here.",
  awayHolds: (away: string) => `${away}. Avalon Flow holds what can wait until then.`,
  unseen: (count: number) =>
    `${count} new ${count === 1 ? "message" : "messages"}. Scroll to the latest.`,
  suggestion: "Suggestion, not sent yet",
  openChatWith: (chatTitle: string) => `Open the chat with ${chatTitle}`,
} as const;
