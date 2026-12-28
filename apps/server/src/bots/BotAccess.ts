import {
  BOT_T3_CHANNEL,
  type BotAccess,
  type BotAsker,
  type BotKind,
  DEFAULT_BOT_ACCESS,
} from "@t3tools/contracts/bots";

import { TEAM_RELAY_BOT_CHANNEL } from "../teamRelay/wakeProof.ts";
import { BOT_CHANNEL, T3_OWNER_ASKER } from "./BotThreads.ts";

/** What a team bot's access list makes of a wake: who may ask, and with whose rights. */
export type BotAccessDecision =
  | { readonly _tag: "allowed"; readonly asker: BotAsker }
  | { readonly _tag: "refused" };

export const BOT_NOT_LISTED_REFUSAL =
  "Sorry, I only work for the people my owner has listed. Ask my owner if you need access.";

const withoutOperator = ({ operator: _operator, ...asker }: BotAsker): BotAsker => asker;

/** The owner, their routines and checks, and chains their own personal bots carry for them. */
const ownersOwn = (asker: BotAsker) =>
  (asker.channel === BOT_T3_CHANNEL && asker.id === T3_OWNER_ASKER.id) ||
  (asker.channel === BOT_CHANNEL && asker.ownerRooted === true);

/**
 * Decides a wake against the bot's access list and marks operators: the owner verified over Team
 * Relay, and listed operators. The mark is always recomputed here, never carried from the input,
 * so a later change to the list applies to the next wake. Personal bots never carry it.
 */
export const decideBotAccess = (
  bot: { readonly kind: BotKind; readonly access?: BotAccess | undefined },
  asker: BotAsker,
): BotAccessDecision => {
  if (bot.kind === "personal") return { _tag: "allowed", asker: withoutOperator(asker) };
  if (ownersOwn(asker)) return { _tag: "allowed", asker: withoutOperator(asker) };
  const access = bot.access ?? DEFAULT_BOT_ACCESS;
  if (asker.channel === TEAM_RELAY_BOT_CHANNEL) {
    // Team Relay sets it after matching the signed sender to this server's own person.
    if (asker.verifiedOwnerDm === true)
      return { _tag: "allowed", asker: { ...asker, operator: true } };
    const listed =
      access.mode === "listed"
        ? access.people.find((person) => person.personId === asker.id)
        : undefined;
    if (listed !== undefined) {
      return {
        _tag: "allowed",
        asker:
          listed.level === "operator"
            ? { ...withoutOperator(asker), operator: true }
            : withoutOperator(asker),
      };
    }
  }
  // Other channels can't prove a relay person, so a listed bot answers them only through its owner.
  return access.mode === "listed"
    ? { _tag: "refused" }
    : { _tag: "allowed", asker: withoutOperator(asker) };
};

/** The owner on any path: T3 Code, their routines and checks, their verified relay DM, or a chain they started. */
const isOwner = (asker: BotAsker) =>
  ownersOwn(asker) || (asker.channel === TEAM_RELAY_BOT_CHANNEL && asker.verifiedOwnerDm === true);

/**
 * Whether a turn must ask its asker before every write, whatever the bot's own mode allows:
 * anyone's turn on a team bot but its owner's. An operator's open write window lifts that per call.
 */
export const asksEveryWrite = (asker: BotAsker, bot: { readonly kind: BotKind }) =>
  bot.kind === "team" && !isOwner(asker);

/**
 * Whether this asker may open a write window on the bot now: a listed operator, decided from the
 * bot's current list rather than any mark the turn carried. The owner is never asked, so never.
 */
export const mayOpenWriteWindow = (
  bot: {
    readonly kind: BotKind;
    readonly enabled: boolean;
    readonly access?: BotAccess | undefined;
  },
  asker: BotAsker,
) => {
  if (bot.kind !== "team" || !bot.enabled || isOwner(asker)) return false;
  const { verifiedOwnerDm: _verified, ...unverified } = asker;
  const decision = decideBotAccess(bot, unverified);
  return decision._tag === "allowed" && decision.asker.operator === true;
};
