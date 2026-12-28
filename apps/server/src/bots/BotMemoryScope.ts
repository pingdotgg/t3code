// Per-asker bot memory (GAP-15). A turn for anyone but the owner reads the bot's shared brain and
// writes only its asker's own folder, so a stranger can't plant memory another asker's turns read.
import { BOT_T3_CHANNEL, type BotAsker, type BotKind } from "@t3tools/contracts/bots";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { mayChangeRoutines } from "./BotThreads.ts";
import { CORE_MEMORY_MAX_BYTES, resolveInsideBrain } from "./BotWorkspace.ts";
import { BOT_SHELL_TOOLS, mcpToolName, T3_MCP_SERVER_NAME } from "./toolPolicy.ts";

/** The code a refused memory write carries, so the audit and the bot can name it. */
const BOT_MEMORY_FENCE_CODE = "BOT_MEMORY_FENCE";

const ASKERS_FOLDER = "askers";
const FILE_WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const SHELL_TOOLS = new Set(BOT_SHELL_TOOLS);
const BOT_ROUTINES_TOOL = mcpToolName(T3_MCP_SERVER_NAME, "bot_routines");
/** What any turn may do with its bot's routines: read them, or propose changes for the owner. */
const OPEN_ROUTINE_ACTIONS = new Set(["list", "read_memory", "propose"]);
const encoder = new TextEncoder();

/** Only T3 Code's own UI speaks as the owner; every channel asker, bots included, is scoped. */
const isOwnerTurn = (asker: Pick<BotAsker, "channel">) => asker.channel === BOT_T3_CHANNEL;

/** The asker's own folder in the brain: a hash, so neither their id nor their name shows. */
export const askerMemoryFolder = (asker: Pick<BotAsker, "channel" | "id">) =>
  `${ASKERS_FOLDER}/${bytesToHex(sha256(encoder.encode(`${asker.channel}:${asker.id}`))).slice(0, 24)}`;

/** The asker's own memory, read through the same fence as writes: null when there is none. */
const readAskerMemory = Effect.fnUntraced(function* (brainPath: string, folder: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const real = yield* resolveInsideBrain(brainPath, `${folder}/MEMORY.md`);
  if (real === undefined) return null;
  const text = (yield* fileSystem.readFileString(real).pipe(Effect.orElseSucceed(() => ""))).trim();
  if (text === "") return null;
  const bytes = encoder.encode(text);
  return bytes.length <= CORE_MEMORY_MAX_BYTES
    ? text
    : `${new TextDecoder().decode(bytes.slice(0, CORE_MEMORY_MAX_BYTES)).replace(/�+$/u, "")}\n…(truncated)`;
});

/**
 * A non-owner turn's scope and instructions, appended after the shared ones so their cached
 * prefix holds. Undefined for the owner's turns and for bots without a brain. A turn from a chain
 * the owner started, through their own personal bots, may also change the bot's routines.
 */
export const scopeTurn = Effect.fnUntraced(function* (
  bot: { readonly brainPath?: string | undefined; readonly kind?: BotKind | undefined },
  asker: BotAsker,
) {
  if (bot.brainPath === undefined || isOwnerTurn(asker)) return undefined;
  const folder = askerMemoryFolder(asker);
  const remembered = yield* readAskerMemory(bot.brainPath, folder);
  const operator = asker.operator === true;
  return {
    folder,
    operator,
    mayChangeRoutines: bot.kind !== undefined && mayChangeRoutines(bot.kind, asker),
    instructions: [
      "## This turn's asker",
      operator
        ? `This requester is an operator of this bot, not your owner, and has a separate memory folder. You may use the shell and change your shared brain files for them. Routines run as your owner, so propose routine changes with bot_routines \`propose\` for your owner to approve. Keep what you learn about this requester in \`${folder}/MEMORY.md\`, which only their turns see. Long-term memory tools automatically keep this person's facts separate.`
        : `This requester has a separate memory folder. Your shared brain files are read-only in this turn, and the shell is off. Keep what you learn about this requester in \`${folder}/MEMORY.md\`, which only their turns see. Long-term memory tools automatically keep this person's facts separate.`,
      ...(remembered === null ? [] : [`### What you remember about this requester`, remembered]),
    ].join("\n\n"),
  };
});

/**
 * Why a non-owner turn may not make this call, or undefined when it may. File writes land only in
 * the asker's folder or outside the brain, where the bot's own policy decides. The shell could
 * write anywhere, so it doesn't run at all.
 */
export const memoryFenceRefusal = Effect.fnUntraced(function* (
  bot: {
    readonly brainPath?: string | undefined;
    readonly askerFolder?: string | undefined;
    readonly askerMayChangeRoutines?: boolean | undefined;
    readonly askerOperator?: boolean | undefined;
  },
  toolName: string,
  toolInput: Readonly<Record<string, unknown>>,
) {
  if (bot.brainPath === undefined || bot.askerFolder === undefined) return undefined;
  // Routines run as the owner and spend the owner's budget, so a turn the owner didn't start may
  // read them and propose changes, but not make them.
  if (
    toolName === BOT_ROUTINES_TOOL &&
    bot.askerMayChangeRoutines !== true &&
    !OPEN_ROUTINE_ACTIONS.has(String(toolInput["action"]))
  ) {
    return `${BOT_MEMORY_FENCE_CODE}: this turn wasn't started by this bot's owner, so it can't change routines directly. Call bot_routines with action \`propose\` and the routines in \`routines\` instead: your owner gets the proposal in their main chat with you and approves it with one click. Don't ask them to type anything.`;
  }
  // A team bot's operator acts with the owner's rights for the shell and the brain.
  if (bot.askerOperator === true) return undefined;
  if (SHELL_TOOLS.has(toolName)) {
    return `${BOT_MEMORY_FENCE_CODE}: ${toolName} doesn't run in a turn for someone other than this bot's owner.`;
  }
  if (!FILE_WRITE_TOOLS.has(toolName)) return undefined;
  const target =
    toolName === "NotebookEdit" && typeof toolInput["notebook_path"] === "string"
      ? toolInput["notebook_path"]
      : toolInput["file_path"];
  if (typeof target !== "string" || target.trim() === "") return undefined;
  const real = yield* resolveInsideBrain(bot.brainPath, target);
  if (real === undefined) return undefined;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const brainReal = yield* fileSystem
    .realPath(bot.brainPath)
    .pipe(Effect.orElseSucceed(() => path.resolve(bot.brainPath!)));
  const relative = path.relative(path.join(brainReal, bot.askerFolder), real);
  const own = relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
  return own
    ? undefined
    : `${BOT_MEMORY_FENCE_CODE}: in a turn for someone other than this bot's owner, only ${bot.askerFolder}/ in the brain can change.`;
});
