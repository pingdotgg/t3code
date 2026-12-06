import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ForwardCompatibleArray, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

const SingleLine = (max: number) =>
  TrimmedNonEmptyString.check(
    Schema.isMaxLength(max),
    Schema.makeFilter((value) => (/[\p{Cc}]/u.test(value) ? "Use a single line of text." : true)),
  );

export const BotId = SingleLine(64);
export type BotId = typeof BotId.Type;

/**
 * Someone the user chats with. A bot with `members` is a group chat: its first member leads
 * it, and its `role` is the group's purpose.
 */
export const Bot = Schema.Struct({
  id: BotId,
  name: SingleLine(64),
  /** Free text the user types, such as "backend engineer"; given to the model as its role. */
  role: Schema.String.check(Schema.isMaxLength(2000)),
  /** The folder the bot lists in; its chats run in that folder's project. Absent: unfiled. */
  folderId: Schema.optional(BotId),
  /** Absent: chats keep the model they were started with. */
  modelSelection: Schema.optional(ModelSelection),
  members: Schema.optional(Schema.Array(BotId)),
});
export type Bot = typeof Bot.Type;

/** Bots in settings order. One unreadable entry is skipped, not the whole list. */
export const Bots = ForwardCompatibleArray(Bot);
export type Bots = typeof Bots.Type;

/** A folder of bots and group chats inside a project (shown to users as an assignment). */
export const BotFolder = Schema.Struct({
  id: BotId,
  projectId: ProjectId,
  name: SingleLine(64),
});
export type BotFolder = typeof BotFolder.Type;

/** Folders in sidebar order. One unreadable entry is skipped, not the whole list. */
export const BotFolders = ForwardCompatibleArray(BotFolder);
export type BotFolders = typeof BotFolders.Type;

/** The project a bot's chats run in: its folder's, or null for an unfiled bot. */
export function resolveBotProjectId(
  folders: ReadonlyArray<BotFolder>,
  bot: Pick<Bot, "folderId">,
): ProjectId | null {
  if (bot.folderId === undefined) return null;
  return folders.find((folder) => folder.id === bot.folderId)?.projectId ?? null;
}

export const isGroupBot = (bot: Bot): boolean => (bot.members?.length ?? 0) > 0;

/** A group's lead runs its chat; null when no member is still a bot. */
function resolveGroupLead(bots: ReadonlyArray<Bot>, group: Bot): Bot | null {
  for (const memberId of group.members ?? []) {
    const member = bots.find((bot) => bot.id === memberId && !isGroupBot(bot));
    if (member !== undefined) return member;
  }
  return null;
}

/** The bot that speaks in a bot's chat: the bot itself, or a group's lead. */
export function resolveSpeakingBot(
  bots: ReadonlyArray<Bot>,
  botId: string | null | undefined,
): { readonly chat: Bot; readonly speaker: Bot } | null {
  if (botId == null) return null;
  const chat = bots.find((bot) => bot.id === botId);
  if (chat === undefined) return null;
  const speaker = isGroupBot(chat) ? resolveGroupLead(bots, chat) : chat;
  return speaker === null ? null : { chat, speaker };
}

/** A thread's bot read back from storage or a peer. Unknown ids read as no bot. */
export const StoredThreadBotId = Schema.NullOr(Schema.String).pipe(
  Schema.catchDecoding(() => Effect.succeedSome(null)),
);

export const MAX_BOT_NOTES_CHARS = 8000;

/** What a bot saved for its later chats. Empty when it saved nothing. */
export const BotNotes = Schema.String.check(Schema.isMaxLength(MAX_BOT_NOTES_CHARS));

export class BotNotesError extends Schema.TaggedError<BotNotesError>()("BotNotesError", {
  message: Schema.String,
}) {}
