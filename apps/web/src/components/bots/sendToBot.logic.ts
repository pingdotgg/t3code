import { teamRelayBotState, type TeamRelayBot } from "@t3tools/contracts/teamRelay";
import { type Bot } from "@t3tools/contracts/bots";
import { type BotId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";

/** Longest message a bot is sent. Longer text is cut to fit, and the message says so. */
export const BOT_HANDOFF_MAX_TEXT_LENGTH = 16_000;

/** Where handed-off text came from. Every field is shown to the bot as plain text. */
export interface BotHandoffSource {
  /** The app area, such as `Work`. */
  readonly area: string;
  /** The module inside it, such as `Tickets`. */
  readonly module: string;
  /** The item's human key, such as `#1234`. */
  readonly itemRef: string;
  readonly title: string;
  /** The part of the item the text came from, such as `Description`. */
  readonly section: string;
  readonly links: ReadonlyArray<{ readonly label: string; readonly url: string }>;
}

export interface BotHandoff {
  readonly source: BotHandoffSource;
  /** The exact selected text, or null when the whole item is handed off as `itemText`. */
  readonly selectedText: string | null;
  readonly itemText?: string;
  /** The selection includes text from an internal note. Only the person's own bots may get it. */
  readonly internal?: boolean;
  /** A whole item's internal notes. Only the person's own bots get them; others get `itemText` alone. */
  readonly internalText?: string;
}

export type BotTargetIneligibleReason =
  | "bot-disabled"
  | "no-permission"
  | "relay-bot-disabled"
  | "relay-bot-pending"
  | "relay-personal-not-yours"
  | "relay-personal-elsewhere"
  | "relay-no-permission"
  | "relay-new-conversation"
  | "internal-not-own-bot";

interface BotTargetBase {
  /** Stable across renames and unique even when two bots share a name. */
  readonly id: string;
  readonly name: string;
  readonly botKind: "personal" | "team";
  /** Tells same-named bots apart: this app's server it runs on, or its relay owner and host. */
  readonly detail:
    | { readonly server: string }
    | { readonly owner: string | null; readonly mine: boolean; readonly host: string };
  readonly environmentId: EnvironmentId;
  readonly ineligible: BotTargetIneligibleReason | null;
}

export type BotTarget =
  | (BotTargetBase & { readonly kind: "local"; readonly botId: BotId })
  | (BotTargetBase & { readonly kind: "relay"; readonly pubkey: string });

export interface LocalBotGroup {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly canMessage: boolean;
  readonly bots: ReadonlyArray<Bot>;
}

export interface RelayBotGroup {
  readonly environmentId: EnvironmentId;
  readonly canMessage: boolean;
  readonly myPersonId: string | null;
  readonly bots: ReadonlyArray<TeamRelayBot>;
  /** A readable owner for `ownerId`, or null when unknown. */
  readonly ownerName: (ownerId: string) => string | null;
}

const localBotTargetId = (environmentId: EnvironmentId, botId: BotId) =>
  `local:${environmentId}:${botId}`;
const relayBotTargetId = (environmentId: EnvironmentId, pubkey: string) =>
  `relay:${environmentId}:${pubkey}`;

function relayIneligible(
  bot: TeamRelayBot,
  group: RelayBotGroup,
): BotTargetIneligibleReason | null {
  const state = teamRelayBotState(bot);
  if (state === "disabled") return "relay-bot-disabled";
  if (state === "pending") return "relay-bot-pending";
  if (bot.kind === "personal") {
    return bot.ownerId === group.myPersonId
      ? "relay-personal-elsewhere"
      : "relay-personal-not-yours";
  }
  // Messaging keys a bot's conversation by its DM, so a post there continues the old conversation.
  // A handoff always starts a new one, so these bots are listed with the reason, not offered.
  return group.canMessage ? "relay-new-conversation" : "relay-no-permission";
}

/** The person's own bots: personal bots on their own servers. Only these may get internal notes. */
export const isOwnBot = (target: BotTarget): boolean =>
  target.kind === "local" && target.botKind === "personal";

/** Why `target` can't take this handoff: its own reason first, then internal-note text. */
export function handoffIneligible(
  target: BotTarget,
  handoff: BotHandoff,
): BotTargetIneligibleReason | null {
  if (target.ineligible !== null) return target.ineligible;
  return handoff.internal === true && !isOwnBot(target) ? "internal-not-own-bot" : null;
}

/**
 * Every bot the person can see, each with why it can't take a handoff (null when it can).
 * Bots of this app are sent to directly; org team bots go over Messaging. A relay entry that is
 * one of the person's own bots already listed here is left out so it isn't offered twice.
 */
export function buildBotTargets(
  local: ReadonlyArray<LocalBotGroup>,
  relay: RelayBotGroup | null,
): ReadonlyArray<BotTarget> {
  const targets: BotTarget[] = [];
  const localIds = new Set<string>();
  for (const group of local) {
    for (const bot of group.bots) {
      localIds.add(bot.id);
      targets.push({
        kind: "local",
        id: localBotTargetId(group.environmentId, bot.id),
        environmentId: group.environmentId,
        botId: bot.id,
        name: bot.name,
        botKind: bot.kind,
        detail: { server: group.label },
        ineligible: !bot.enabled ? "bot-disabled" : group.canMessage ? null : "no-permission",
      });
    }
  }
  if (relay !== null) {
    for (const bot of relay.bots) {
      if (bot.ownerId === relay.myPersonId && localIds.has(bot.id)) continue;
      const owner =
        bot.ownerId === relay.myPersonId ? null : (relay.ownerName(bot.ownerId) ?? null);
      targets.push({
        kind: "relay",
        id: relayBotTargetId(relay.environmentId, bot.pubkey),
        environmentId: relay.environmentId,
        pubkey: bot.pubkey,
        name: bot.name,
        botKind: bot.kind,
        detail: { owner, mine: bot.ownerId === relay.myPersonId, host: bot.host.slice(0, 8) },
        ineligible: relayIneligible(bot, relay),
      });
    }
  }
  return targets.toSorted(
    (left, right) =>
      Number(left.ineligible !== null) - Number(right.ineligible !== null) ||
      left.name.localeCompare(right.name) ||
      left.id.localeCompare(right.id),
  );
}

/** Names that more than one listed bot uses; those rows must show their detail prominently. */
export function duplicateBotNames(targets: ReadonlyArray<BotTarget>): ReadonlySet<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const target of targets) {
    const key = target.name.trim().toLowerCase();
    if (seen.has(key)) duplicates.add(key);
    seen.add(key);
  }
  return duplicates;
}

function fenceFor(text: string): string {
  let longest = 0;
  for (const run of text.matchAll(/`+/gu)) longest = Math.max(longest, run[0].length);
  return "`".repeat(Math.max(3, longest + 1));
}

export type HandoffTextResult =
  | {
      readonly ok: true;
      readonly text: string;
      /** Set when the text was cut to fit: how many of its characters the bot gets. */
      readonly truncated: { readonly shown: number; readonly total: number } | null;
    }
  | { readonly ok: false; readonly reason: "empty" }
  | { readonly ok: false; readonly reason: "too-long"; readonly length: number };

const cutNotice = (shown: number, total: number) =>
  `[Cut to fit: the first ${shown} of ${total} characters are above. Open a link above for the rest.]`;

/** `text` cut to at most `length` UTF-16 units without splitting a surrogate pair. */
function cutAt(text: string, length: number): string {
  const cut = text.slice(0, length);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/**
 * The message a bot receives: the note, the source, and the text verbatim in a fence no line of it
 * can close (the bot may not reach the source). Text over the cap is cut, with a notice after the
 * fence. A whole item's internal notes are added only with `includeInternal`.
 */
export function formatBotHandoff(
  handoff: BotHandoff,
  note: string,
  options: { readonly includeInternal?: boolean } = {},
): HandoffTextResult {
  const internal =
    options.includeInternal === true && handoff.selectedText === null
      ? (handoff.internalText?.trim() ?? "")
      : "";
  const item = handoff.selectedText ?? handoff.itemText ?? "";
  const body = internal === "" ? item : `${item.trimEnd()}\n\n${internal}`;
  if (body.trim() === "") return { ok: false, reason: "empty" };
  const { source } = handoff;
  const fence = fenceFor(body);
  const compose = (text: string, notice: string | null) =>
    [
      ...(note.trim() === "" ? [] : [note.trim(), ""]),
      `Handed off from ${source.area} · ${source.module} ${source.itemRef}: ${source.title}`,
      `Section: ${source.section}`,
      ...source.links.map((link) => `${link.label}: ${link.url}`),
      "You may not have access to this source; the content is quoted in full below.",
      "",
      handoff.selectedText !== null ? "Selected text (verbatim):" : "The item (verbatim):",
      `${fence}text`,
      text,
      fence,
      ...(notice === null ? [] : [notice]),
    ].join("\n");
  const whole = compose(body, null);
  if (whole.length <= BOT_HANDOFF_MAX_TEXT_LENGTH)
    return { ok: true, text: whole, truncated: null };
  // The notice's numbers are never longer than the total's, so this room is enough.
  const room =
    BOT_HANDOFF_MAX_TEXT_LENGTH - compose("", cutNotice(body.length, body.length)).length;
  if (room <= 0) return { ok: false, reason: "too-long", length: whole.length };
  const shown = cutAt(body, room);
  return {
    ok: true,
    text: compose(shown, cutNotice(shown.length, body.length)),
    truncated: { shown: shown.length, total: body.length },
  };
}

/** What to do with a draft already in the bot's new-conversation composer. */
export type DraftChoice = "keep-separate" | "send-draft-first" | "add-to-draft";

export interface HandoffPlan {
  /** Text to send now, or null when nothing is sent. */
  readonly send: string | null;
  /** The composer draft afterwards. Never shorter than the draft before. */
  readonly draft: string;
}

export function planHandoff(draft: string, handoffText: string, choice: DraftChoice): HandoffPlan {
  const hasDraft = draft.trim() !== "";
  switch (choice) {
    case "keep-separate":
      return { send: handoffText, draft };
    case "send-draft-first":
      return { send: hasDraft ? `${draft.trimEnd()}\n\n${handoffText}` : handoffText, draft };
    case "add-to-draft":
      return { send: null, draft: hasDraft ? `${draft.trimEnd()}\n\n${handoffText}` : handoffText };
  }
}
