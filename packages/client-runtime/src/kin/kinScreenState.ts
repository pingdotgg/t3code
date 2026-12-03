// @effect-diagnostics globalDate:off - Pure view helpers format host ISO times for React render, outside an Effect runtime.
import { kinNow, kinNowMs } from "./kinNow.ts";
import {
  EnvironmentAuthorizationError,
  kinIsPeopleChat,
  kinThreadLinksAsWords,
  type EnvironmentId,
  type KinChatId,
  type KinAgentId,
  type KinChatSummary,
  type KinPersonId,
  type KinWaitingItem,
  type KinWaitingReason,
  kinWhenFormat,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import type { AsyncResult } from "effect/reactivity";

import type { SupervisorConnectionState } from "../connection/model.ts";
import { kinRetiredAgentIds } from "./kinAgentRetire.ts";
import { KIN_RETRY } from "./kinAnswers.ts";
import type { KinSynced } from "./kinStreams.ts";
import { kinHostLink, type KinHost, type KinRouteHost } from "./kinHost.ts";
import { kinMessageGistMarkdown } from "./kinMessagePage.ts";
import { kinTapText } from "./kinTap.ts";
import {
  kinCountedWaiting,
  kinWaitingChat,
  type KinInboxRow,
  type KinInboxState,
} from "./kinInboxModel.ts";
import { kinWaitingAskHeld } from "./kinLive.ts";

/**
 * A chat or the chat list that can't open, in the same words on web and phone. A Kin-only phone
 * (no servers to manage) and a teammate (access, not pairing) keep their own sentences.
 */
export const KIN_DEAD_END: Record<
  "noHost" | "unpaired" | "unauthorized" | "noIdentity",
  { readonly title: string; readonly detail: string; readonly action?: string }
> = {
  noHost: {
    title: msg("No server with Avalon Flow"),
    detail: msg("Connect to a server that runs Avalon Flow to see your chats."),
    action: msg("Connect a server"),
  },
  unpaired: {
    title: msg("Not connected to this chat's server"),
    detail: msg("Connect to the server this chat is on to open it."),
    action: msg("Connect a server"),
  },
  unauthorized: {
    title: msg("Signed out of Avalon Flow here"),
    detail: msg("Connect again to the server that runs Avalon Flow."),
  },
  noIdentity: {
    title: msg("You're not in Avalon Flow on this server yet"),
    detail: msg("Ask whoever runs it to add you, then come back."),
  },
};

/** What a Kin screen reading the inbox shows. */
export type KinInboxScreenState =
  | { readonly _tag: "loading" }
  /** A connection to the saved host failed or was lost, and nothing is cached yet. */
  | { readonly _tag: "offline" }
  /** `unreachable`: computers are saved here but none answers, as after signing out of the live one. */
  | { readonly _tag: "noHost"; readonly unreachable?: true }
  | { readonly _tag: "unauthorized" }
  /** The host runs Kin but maps this session to no person. */
  | { readonly _tag: "noIdentity" }
  | {
      readonly _tag: "error";
      readonly message: string;
      /** The failed read: the host probe or the inbox stream. */
      readonly retry: "orgs" | "inbox";
    }
  | {
      readonly _tag: "ready";
      readonly environmentId: EnvironmentId;
      readonly connected: boolean;
      /** Known to be unreachable; false while the first attempt is still under way. */
      readonly offline: boolean;
      readonly inbox: KinSynced<KinInboxState>;
    };

const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);

function causeMessage(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  return error instanceof Error && error.message.length > 0
    ? error.message
    : "Avalon Flow didn't answer.";
}

/** `inbox` is null until a host is known. */
export function kinInboxScreenState(
  host: KinHost,
  inbox: AsyncResult.AsyncResult<KinSynced<KinInboxState>, unknown> | null,
): KinInboxScreenState {
  if (host._tag === "searching") return { _tag: "loading" };
  if (host._tag === "none")
    return host.unreachable === true ? { _tag: "noHost", unreachable: true } : { _tag: "noHost" };
  if (host.probe._tag === "unauthorized") return { _tag: "unauthorized" };
  if (host.probe._tag === "noIdentity") return { _tag: "noIdentity" };
  if (host.probe._tag === "error" && !host.probe.transient) {
    return { _tag: "error", message: host.probe.message, retry: "orgs" };
  }
  // A transient probe failure says nothing about Kin, so a live or cached inbox still shows.
  if (host.probe._tag === "error" && inbox?._tag !== "Success") {
    return { _tag: "error", message: "Couldn't reach Avalon Flow.", retry: "orgs" };
  }
  const offline = kinHostLink(host) === "offline";
  if (inbox === null || inbox._tag === "Initial") {
    return offline ? { _tag: "offline" } : { _tag: "loading" };
  }
  if (inbox._tag === "Success") {
    return {
      _tag: "ready",
      environmentId: host.environmentId,
      connected: host.connected,
      offline,
      inbox: inbox.value,
    };
  }
  if (offline) return { _tag: "offline" };
  if (!host.connected) return { _tag: "loading" };
  if (isAuthorizationError(Cause.squash(inbox.cause))) return { _tag: "unauthorized" };
  return { _tag: "error", message: causeMessage(inbox.cause), retry: "inbox" };
}

/** How long a load spins before it says it's taking long and offers to try again. */
export const KIN_SLOW_LOAD_MS = 10_000;

export const KIN_SLOW_LOAD_COPY = {
  line: "This is taking longer than usual.",
  retry: KIN_RETRY,
} as const;

/** A load that began at `startedAtMs`, as it stands at `nowMs`. */
export const kinLoadPhase = (startedAtMs: number, nowMs: number): "loading" | "slow" =>
  nowMs - startedAtMs >= KIN_SLOW_LOAD_MS ? "slow" : "loading";

type KinReadyScreenState = Extract<KinInboxScreenState, { readonly _tag: "ready" }>;

const kinClockFormat = kinWhenFormat("time");
const kinDayFormat = kinWhenFormat("date");

/** "9:41" for a time today (by `now`'s local day), "7 Nov" for any other day. */
export function formatKinTime(date: Date, now: Date = kinNow()): string {
  return date.toDateString() === now.toDateString()
    ? kinClockFormat.format(date)
    : kinDayFormat.format(date);
}

/** "Last updated 9:41.": when what is shown offline was last read. */
export const kinLastUpdated = (atMs: number, formatTime: (date: Date) => string) =>
  `Last updated ${formatTime(new Date(atMs))}.`;

/** Where the Reconnect action on the Offline notice is: idle, waiting on the attempt, or failed. */
export type KinReconnectStatus = "idle" | "pending" | "failed";

export interface KinStaleNotice {
  readonly offline: boolean;
  readonly message: string;
}

/**
 * The stale-data notice over cached Kin data, or null while it is live and connected, or while the
 * first connection attempt is still under way and nothing is known to be wrong.
 */
export function kinStaleNotice(
  data: {
    readonly connected: boolean;
    readonly offline: boolean;
    readonly live: boolean;
    readonly savedAt: string | null;
  },
  reconnect: KinReconnectStatus,
  formatTime: (date: Date) => string,
): KinStaleNotice | null {
  if ((data.connected && data.live) || data.savedAt === null) return null;
  if (!data.connected && !data.offline && reconnect === "idle") return null;
  const updated = kinLastUpdated(Date.parse(data.savedAt), formatTime);
  if (data.connected) return { offline: false, message: `Updating. ${updated}` };
  const status =
    reconnect === "pending"
      ? "Reconnecting…"
      : reconnect === "failed"
        ? "Couldn't reconnect."
        : "Offline.";
  return { offline: true, message: `${status} ${updated}` };
}

/** The stale-data notice over a ready inbox, or null while it is live and connected. */
export function kinInboxNotice(
  state: KinReadyScreenState,
  reconnect: KinReconnectStatus,
  formatTime: (date: Date) => string,
): KinStaleNotice | null {
  return kinStaleNotice(
    {
      connected: state.connected,
      offline: state.offline,
      live: state.inbox.live,
      savedAt: state.inbox.savedAt,
    },
    reconnect,
    formatTime,
  );
}

/**
 * One connection state seen while Reconnect waits, from `before`, the state at the press. The
 * attempt has failed once a connect attempt ends without connecting, or when the supervisor
 * won't try: the device is offline or the host is blocked.
 */
export function kinReconnectStep(
  attempted: boolean,
  state: SupervisorConnectionState,
  before: SupervisorConnectionState,
): { readonly attempted: boolean; readonly outcome: "pending" | "connected" | "failed" } {
  if (state.phase === "connected") return { attempted, outcome: "connected" };
  if (state.phase === "connecting") return { attempted: true, outcome: "pending" };
  const wontTry =
    before.phase === "offline" ||
    (state !== before && (state.phase === "offline" || state.phase === "blocked"));
  return { attempted, outcome: attempted || wontTry ? "failed" : "pending" };
}

/** One VoiceOver label from its parts, each read as a sentence without doubling its end mark. */
export function kinSentences(parts: ReadonlyArray<string | null>): string {
  return parts
    .map((part) => part?.trim() ?? "")
    .filter((part) => part.length > 0)
    .map((part) => (/[.!?…]$/.test(part) ? part : `${part}.`))
    .join(" ");
}

// Chat list rows and the Waiting on you banner

/** Who the viewer is and what agents are called, from the host's `kin.orgs.list`. */
export interface KinDirectory {
  /** The host has named its agents, live or from a saved directory; until then names are unknown. */
  readonly known: boolean;
  readonly agentNames: ReadonlyMap<string, string>;
  readonly me: ReadonlySet<string>;
  /** Agents the host marks retired; their names above still resolve. */
  readonly retiredAgents: ReadonlySet<string>;
}

const emptyKinDirectory: KinDirectory = {
  known: false,
  agentNames: new Map(),
  me: new Set(),
  retiredAgents: new Set(),
};

export function kinDirectory(host: KinHost | KinRouteHost): KinDirectory {
  if (host._tag !== "host") return emptyKinDirectory;
  const { probe } = host;
  if (probe._tag !== "ready" && probe._tag !== "noIdentity") return emptyKinDirectory;
  return {
    known: true,
    agentNames: new Map(
      probe.orgs.orgs.flatMap((org) =>
        org.agents.map((agent) => [agent.agentId, agent.displayName] as const),
      ),
    ),
    me: new Set(probe.orgs.me.map((me) => me.personId)),
    retiredAgents: kinRetiredAgentIds(probe.orgs),
  };
}

/**
 * The viewer's own person in a company, as the host knows them; null before it says. A co-owner's
 * owner-level ask waits on the owner's row, but she answers it as herself.
 */
export function kinMeIn(host: KinHost | KinRouteHost, orgId: string): KinPersonId | null {
  if (host._tag !== "host") return null;
  const { probe } = host;
  if (probe._tag !== "ready" && probe._tag !== "noIdentity") return null;
  return probe.orgs.me.find((me) => me.orgId === orgId)?.personId ?? null;
}

export interface KinChatRowView {
  readonly chatId: KinChatId;
  /** Null while a direct chat's agent isn't named yet: draw a placeholder, never a stand-in name. */
  readonly title: string | null;
  readonly avatar: KinAvatarView;
  /** "Lead" in "Lead: Payments test fixed". */
  readonly author: string | null;
  readonly preview: string;
  readonly sentAt: string | null;
  readonly unread: number;
  /** The viewer muted this chat's notifications; it still counts toward the badge. */
  readonly muted: boolean;
}

/**
 * An agent or group is a blobatar drawn from `seed`, an id rather than a name, so a rename keeps
 * the face and web and mobile draw the same one. A person is their chosen picture, else their
 * initials on a colour from `seed`; both are looked up by `seed` in the org's profiles.
 */
export interface KinAvatarView {
  readonly kind: "agent" | "person" | "group";
  readonly seed: string;
  /** A person's name as this row knows it, for their initials where no profile names them yet. */
  readonly name?: string;
}

/** An agent's avatar, the same wherever it shows: a chat row, the chat's title, its status line. */
export const kinAgentAvatar = (agentId: string): KinAvatarView => ({
  kind: "agent",
  seed: `agent:${agentId}`,
});

/** A chat's avatar: its group, or the other side of a direct chat. */
export function kinAvatarView(
  chat: KinChatSummary,
  counterpart: KinChatSummary["members"][number] | null,
): KinAvatarView {
  const principal = counterpart?.principal;
  const person = (personId: string): KinAvatarView => ({
    kind: "person",
    seed: `person:${personId}`,
  });
  if (kinIsPeopleChat(chat) && principal?._tag === "person") return person(principal.personId);
  if (chat.kind === "team_group" || chat.kind === "project_group") {
    return { kind: "group", seed: `chat:${chat.chatId}` };
  }
  if (principal?._tag === "person") return person(principal.personId);
  if (principal?._tag === "agent") return kinAgentAvatar(principal.agentId);
  return { kind: "agent", seed: `chat:${chat.chatId}` };
}

const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

/** A markdown table's lines as plain words: the rule line gone, a row's cells joined by commas. */
export function kinPlainTables(markdown: string): string {
  return markdown
    .split("\n")
    .filter((line) => !TABLE_RULE.test(line))
    .map((line) =>
      /^\s*\|.*\|\s*$/.test(line)
        ? line
            .trim()
            .slice(1, -1)
            .split("|")
            .map((cell) => cell.trim())
            .filter((cell) => cell !== "")
            .join(", ")
        : line,
    )
    .join("\n");
}

/**
 * Whether a markdown table is wider than `chars` characters, as its widest cell per column plus
 * each cell's padding: a phone bubble scrolls such a table sideways and says so beneath it.
 */
export function kinTableWiderThan(markdown: string, chars: number): boolean {
  let widths: number[] = [];
  for (const line of [...markdown.split("\n"), ""]) {
    if (TABLE_RULE.test(line)) continue;
    if (/^\s*\|.*\|\s*$/.test(line)) {
      line
        .trim()
        .slice(1, -1)
        .split("|")
        .forEach((cell, index) => {
          widths[index] = Math.max(widths[index] ?? 0, cell.trim().length + 3);
        });
      continue;
    }
    if (widths.reduce((sum, width) => sum + width, 0) > chars) return true;
    widths = [];
  }
  return false;
}

/** Message markdown as one plain line. */
export function kinPreviewText(body: string): string {
  return kinPlainTables(kinThreadLinksAsWords(body))
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/```[^\s`]*/g, "")
    .replace(/(\*\*|__|~~|`)/g, "")
    .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, "$1$2")
    .replace(/(^|[^\w])_(?=\S)([^_\n]*?\S)_(?!\w)/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}

/** A chat's last message as one plain line for a list. */
function kinMessagePreview(
  last: KinChatSummary["lastMessage"],
  preview: KinChatSummary["lastPreview"],
): string {
  if (last === null) return "No messages yet";
  if (last.status === "deleted") return "Message deleted";
  if (last.kind === "widget_action") return kinTapText(last.body);
  // Hosts before the quiet-turn change posted their own bookkeeping as system rows.
  if (last.kind === "system" && last.widgetId?.startsWith("memory-changes:")) return "Saved a note";
  if (last.kind === "system" && last.widgetId?.startsWith("deferral:")) return "Set a reminder";
  return kinPreviewText(kinMessageGistMarkdown(last, preview)) || "Message";
}

/** Whether the viewer's own membership mutes this chat's pushes right now. */
export function kinChatMuted(
  chat: Pick<KinChatSummary, "members">,
  me: ReadonlySet<string>,
  now: number,
): boolean {
  return chat.members.some(
    (member) =>
      member.leftAt === null &&
      member.principal._tag === "person" &&
      me.has(member.principal.personId) &&
      member.mutedUntil != null &&
      Date.parse(member.mutedUntil) > now,
  );
}

/** Whether the viewer pinned this chat to the top of their own list. */
export function kinChatPinned(
  chat: Pick<KinChatSummary, "members">,
  me: ReadonlySet<string>,
): boolean {
  return chat.members.some(
    (member) =>
      member.leftAt === null &&
      member.principal._tag === "person" &&
      me.has(member.principal.personId) &&
      member.pinnedAt !== undefined,
  );
}

export function kinChatRowView(
  row: KinInboxRow,
  directory: KinDirectory,
  now = kinNowMs(),
): KinChatRowView {
  const { chat } = row;
  const others = chat.members.filter(
    (member) =>
      member.leftAt === null &&
      !(member.principal._tag === "person" && directory.me.has(member.principal.personId)),
  );
  // A direct chat is one person and one agent, so the other side is its agent.
  const counterpart =
    others.find((member) => member.principal._tag === "agent") ?? others[0] ?? null;
  const title =
    chat.title === null && chat.kind === "direct" && !directory.known
      ? null
      : kinChatTitle(chat, directory.agentNames);
  const last = chat.lastMessage;
  const author =
    last === null
      ? null
      : last.author._tag === "agent"
        ? (directory.agentNames.get(last.author.agentId) ?? null)
        : last.author._tag !== "human"
          ? null
          : directory.me.has(last.author.personId)
            ? "You"
            : (chat.lastAuthorName ?? null);
  const preview = kinMessagePreview(last, chat.lastPreview);
  return {
    chatId: chat.chatId,
    title,
    avatar: kinAvatarView(chat, counterpart),
    author: last?.status === "deleted" ? null : author,
    preview,
    sentAt: chat.lastMessageAt,
    unread: chat.unread,
    muted: kinChatMuted(chat, directory.me, now),
  };
}

/** "Tech lead, agent. Payments test fixed, PR 212 ready. 9:30. 3 unread." */
export function kinChatRowLabel(view: KinChatRowView, formatTime: (date: Date) => string): string {
  const preview =
    view.author !== null && view.author !== view.title
      ? `${view.author}: ${view.preview}`
      : view.preview;
  return [
    view.title === null ? view.avatar.kind : `${view.title}, ${view.avatar.kind}`,
    preview.replace(/[.!?]+$/, ""),
    view.sentAt === null ? null : formatTime(new Date(view.sentAt)),
    view.muted ? "Muted" : null,
    view.unread > 0 ? `${view.unread} unread` : null,
  ]
    .filter((part): part is string => part !== null && part.length > 0)
    .map((part) => `${part}.`)
    .join(" ");
}

/** What a waiting card is, in a person's words: a mail or a draft by its card, else its reason. */
type KinWaitingKind = KinWaitingReason | "mail" | "draft";
const kinWaitingKind = (item: KinWaitingItem): KinWaitingKind => item.card ?? item.reason;

const WAITING_KIND_NOUNS: Record<KinWaitingKind, readonly [string, string]> = {
  approval: ["approval", "approvals"],
  decision: ["decision", "decisions"],
  question: ["question", "questions"],
  suggestion: ["suggestion", "suggestions"],
  mention: ["mention", "mentions"],
  mail: ["mail to send", "mails to send"],
  draft: ["draft to approve", "drafts to approve"],
};

/** What waits on someone else, in a person's words: "Waiting for Rhea Rao", "Waits for Rhea Rao". */
export const KIN_WAITS_FOR_COPY = {
  fold: (name: string, count: number) => `Waiting for ${name} · ${count}`,
  row: (name: string) => `Waits for ${name}`,
  onlyThey: (name: string) => `Only ${name} can answer this. You can look at it here.`,
  answers: (labels: ReadonlyArray<string>) => `Answers: ${labels.join(" / ")}`,
  inBanner: (count: number, name: string) => `${count} waiting for ${name}`,
  foldLabel: (count: number, name: string) =>
    `Waiting for ${name}, ${count === 1 ? "1 item" : `${count} items`}`,
} as const;

/** What a read-only row shows once opened: the draft's first lines, its answers, whose it is. */
export function kinWaitsForDetail(item: KinWaitingItem, asking = false): ReadonlyArray<string> {
  if (item.waitsFor === undefined) return [];
  const labels = asking ? [] : (item.ask?.options.map((option) => option.label) ?? []);
  return [
    ...(item.excerpt === undefined ? [] : [item.excerpt]),
    ...(labels.length === 0 ? [] : [KIN_WAITS_FOR_COPY.answers(labels)]),
    KIN_WAITS_FOR_COPY.onlyThey(item.waitsFor.name),
  ];
}

export interface KinWaitingBannerView {
  /** What waits on the viewer (`kinWaitingCount`); others' are named in `summary` only. */
  readonly count: number;
  /** Up to two kinds of item, oldest first, then the rest: "1 mail to send · 2 questions · 1 more". */
  readonly summary: string;
  readonly accessibilityLabel: string;
}

/**
 * Waiting items carry a reason but no title, so the banner names kinds of item.
 * `waiting` is oldest first, as `selectKinInboxView` returns it; `waitsFor` is what the viewer
 * may see waiting on others. Null when nothing waits on anyone the viewer sees.
 */
export function kinWaitingBannerView(
  waiting: ReadonlyArray<KinWaitingItem>,
  waitsFor: ReadonlyArray<{ readonly name: string; readonly items: ReadonlyArray<unknown> }> = [],
  chats: ReadonlyArray<KinChatSummary> = [],
): KinWaitingBannerView | null {
  const others = waitsFor.filter((group) => group.items.length > 0);
  if (waiting.length === 0 && others.length === 0) return null;
  const counted = kinCountedWaiting(waiting, chats);
  const counts = new Map<KinWaitingKind, number>();
  for (const item of counted) {
    const kind = kinWaitingKind(item);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const named = [...counts].slice(0, 2);
  const parts = named.map(
    ([kind, count]) => `${count} ${WAITING_KIND_NOUNS[kind][count === 1 ? 0 : 1]}`,
  );
  const rest = counted.length - named.reduce((sum, [, count]) => sum + count, 0);
  const theirs = others.map((group) => KIN_WAITS_FOR_COPY.inBanner(group.items.length, group.name));
  const items = counted.length === 1 ? "1 item" : `${counted.length} items`;
  const mine =
    counted.length === 0
      ? waiting.length === 0
        ? "nothing on you"
        : null
      : `${items}: ${parts.join(", ")}${rest > 0 ? `, and ${rest} more` : ""}`;
  return {
    count: counted.length,
    summary: [...parts, ...(rest > 0 ? [`${rest} more`] : []), ...theirs].join(" · "),
    accessibilityLabel: [
      mine === null ? "Waiting on you" : `Waiting on you, ${mine}`,
      ...theirs,
    ].join(". "),
  };
}

/**
 * The lead this viewer owns in a chat: the agent of a direct chat the viewer owns, for owner-only
 * controls such as interrupt. The host checks ownership again on every call.
 */
export function kinOwnedLeadAgentId(
  chat: Pick<KinChatSummary, "kind" | "members">,
  personId: string | null,
): KinAgentId | null {
  if (chat.kind !== "direct" || personId === null) return null;
  const active = chat.members.filter((member) => member.leftAt === null);
  const owns = active.some(
    (member) =>
      member.role === "owner" &&
      member.principal._tag === "person" &&
      member.principal.personId === personId,
  );
  const agent = active.find((member) => member.principal._tag === "agent")?.principal;
  return owns && agent?._tag === "agent" ? agent.agentId : null;
}

/** A direct chat's agent by name; null for other chats or an agent the directory doesn't name. */
export function kinDirectAgentName(
  chat: Pick<KinChatSummary, "kind" | "members">,
  agentNames: ReadonlyMap<string, string>,
): string | null {
  if (chat.kind !== "direct") return null;
  for (const member of chat.members) {
    if (member.leftAt !== null || member.principal._tag !== "agent") continue;
    const name = agentNames.get(member.principal.agentId);
    if (name !== undefined) return name;
  }
  return null;
}

/** The host's title, else the chat's agent by name: the host leaves direct chats untitled. */
export function kinChatTitle(
  chat: Pick<KinChatSummary, "title" | "kind" | "members">,
  agentNames: ReadonlyMap<string, string>,
): string {
  if (chat.title !== null) return chat.title;
  if (chat.kind !== "direct") return "Chat";
  return kinDirectAgentName(chat, agentNames) ?? "Direct chat";
}

const WAITING_KIND_LABELS: Record<KinWaitingKind, string> = {
  approval: "Approval",
  decision: "Decision",
  question: "Question",
  suggestion: "Suggestion",
  mention: "Mention",
  mail: "Mail to send",
  draft: "Draft to approve",
};

export interface KinWaitingRowView {
  readonly label: string;
  readonly chatTitle: string;
  /** The message that asks, when the inbox carries it; items have no text of their own. */
  readonly text: string | null;
  readonly asking: string | null;
  /** The first lines of what it asks about, such as a draft; null without them. */
  readonly excerpt: string | null;
  /** "Waits for Rhea Rao" on what waits on someone else: shown read-only, never answered here. */
  readonly waitsFor: string | null;
  /** Whether the row's chat is one the viewer is in; an owner-level ask a co-owner answers isn't. */
  readonly opensChat: boolean;
  readonly createdAt: string;
}

export function kinWaitingRowView(
  item: KinWaitingItem,
  chats: ReadonlyArray<KinChatSummary>,
  agentNames: ReadonlyMap<string, string>,
): KinWaitingRowView {
  const chat = kinWaitingChat(item, chats);
  const last = chat?.lastMessage ?? null;
  const message = last !== null && last.messageId === item.messageId ? last : null;
  return {
    label: WAITING_KIND_LABELS[kinWaitingKind(item)],
    // Someone else's chat isn't in the viewer's list: the agent that asks names it.
    chatTitle:
      chat === undefined ? (item.ask?.agent ?? "Direct chat") : kinChatTitle(chat, agentNames),
    text:
      item.question ??
      (message === null || message.status === "deleted" || message.body === ""
        ? null
        : message.body),
    asking: kinWaitingAskHeld(item, chat?.activeWakeups) ? "Asking now…" : null,
    excerpt: item.excerpt ?? null,
    waitsFor: item.waitsFor === undefined ? null : KIN_WAITS_FOR_COPY.row(item.waitsFor.name),
    opensChat: chat !== undefined,
    createdAt: item.createdAt,
  };
}
