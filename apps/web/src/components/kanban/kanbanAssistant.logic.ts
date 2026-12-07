import { isKanbanColumnId, KANBAN_COLUMNS, type KanbanColumnId } from "./kanbanBoard.logic";

/** What the board's AI may do; the client checks each operation before applying it. */
export type KanbanOp =
  | {
      readonly op: "add_card";
      readonly title: string;
      readonly notes: string;
      readonly column: KanbanColumnId;
      readonly trelloUrl: string | null;
      readonly mergeRequestUrl: string | null;
    }
  | {
      readonly op: "edit_card";
      readonly cardId: string;
      readonly title?: string;
      readonly notes?: string;
      readonly trelloUrl?: string | null;
      readonly mergeRequestUrl?: string | null;
    }
  | { readonly op: "move_card"; readonly cardId: string; readonly column: KanbanColumnId }
  | { readonly op: "archive_card"; readonly cardId: string }
  | {
      readonly op: "start_thread";
      readonly cardId: string;
      readonly projectId: string | null;
      readonly baseBranch: string | null;
    }
  | { readonly op: "relay"; readonly threadId: string; readonly message: string };

/** The JSON inside the reply's last ```<language> fence, or undefined when there is none. */
export function fencedJson(text: string, language: string): unknown {
  const pattern = new RegExp("```" + language + "[^\\n]*\\n([\\s\\S]*?)```", "g");
  const blocks = [...text.matchAll(pattern)];
  const body = blocks.at(-1)?.[1];
  if (body === undefined) return undefined;
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/** The reply without its fenced blocks, for the short answer shown under the bar. */
export function replyProse(text: string): string {
  return text
    .replace(/```[\s\S]*?(```|$)/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const text = (value: unknown, max = 4000): string | undefined =>
  typeof value === "string" ? value.slice(0, max) : undefined;

const optionalUrl = (value: unknown): string | null | undefined => {
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  try {
    const url = new URL(trimmed);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
};

function parseOp(raw: unknown): KanbanOp | string {
  if (typeof raw !== "object" || raw === null) return "not an object";
  const value = raw as Record<string, unknown>;
  const cardId = text(value.cardId, 500);
  switch (value.op) {
    case "add_card": {
      const title = text(value.title, 300)?.trim();
      if (!title) return "add_card needs a title";
      const column = value.column === undefined ? "backlog" : value.column;
      if (!isKanbanColumnId(column)) return `add_card: unknown column ${String(column)}`;
      return {
        op: "add_card",
        title,
        notes: text(value.notes) ?? "",
        column,
        trelloUrl: optionalUrl(value.trelloUrl) ?? null,
        mergeRequestUrl: optionalUrl(value.mergeRequestUrl) ?? null,
      };
    }
    case "edit_card": {
      if (!cardId) return "edit_card needs a cardId";
      const title = text(value.title, 300)?.trim();
      const notes = text(value.notes);
      const trelloUrl = optionalUrl(value.trelloUrl);
      const mergeRequestUrl = optionalUrl(value.mergeRequestUrl);
      return {
        op: "edit_card",
        cardId,
        ...(title ? { title } : {}),
        ...(notes === undefined ? {} : { notes }),
        ...(trelloUrl === undefined ? {} : { trelloUrl }),
        ...(mergeRequestUrl === undefined ? {} : { mergeRequestUrl }),
      };
    }
    case "move_card":
      if (!cardId) return "move_card needs a cardId";
      if (!isKanbanColumnId(value.column))
        return `move_card: unknown column ${String(value.column)}`;
      return { op: "move_card", cardId, column: value.column };
    case "archive_card":
      if (!cardId) return "archive_card needs a cardId";
      return { op: "archive_card", cardId };
    case "start_thread":
      if (!cardId) return "start_thread needs a cardId";
      return {
        op: "start_thread",
        cardId,
        projectId: text(value.projectId, 500) ?? null,
        baseBranch: text(value.baseBranch, 300)?.trim() || null,
      };
    case "relay": {
      const threadId = text(value.threadId, 500);
      const message = text(value.message, 20_000)?.trim();
      if (!threadId || !message) return "relay needs a threadId and a message";
      return { op: "relay", threadId, message };
    }
    default:
      return `unknown op ${String(value.op)}`;
  }
}

/** The operations of a ```kanban-ops block, and why any were refused. */
export function parseKanbanOps(reply: string): {
  readonly ops: ReadonlyArray<KanbanOp>;
  readonly errors: ReadonlyArray<string>;
} {
  const json = fencedJson(reply, "kanban-ops");
  if (json === undefined) return { ops: [], errors: [] };
  const list = Array.isArray(json)
    ? json
    : typeof json === "object" && json !== null && Array.isArray((json as { ops?: unknown }).ops)
      ? (json as { ops: unknown[] }).ops
      : null;
  if (list === null) return { ops: [], errors: ["the kanban-ops block is not a JSON list"] };
  const ops: KanbanOp[] = [];
  const errors: string[] = [];
  for (const raw of list) {
    const parsed = parseOp(raw);
    if (typeof parsed === "string") errors.push(parsed);
    else ops.push(parsed);
  }
  return { ops, errors };
}

/** A card's proposed new title and description from a ```card-update block. */
export function parseCardUpdate(
  reply: string,
): { readonly title?: string; readonly notes?: string } | null {
  const json = fencedJson(reply, "card-update");
  if (typeof json !== "object" || json === null) return null;
  const value = json as Record<string, unknown>;
  const title = text(value.title, 300)?.trim();
  const notes = text(value.notes ?? value.description, 20_000);
  if (!title && notes === undefined) return null;
  return { ...(title ? { title } : {}), ...(notes === undefined ? {} : { notes }) };
}

export const KANBAN_ASSISTANT_INSTRUCTIONS = `You manage my kanban board in NoeHarness. Each of my messages comes with the board as JSON, then my request. Do not use tools, do not read or edit files, and do not start work yourself: you only change the board.

Answer in one or two short sentences, in the language I write in. When the board should change, end your answer with one fenced block whose language is kanban-ops, holding a JSON list of operations:
- {"op":"add_card","title":"...","notes":"...","column":"backlog","trelloUrl":null,"mergeRequestUrl":null}
- {"op":"edit_card","cardId":"card:...","title":"...","notes":"...","trelloUrl":"...","mergeRequestUrl":"..."} (only the fields to change; only cards whose key starts with card:)
- {"op":"move_card","cardId":"<any card key>","column":"<column>"}
- {"op":"archive_card","cardId":"<any card key>"}
- {"op":"start_thread","cardId":"card:...","projectId":"<project id>","baseBranch":"<branch>"} (opens a new worktree thread draft for a card without a thread; at most one per answer)
- {"op":"relay","threadId":"<thread key>","message":"..."} (sends a message to a card's thread)

Columns: ${KANBAN_COLUMNS.join(", ")}. Use only card keys, project ids and thread keys from the board JSON. Leave the block out when nothing should change.`;

export const KANBAN_CARD_REFINE_INSTRUCTIONS = `You help me write one card of my kanban board in NoeHarness: a clear title and a description a coding agent can act on. Each of my messages comes with the card as JSON, then my request. Do not use tools and do not start work yourself.

Answer briefly, in the language I write in. When you propose a better title or description, end your answer with one fenced block whose language is card-update, holding {"title":"...","notes":"..."} with only the fields you change. Keep links and facts from the card.`;
