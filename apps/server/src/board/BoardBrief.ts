import {
  type BoardBrief,
  type BoardBriefInput,
  BoardBriefItem,
  type BoardBriefResult,
  type BoardCard,
  BoardCardId,
  BoardError,
  BOARD_BRIEF_ACTIONS,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { ensureBoardSchema } from "./boardSchema.ts";
import { BRIEF_PREF } from "./BoardService.ts";

/**
 * The day's brief: a model picks a handful of the cards the board offers for today, orders them,
 * and says in a line why each is there. The board works out the candidates and whether each item
 * is done; the model only chooses, orders and explains, and every item names a real card.
 */
export class BoardBriefService extends Context.Service<
  BoardBriefService,
  {
    /** The day's brief, written again when the candidates changed and the last is not fresh. */
    readonly brief: (
      input: BoardBriefInput,
      cards: ReadonlyArray<BoardCard>,
    ) => Effect.Effect<BoardBriefResult, BoardError>;
  }
>()("t3/board/BoardBrief/BoardBriefService") {}

const BRIEF_LIMIT = 5;
/** The language the user last asked for a brief in; the scheduled one is written in it too. */
export const BRIEF_LOCALE_PREF = "brief_locale";
/** A brief stays put this long even as cards move, so the list does not reshuffle all morning. */
const FRESH_FOR = Duration.minutes(10);
const GENERATE_TIMEOUT = Duration.seconds(90);

interface BriefRow {
  readonly day: string;
  readonly items: string;
  readonly note: string;
  readonly input_hash: string;
  readonly generated_at: string;
}

/** What the brief was written from; the same candidates in the same language reuse it. */
const briefInputKey = (input: Pick<BoardBriefInput, "locale" | "candidates">) =>
  JSON.stringify([
    input.locale,
    input.candidates.map((entry) => [entry.cardId, entry.action]).toSorted(),
  ]);

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

/** The prompt: who the user is waiting on, what is due, and what each candidate is. */
export function buildBriefPrompt(input: BoardBriefInput, cards: ReadonlyArray<BoardCard>): string {
  const byId = new Map(cards.map((card) => [card.id, card]));
  const lines = input.candidates.flatMap((candidate) => {
    const card = byId.get(candidate.cardId);
    if (card === undefined) return [];
    const requirement = card.parentCardId === null ? undefined : byId.get(card.parentCardId);
    const unblocks = cards.filter(
      (entry) => entry.blockedBy.includes(card.id) && entry.column !== "done",
    );
    const details = card.details.trim().replace(/\s+/g, " ");
    return [
      [
        `- id: ${card.id}`,
        `  action: ${candidate.action}`,
        `  title: ${card.title}`,
        ...(requirement === undefined ? [] : [`  part of: ${requirement.title}`]),
        `  done by: ${card.executor === "human" ? "the user" : "an agent"}`,
        ...(card.dueDate === null ? [] : [`  due: ${card.dueDate}`]),
        ...(candidate.hint.length === 0 ? [] : [`  board says: ${candidate.hint}`]),
        ...(unblocks.length === 0
          ? []
          : [`  others wait on it: ${unblocks.map((entry) => entry.title).join("; ")}`]),
        ...(details.length === 0 ? [] : [`  details: ${clip(details, 240)}`]),
      ].join("\n"),
    ];
  });
  return [
    `Plan the user's day (${input.day}) from their task board.`,
    "",
    `Pick at most ${BRIEF_LIMIT} of the candidates below, in the order the user should take them today, and give each a one-line reason.`,
    "Actions: review = check work an agent finished; answer = an agent asked the user something and is waiting; do = the user's own task; start = start an agent on a ready task; continue = pick up an agent thread that stopped.",
    "Put first what holds others up (an agent waiting on an answer, work others wait on), then what is overdue or due soon, then the rest. Leave out what can wait.",
    `Write the reasons and the note in the language of the locale "${input.locale}". Each reason is one short line (under 60 characters) that says why now, not what the task is.`,
    "",
    "Answer with only these lines, nothing else:",
    "1 | <id> | <action> | <reason>",
    "2 | <id> | <action> | <reason>",
    "note: <one line on what can wait, or leave empty>",
    "",
    "Candidates:",
    ...lines,
  ].join("\n");
}

/**
 * The model's answer as items: only candidates, each once, at most five, in its order. Accepts
 * the numbered lines asked for, or a JSON object with `items` and `note`.
 */
export function parseBriefReply(
  reply: string,
  input: Pick<BoardBriefInput, "candidates">,
): { readonly items: Array<BoardBriefItem>; readonly note: string } {
  const candidates = new Map(input.candidates.map((entry) => [entry.cardId as string, entry]));
  const items: Array<BoardBriefItem> = [];
  const add = (cardId: string, reason: string) => {
    const candidate = candidates.get(cardId.trim());
    if (candidate === undefined || items.some((item) => item.cardId === candidate.cardId)) return;
    if (items.length >= BRIEF_LIMIT) return;
    // The board's action stands: it is what makes the item checkable.
    items.push({
      cardId: candidate.cardId,
      action: candidate.action,
      reason: clip(reason.trim(), 160),
    });
  };
  let note = "";
  const trimmed = reply.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { items?: unknown; note?: unknown };
      if (Array.isArray(parsed.items)) {
        for (const entry of parsed.items as Array<Record<string, unknown>>) {
          if (typeof entry?.cardId === "string") {
            add(entry.cardId, typeof entry.reason === "string" ? entry.reason : "");
          }
        }
      }
      if (typeof parsed.note === "string") note = parsed.note.trim();
      return { items, note: clip(note, 200) };
    } catch {
      // Not JSON after all; read it as lines.
    }
  }
  for (const line of trimmed.split(/\r?\n/)) {
    const noteMatch = line.match(/^\s*note\s*[:：]\s*(.*)$/i);
    if (noteMatch !== null) {
      note = noteMatch[1]?.trim() ?? "";
      continue;
    }
    const parts = line.split("|").map((part) => part.trim());
    if (parts.length < 3) continue;
    // "1 | id | action | reason", tolerating a missing number or action.
    const id = parts.find((part) => candidates.has(part));
    if (id === undefined) continue;
    const rest = parts.slice(parts.indexOf(id) + 1);
    const reason = (BOARD_BRIEF_ACTIONS as ReadonlyArray<string>).includes(rest[0] ?? "")
      ? rest.slice(1).join(" | ")
      : rest.join(" | ");
    add(id, reason);
  }
  return { items, note: clip(note, 200) };
}

const encodeItems = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(BoardBriefItem)));

const toBrief = (row: BriefRow): BoardBrief => {
  let items: Array<BoardBriefItem> = [];
  try {
    const parsed = JSON.parse(row.items) as Array<BoardBriefItem>;
    items = Array.isArray(parsed)
      ? parsed.flatMap((item) =>
          typeof item?.cardId === "string" &&
          (BOARD_BRIEF_ACTIONS as ReadonlyArray<string>).includes(item.action) &&
          typeof item.reason === "string"
            ? [{ cardId: BoardCardId.make(item.cardId), action: item.action, reason: item.reason }]
            : [],
        )
      : [];
  } catch {
    items = [];
  }
  return {
    day: row.day,
    items,
    note: row.note,
    generatedAt: row.generated_at,
  };
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureBoardSchema.pipe(Effect.orDie);
  const textGeneration = yield* TextGeneration.TextGeneration;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  // One brief is written at a time; a second ask waits and reads the first one's result.
  const writing = yield* Semaphore.make(1);

  const readRow = (day: string) =>
    sql<BriefRow>`SELECT * FROM board_briefs WHERE day = ${day}`.pipe(
      Effect.map((rows) => rows[0] ?? null),
    );

  const generate = Effect.fn("BoardBrief.generate")(function* (
    input: BoardBriefInput,
    cards: ReadonlyArray<BoardCard>,
  ) {
    const settings = yield* serverSettings.getSettings;
    // Providers run in a working directory; planning the day must not read a checkout.
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-board-brief-" });
    const generated = yield* textGeneration
      .generateTranscriptionPostProcessing({
        cwd,
        prompt: buildBriefPrompt(input, cards),
        modelSelection: settings.textGenerationModelSelection,
      })
      .pipe(Effect.timeout(GENERATE_TIMEOUT));
    return parseBriefReply(generated.transcription, input);
  }, Effect.scoped);

  const brief: BoardBriefService["Service"]["brief"] = Effect.fn("BoardBrief.brief")(
    function* (input, cards) {
      const enabled = yield* sql<{ value: string }>`
        SELECT value FROM board_prefs WHERE pref_key = ${BRIEF_PREF}
      `;
      // Turned off, or nothing to plan: no model is asked.
      if (enabled[0]?.value === "false" || input.candidates.length === 0) {
        return { brief: null, error: null };
      }
      yield* sql`
        INSERT INTO board_prefs (pref_key, value) VALUES (${BRIEF_LOCALE_PREF}, ${input.locale})
        ON CONFLICT (pref_key) DO UPDATE SET value = excluded.value
      `;
      const key = briefInputKey(input);
      const fresh = (row: BriefRow | null, now: DateTime.Utc) =>
        row !== null &&
        input.refresh !== true &&
        (row.input_hash === key ||
          DateTime.toEpochMillis(now) - Date.parse(row.generated_at) <
            Duration.toMillis(FRESH_FOR));
      const cached = yield* readRow(input.day);
      if (fresh(cached, yield* DateTime.now)) {
        return { brief: cached === null ? null : toBrief(cached), error: null };
      }
      return yield* writing.withPermit(
        Effect.gen(function* () {
          // Another ask may have written it while this one waited.
          const again = yield* readRow(input.day);
          if (
            again !== null &&
            again.input_hash === key &&
            (input.refresh !== true || again.generated_at !== cached?.generated_at)
          ) {
            return { brief: toBrief(again), error: null };
          }
          const result = yield* generate(input, cards).pipe(Effect.result);
          if (result._tag === "Failure") {
            yield* Effect.logWarning("board brief could not be written", {
              cause: result.failure,
            });
            return {
              brief: again === null ? null : toBrief(again),
              error: "The brief could not be written. The board's own order is shown.",
            };
          }
          const { items, note } = result.success;
          const generatedAt = DateTime.formatIso(yield* DateTime.now);
          const encoded = yield* encodeItems(items);
          yield* sql`
            INSERT INTO board_briefs (day, items, note, input_hash, generated_at)
            VALUES (${input.day}, ${encoded}, ${note}, ${key}, ${generatedAt})
            ON CONFLICT (day) DO UPDATE SET items = excluded.items, note = excluded.note,
              input_hash = excluded.input_hash, generated_at = excluded.generated_at
          `;
          return { brief: { day: input.day, items, note, generatedAt }, error: null };
        }),
      );
    },
    Effect.mapError(
      (cause) =>
        new BoardError({
          message: "Could not read the day's brief.",
          cause,
        }),
    ),
  );

  return BoardBriefService.of({ brief });
});

export const layer = Layer.effect(BoardBriefService, make);
