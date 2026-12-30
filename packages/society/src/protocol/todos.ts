import type { SocietyAgent } from "./entities.ts";

/**
 * To-dos: things the user wants done, kept on the Board. A to-do stores one of three states;
 * what it shows (its phase) is derived from that, its agent and the agent's pull request by
 * {@link todoPhase}, so nothing about the work is copied onto it while it is live.
 */

export type TodoState = "open" | "active" | "done";

export type TodoPhase =
  | "open"
  | "handed"
  | "working"
  | "needs"
  | "review"
  | "idle"
  | "failed"
  | "stopped"
  | "settled"
  | "deleted"
  | "done";

/** GitHub's PR states plus draft, which is what `gh pr view --json state,isDraft` can tell us. */
export type PrState = "draft" | "open" | "merged" | "closed";

/** How a finished turn ended, as the harness reported it. */
export type TurnStatus = "completed" | "failed" | "interrupted";

export interface Todo {
  id: string;
  title: string;
  body: string;
  t3_project_id: string | null;
  state: TodoState;
  /** The last time you or an agent acted on it; the order of not-started to-dos, newest first. */
  touched_at: string;
  /** Made to follow a task an agent started without a to-do. */
  tracked: boolean;
  /** The agent working on it. */
  agent_id: string | null;
  /** The agent a Start was sent to, until an agent is linked. */
  handed_to: string | null;
  /** Its plan chat: the agent the user discusses and plans it with before it is started. */
  plan_agent_id: string | null;
  /** An address, or `human`. */
  created_by: string;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  started_by: string | null;
  done_at: string | null;
  /** An address, `human`, `merge` or `archive`. */
  done_by: string | null;
  /** One line, given when it was marked done. */
  outcome: string | null;
  /** The agent's pull request, copied here when the to-do is done. */
  pr_url: string | null;
  /** When a sweep told the master it has no project. */
  assign_asked_at: string | null;
  /** Unassigned on purpose: never reported to the master. */
  no_project: boolean;
  deleted_at: string | null;
}

export interface TodoInput {
  /** What should be done, in one line. */
  title: string;
  /** Notes: anything the person who starts it should know. */
  body?: string;
  /** Project slug or id. null: no project on purpose. Omitted: unassigned, for the master to place. */
  project?: string | null;
}

export interface TodoPatch {
  title?: string;
  body?: string;
  /** Project slug or id to move it to; null for no project on purpose. */
  project?: string | null;
  /** `done` when the work has landed; `open` puts it back or reopens it. */
  state?: "open" | "done";
  /** One line on how it finished, with `state: done`. */
  outcome?: string;
  /** Link the agent working on it (which makes it active), or null to unlink. */
  agent?: string | null;
  /** true brings it to the front, as if just acted on. */
  touch?: boolean;
  /** true asks the master to choose its project. */
  ask_master?: boolean;
  /** Mark done without notifying an agent. */
  no_finish?: boolean;
  /** Undoes a mark done: back to what it was. */
  undo_done?: true;
  /** Undoes a move to a project: unassigned again. */
  undo_assign?: true;
}

export interface TodoStart {
  /** `owner` (default): hand it to whoever normally starts work there. `direct`: create a task agent at once. */
  via?: "owner" | "direct";
  /** The agent doing it, often yourself: links it and sends nothing. */
  agent?: string;
}

/** A to-do as tools and the API return it: the row plus what it shows and who has it. */
export interface TodoView extends Todo {
  phase: TodoPhase;
  /** Project slug, or null. */
  project: string | null;
  /** The working agent's address, or null. */
  agent: string | null;
  /** The address of its plan chat, or null. */
  plan: string | null;
  /** The working agent's pull request while live; the one kept at done after that. */
  pr_state: PrState | null;
}

/** How long a feed entry's text may be. A box shows two lines of it. */
export const FEED_TEXT_MAX = 280;

/** One line of a live to-do's feed. */
export interface FeedEntry {
  /** The stream event it came from. */
  id: string;
  seq: number;
  ts: string;
  kind: "said" | "thought" | "to_you" | "you" | "error";
  /** The first paragraph, Markdown marks removed, at most {@link FEED_TEXT_MAX} characters. */
  text: string;
  /** For `you`: the message's delivery. */
  state?: "queued" | "failed";
}

/** What {@link todoPhase} needs to know about a to-do's agent besides the to-do itself. */
export interface TodoPhaseContext {
  /** Agents by id. Each may also carry its `t3_thread_id`, which the maps below are keyed by. */
  agents: Record<string, Pick<SocietyAgent, "id" | "activity" | "settled" | "updated_at">>;
  /** The agents (or their T3 threads) with requests still waiting on a person. */
  pendingRequestThreadIds?: Set<string> | Record<string, boolean>;
  /** Pull request states by agent id (or T3 thread id). */
  prStates?: Record<string, PrState | null>;
  /** How each agent's last finished turn ended, by agent id (or T3 thread id). */
  lastTurnStatuses?: Record<string, TurnStatus>;
  /** The clock, in milliseconds; unused by the pure rules, kept for callers that age entries. */
  nowMs?: number;
}

function threadIdOf(agent: { id: string }): string | null {
  const threadId = (agent as { t3_thread_id?: unknown }).t3_thread_id;
  return typeof threadId === "string" ? threadId : null;
}

function lookup<T>(
  table: Record<string, T | null | undefined> | undefined,
  agent: { id: string },
): T | null {
  if (!table) return null;
  const keys = [agent.id, threadIdOf(agent)];
  for (const key of keys) {
    if (key === null) continue;
    const value = table[key];
    if (value !== undefined && value !== null) return value;
  }
  return null;
}

function hasPendingRequest(
  pending: Set<string> | Record<string, boolean> | undefined,
  agent: { id: string },
): boolean {
  if (!pending) return false;
  const keys = [agent.id, threadIdOf(agent)];
  if (pending instanceof Set) {
    for (const key of keys) if (key !== null && pending.has(key)) return true;
    return false;
  }
  for (const key of keys) if (key !== null && pending[key] === true) return true;
  return false;
}

/**
 * Derives a to-do's display phase from its stored state, linked agent, pending requests, and PR
 * status (`deleted` > `open`/`done` > `settled` > `handed` > `needs` > `failed` > `working` >
 * `review` > `stopped` > `idle`).
 */
export function todoPhase(
  todo: Pick<Todo, "state" | "agent_id" | "handed_to" | "started_at" | "deleted_at">,
  ctx: TodoPhaseContext,
): TodoPhase {
  if (todo.deleted_at) return "deleted";
  if (todo.state === "open" || todo.state === "done") return todo.state;
  const agent = todo.agent_id ? ctx.agents[todo.agent_id] : undefined;
  if (agent?.settled) return "settled";
  // Started once, but its agent is gone and nothing was handed over: the work is deleted.
  if (!todo.agent_id && !todo.handed_to && todo.started_at) return "deleted";
  if (!todo.agent_id || !agent) return "handed";
  if (hasPendingRequest(ctx.pendingRequestThreadIds, agent)) return "needs";
  if (agent.activity === "error") return "failed";
  if (agent.activity === "working" || agent.activity === "waiting") return "working";
  const lastTurn = lookup(ctx.lastTurnStatuses, agent);
  if (agent.activity === "idle" && lastTurn === "failed") return "failed";
  const pr = lookup(ctx.prStates, agent);
  if (pr === "open" || pr === "draft") return "review";
  if (lastTurn === "interrupted") return "stopped";
  return "idle";
}

const PHASE_RANK: Record<TodoPhase, number> = {
  needs: 0,
  failed: 1,
  working: 2,
  stopped: 2,
  idle: 2,
  review: 3,
  settled: 3,
  deleted: 3,
  handed: 4,
  open: 5,
  done: 6,
};

const LIVE_RANK = PHASE_RANK.review;

/**
 * The urgency order for `Array.prototype.sort`: needs you, failed, then working, stopped and
 * idle together, in review, handed over, not started, done. Live to-dos of equal rank put the
 * longest running first (earliest `started_at`); the rest put the most recently touched first.
 */
export function todoOrder(
  a: { phase: TodoPhase; touched_at: string; started_at: string | null },
  b: { phase: TodoPhase; touched_at: string; started_at: string | null },
): number {
  const rank = PHASE_RANK[a.phase] - PHASE_RANK[b.phase];
  if (rank !== 0) return rank;
  if (PHASE_RANK[a.phase] <= LIVE_RANK) {
    const as = a.started_at ?? "\uffff";
    const bs = b.started_at ?? "\uffff";
    if (as !== bs) return as < bs ? -1 : 1;
  }
  if (a.touched_at === b.touched_at) return 0;
  return a.touched_at > b.touched_at ? -1 : 1;
}

/** The eight project hues of the board, in palette order. */
export const PROJECT_HUES = [
  "#3f6fd8",
  "#1f9d8f",
  "#c98a1b",
  "#d2527f",
  "#5a9e3c",
  "#8a5fd6",
  "#2f93c9",
  "#dd6b4d",
] as const;

/**
 * A project's hue index into {@link PROJECT_HUES}, chosen by a hash of its slug or id so it
 * keeps its colour when other projects are added or reordered. The fallback for a project that
 * is not in {@link projectHues}'s list.
 */
export function projectHue(slugOrId: string): number {
  // FNV-1a, 32 bits.
  let hash = 0x811c9dc5;
  for (let i = 0; i < slugOrId.length; i++) {
    hash ^= slugOrId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % PROJECT_HUES.length;
}

/**
 * Each project's hue index, in the order given (the order the projects were created): the first
 * eight get eight different hues and the ninth starts over. A project keeps its colour when
 * others are added or reordered; it can change only when an older project is removed.
 */
export function projectHues(slugs: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  const seen = new Set<string>();
  let next = 0;
  for (const slug of slugs) {
    if (seen.has(slug)) continue;
    seen.add(slug);
    out[slug] = next % PROJECT_HUES.length;
    next += 1;
  }
  return out;
}

/**
 * A feed line's text: the first paragraph, Markdown marks removed, white space collapsed, at
 * most `maxLen` characters (default {@link FEED_TEXT_MAX}). A leading code fence is skipped
 * whole: the words around it say more than the code.
 */
export function feedText(raw: string, maxLen: number = FEED_TEXT_MAX): string {
  const limit = Math.max(1, Math.floor(maxLen));
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const kept: string[] = [];
  let fenced = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      if (kept.some((l) => l.trim())) break;
      continue;
    }
    if (fenced) continue;
    if (!line.trim()) {
      if (kept.some((l) => l.trim())) break;
      continue;
    }
    kept.push(line);
  }
  const plain = kept
    .map((line) =>
      line
        .replace(/^\s{0,3}#{1,6}\s+/, "")
        .replace(/^\s*>\s?/, "")
        .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, ""),
    )
    .join(" ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|~~)(.+?)\1/g, "$2")
    .replace(/(^|[^\w*])[*_]([^*_\s][^*_]*?)[*_](?=[^\w*]|$)/g, "$1$2")
    .replace(/`+([^`]*)`+/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > limit ? `${plain.slice(0, limit - 1).trimEnd()}…` : plain;
}

/**
 * The feed event a stored stream event makes for the agent working on a to-do, or null when it
 * makes none: the agent's complete `text` and `thought` blocks, its `notice`s at level error,
 * its failed turns, its messages to `human` and `human`'s to it. Tool, task, subagent, plan,
 * usage, context and limits events never make one, nor do live-only events (they have no seq).
 */
export interface FeedEventInput {
  /** The feed entry's id; usually the stream event's id. */
  id: string;
  /** The stream event's sequence number; null for live-only events, which never make an entry. */
  seq: number | null;
  ts: string;
  /** The event type: `turn.event`, `turn.completed` and `message.created` make entries. */
  type: string;
  /** The agent the event belongs to, when the event names it outside `data` (`turn.event`). */
  agentId?: string | null;
  /** The event's payload. */
  data?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * The feed entry a stored stream event makes for the agent working on a to-do, or null when it
 * makes none. When `agentId` is given, entries for any other agent are dropped; when omitted,
 * the agent is taken from the event itself (`event.agentId`, or the message's participants).
 */
export function feedEntryOf(event: FeedEventInput, agentId?: string): FeedEntry | null {
  const seq = event.seq;
  if (typeof seq !== "number") return null;
  const data: Record<string, unknown> = isRecord(event.data) ? event.data : {};

  const make = (
    kind: FeedEntry["kind"],
    raw: string,
    state?: FeedEntry["state"],
  ): FeedEntry | null => {
    const text = feedText(raw);
    if (!text) return null;
    const entry: FeedEntry = { id: event.id, seq, ts: event.ts, kind, text };
    return state ? { ...entry, state } : entry;
  };

  switch (event.type) {
    case "turn.event": {
      const owner = typeof event.agentId === "string" ? event.agentId : null;
      if (agentId !== undefined && owner !== agentId) return null;
      const type = asString(data.type);
      if (type === "text") return make("said", asString(data.text));
      if (type === "thought") return make("thought", asString(data.text));
      if (type === "notice" && data.level === "error") return make("error", asString(data.message));
      return null;
    }
    case "turn.completed": {
      const turnAgent = asString(data.agent_id);
      if (agentId !== undefined && turnAgent !== agentId) return null;
      if (data.status !== "failed") return null;
      const error = isRecord(data.error) ? data.error : null;
      const message = error ? asString(error.message) : "";
      return make("error", message || "The turn failed.");
    }
    case "message.created": {
      const from = asString(data.from);
      const to = asString(data.to);
      const body = asString(data.body);
      const target = agentId ?? (from === "human" ? to : from);
      if (!target) return null;
      if (from === target && to === "human") return make("to_you", body);
      if (from === "human" && to === target) {
        const rawState = data.state;
        const state: FeedEntry["state"] =
          rawState === "failed"
            ? "failed"
            : rawState === "queued" || rawState === "held" || rawState === "sending"
              ? "queued"
              : undefined;
        return make("you", body, state);
      }
      return null;
    }
    default:
      return null;
  }
}
