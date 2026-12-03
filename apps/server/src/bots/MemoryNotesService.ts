// Per-bot daily memory notes: `<bots>/<botId>/memory/YYYY-MM-DD.md` (UTC dates),
// one short lesson per line. Raw capture only - dreaming consolidates into MEMORY.md.
// The bot folder watcher ignores unknown entries, so the memory folder rides along.
import {
  BotError,
  BotId,
  BOT_MEMORY_NOTE_MAX_CHARS,
  type BotsMcpMemoryNoteLine,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import { BotStore } from "./BotStore.ts";

const MEMORY_DIR = "memory";
/** A full read is capped so a long week of notes cannot flood one answer. */
const READ_MAX_BYTES = 24_000;

const noteError = (message: string, botId?: BotId, cause?: unknown) =>
  new BotError({
    message,
    ...(botId === undefined ? {} : { botId }),
    ...(cause === undefined ? {} : { cause }),
  });

const formatNoteLine = (iso: string, text: string, untrusted: boolean): string => {
  const time = iso.slice(11, 16);
  const tag = untrusted ? " [untrusted-input]" : "";
  return `- ${time}Z${tag} ${text}`;
};

export class MemoryNotesService extends Context.Service<
  MemoryNotesService,
  {
    /** Appends one note to today's log; returns the UTC date it landed in. */
    readonly append: (input: {
      readonly botId: BotId;
      readonly text: string;
      readonly untrusted: boolean;
    }) => Effect.Effect<{ readonly date: string }, BotError>;
    /**
     * Reads the last `days` of logs, newest first. With a query only matching
     * lines come back; without one the logs come back whole, newest day first.
     */
    readonly read: (input: {
      readonly botId: BotId;
      readonly days: number;
      readonly query?: string;
    }) => Effect.Effect<
      { readonly notes: ReadonlyArray<BotsMcpMemoryNoteLine>; readonly truncated: boolean },
      BotError
    >;
  }
>()("simplycode/bots/MemoryNotesService") {}

export const layer = Layer.effect(
  MemoryNotesService,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const botStore = yield* BotStore;
    const config = yield* ServerConfig.ServerConfig;
    // Appends are read-modify-write cycles (no append primitive in the
    // FileSystem trait); one permit keeps concurrent notes from losing lines.
    const appendLock = yield* Semaphore.make(1);

    const requireBot = Effect.fnUntraced(function* (botId: BotId) {
      const found = yield* botStore.find(botId);
      if (found === undefined) {
        return yield* noteError("Bot not found.", botId);
      }
    });

    const notesDir = (botId: BotId) => path.join(config.botsDir, botId, MEMORY_DIR);

    const append = Effect.fn("MemoryNotesService.append")(function* (input: {
      readonly botId: BotId;
      readonly text: string;
      readonly untrusted: boolean;
    }) {
      const text = input.text.trim().replace(/\s+/g, " ");
      if (text.length === 0) {
        return yield* noteError("Memory note text cannot be blank.", input.botId);
      }
      if ([...text].length > BOT_MEMORY_NOTE_MAX_CHARS) {
        return yield* noteError(
          `A memory note is at most ${BOT_MEMORY_NOTE_MAX_CHARS} characters; condense it to one lesson.`,
          input.botId,
        );
      }
      yield* requireBot(input.botId);
      const iso = DateTime.formatIso(yield* DateTime.now);
      const date = iso.slice(0, 10);
      const line = formatNoteLine(iso, text, input.untrusted);
      const file = path.join(notesDir(input.botId), `${date}.md`);
      yield* appendLock.withPermits(1)(
        Effect.gen(function* () {
          yield* fileSystem
            .makeDirectory(notesDir(input.botId), { recursive: true })
            .pipe(
              Effect.mapError((cause) =>
                noteError("Could not create the memory notes folder.", input.botId, cause),
              ),
            );
          const existing = yield* fileSystem.readFileString(file).pipe(Effect.result);
          const prior = Result.isSuccess(existing) ? existing.success : "";
          const next = prior.length === 0 ? `${line}\n` : `${prior.replace(/\n*$/, "\n")}${line}\n`;
          yield* fileSystem
            .writeFileString(file, next)
            .pipe(
              Effect.mapError((cause) =>
                noteError("Could not write the memory note.", input.botId, cause),
              ),
            );
        }),
      );
      return { date };
    });

    const read = Effect.fn("MemoryNotesService.read")(function* (input: {
      readonly botId: BotId;
      readonly days: number;
      readonly query?: string;
    }) {
      yield* requireBot(input.botId);
      const dir = notesDir(input.botId);
      const entries = yield* fileSystem.readDirectory(dir).pipe(Effect.result);
      if (Result.isFailure(entries)) return { notes: [], truncated: false };
      const cutoff = DateTime.formatIso(
        DateTime.subtractDuration(yield* DateTime.now, { milliseconds: input.days * 86_400_000 }),
      ).slice(0, 10);
      const days = entries.success
        .filter((entry) => entry.endsWith(".md") && entry.slice(0, 10) >= cutoff)
        .toSorted()
        .reverse();
      const query = input.query?.toLowerCase();
      const notes: Array<BotsMcpMemoryNoteLine> = [];
      let bytes = 0;
      let truncated = false;
      for (const dayFile of days) {
        const raw = yield* fileSystem.readFileString(path.join(dir, dayFile)).pipe(Effect.result);
        if (Result.isFailure(raw)) continue;
        const date = dayFile.slice(0, 10);
        for (const line of raw.success.split("\n")) {
          const trimmed = line.trimEnd();
          if (trimmed.length === 0) continue;
          if (query !== undefined && !trimmed.toLowerCase().includes(query)) continue;
          const lineBytes = Buffer.byteLength(trimmed, "utf8");
          if (bytes + lineBytes > READ_MAX_BYTES) {
            truncated = true;
            break;
          }
          bytes += lineBytes;
          notes.push({ date, line: trimmed });
        }
        if (truncated) break;
      }
      return { notes, truncated };
    });

    return MemoryNotesService.of({ append, read });
  }),
);
