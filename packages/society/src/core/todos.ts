import type { T3Bridge } from "../bridge.ts";
import {
  feedText,
  makeId,
  todoPhase,
  type FeedEntry,
  type PrState,
  type RoleModelSelection,
  type SocietyAgent,
  type SocietyMessage,
  type Todo,
  type TodoInput,
  type TodoPatch,
  type TodoStart,
  type TodoView,
} from "../protocol/index.ts";
import { SocietyError } from "./errors.ts";
import type { SocietyEventBus } from "./events.ts";
import type { SocietyMailbox } from "./mailbox.ts";
import type { RoleModelsManager } from "./models.ts";
import type { SocietyRegistry } from "./registry.ts";
import type { SocietyStore } from "./store.ts";

/**
 * To-dos, the Board. A to-do stores one of three states; what it shows (its phase) is derived
 * from that, its agent and the agent's pull request by `todoPhase`, so nothing about live work is
 * copied onto it while it is live. Every write goes through `#change`, which emits `todo.updated`
 * with `done_total` so a client holding only part of the list still counts the rest.
 */

/** How long a deleted to-do can still be restored. */
export const PURGE_AFTER_MS = 7 * 24 * 60 * 60_000;

/** How much of a brief a tracking to-do keeps as its notes. */
export const TRACKED_BODY_MAX = 400;

/** Feed entries per to-do when the caller names no limit. */
export const DEFAULT_FEED_LIMIT = 6;

/** How many live feed lines are kept per T3 thread. */
export const MAX_FEED_BUFFER_PER_THREAD = 50;

/** Live state the caller knows about a to-do's agent, used to derive its phase. */
export interface TodoLiveContext {
  readonly pendingRequestThreadIds?: ReadonlySet<string> | undefined;
  readonly prStates?: Readonly<Record<string, { url: string; state: PrState }>> | undefined;
  readonly lastTurnStatuses?:
    | Readonly<Record<string, "completed" | "failed" | "interrupted">>
    | undefined;
}

export interface TodoListQuery {
  readonly project?: string | undefined;
  readonly unassigned?: boolean | undefined;
  readonly state?: "open" | "active" | "done" | "all" | undefined;
  readonly limit?: number | undefined;
}

interface TodoRow {
  id: string;
  title: string;
  body: string;
  t3_project_id: string | null;
  state: string;
  touched_at: string;
  tracked: number;
  agent_id: string | null;
  handed_to: string | null;
  plan_agent_id: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  started_by: string | null;
  done_at: string | null;
  done_by: string | null;
  outcome: string | null;
  pr_url: string | null;
  assign_asked_at: string | null;
  no_project: number;
  deleted_at: string | null;
}

function toTodo(row: TodoRow): Todo {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    t3_project_id: row.t3_project_id,
    state: row.state as Todo["state"],
    touched_at: row.touched_at,
    tracked: Boolean(row.tracked),
    agent_id: row.agent_id,
    handed_to: row.handed_to,
    plan_agent_id: row.plan_agent_id,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    started_at: row.started_at,
    started_by: row.started_by,
    done_at: row.done_at,
    done_by: row.done_by,
    outcome: row.outcome,
    pr_url: row.pr_url,
    assign_asked_at: row.assign_asked_at,
    no_project: Boolean(row.no_project),
    deleted_at: row.deleted_at,
  };
}

function nowIso(): string {
  return new Date().toISOString();
}

/** What a to-do asks, as a brief or hand-over gives it: its title, a blank line, its notes. */
export function todoText(todo: Pick<Todo, "title" | "body">): string {
  const body = todo.body.trim();
  return body ? `${todo.title}\n\n${body}` : todo.title;
}

export class TodoManager {
  readonly bridge: T3Bridge;

  readonly #store: SocietyStore;
  readonly #events: SocietyEventBus;
  readonly #registry: SocietyRegistry;
  readonly #mailbox: SocietyMailbox;
  readonly #models: RoleModelsManager;
  readonly #feedBuffers = new Map<string, FeedEntry[]>();
  readonly #planning = new Map<
    string,
    Promise<{ todo: Todo; agent: SocietyAgent; created: boolean }>
  >();
  readonly #starting = new Map<string, Promise<unknown>>();
  #feedSeq = 0;

  constructor(
    store: SocietyStore,
    bridge: T3Bridge,
    events: SocietyEventBus,
    registry: SocietyRegistry,
    mailbox: SocietyMailbox,
    models: RoleModelsManager,
  ) {
    this.#store = store;
    this.bridge = bridge;
    this.#events = events;
    this.#registry = registry;
    this.#mailbox = mailbox;
    this.#models = models;
  }

  get(id: string, includeDeleted = false): Todo | null {
    const row = this.#store.db
      .prepare(
        includeDeleted
          ? "SELECT * FROM society_todos WHERE id = ?"
          : "SELECT * FROM society_todos WHERE id = ? AND deleted_at IS NULL",
      )
      .get(id) as unknown as TodoRow | undefined;
    return row ? toTodo(row) : null;
  }

  require(id: string): Todo {
    const todo = this.get(id);
    if (!todo) throw new SocietyError("not_found", `No to-do ${JSON.stringify(id)}`);
    return todo;
  }

  list(query: TodoListQuery = {}): Todo[] {
    const where: string[] = ["deleted_at IS NULL"];
    const params: Array<string | number> = [];

    if (query.project !== undefined) {
      const project = this.#registry.requireProject(query.project);
      where.push("t3_project_id = ?");
      params.push(project.t3_project_id);
    }
    if (query.unassigned) {
      where.push("t3_project_id IS NULL");
    }
    const state = query.state;
    if (state === undefined) {
      where.push("state IN ('open', 'active')");
    } else if (state !== "all") {
      where.push("state = ?");
      params.push(state);
    }

    const rows = this.#store.db
      .prepare(
        `SELECT * FROM society_todos WHERE ${where.join(" AND ")}
         ORDER BY CASE state WHEN 'active' THEN 0 WHEN 'open' THEN 1 ELSE 2 END,
                  touched_at DESC, id DESC`,
      )
      .all(...params) as unknown as TodoRow[];
    let todos = rows.map(toTodo);
    if (query.limit !== undefined) {
      const limit = Math.max(0, Math.trunc(query.limit));
      todos = todos.slice(0, limit);
    }
    return todos;
  }

  /** Finished to-dos not deleted, in every project: what `done_total` on the events says. */
  doneTotal(): number {
    const row = this.#store.db
      .prepare(
        "SELECT COUNT(*) AS n FROM society_todos WHERE deleted_at IS NULL AND state = 'done'",
      )
      .get() as { n: number | bigint } | undefined;
    return Number(row?.n ?? 0);
  }

  /** The to-do with what it shows: its phase, project slug, agent address and pull request. */
  view(todo: Todo, liveCtx?: TodoLiveContext): TodoView {
    const linkedAgent = todo.agent_id ? this.#registry.getAgent(todo.agent_id) : null;
    const agents: Record<string, SocietyAgent> = {};
    if (linkedAgent) agents[linkedAgent.id] = linkedAgent;

    const prStates: Record<string, PrState> = {};
    if (liveCtx?.prStates) {
      for (const [key, value] of Object.entries(liveCtx.prStates)) prStates[key] = value.state;
    }
    const lastTurnStatuses: Record<string, "completed" | "failed" | "interrupted"> = {};
    if (liveCtx?.lastTurnStatuses) {
      for (const [key, value] of Object.entries(liveCtx.lastTurnStatuses)) {
        lastTurnStatuses[key] = value;
      }
    }

    const phase = todoPhase(todo, {
      agents,
      ...(liveCtx?.pendingRequestThreadIds
        ? { pendingRequestThreadIds: new Set(liveCtx.pendingRequestThreadIds) }
        : {}),
      ...(liveCtx?.prStates ? { prStates } : {}),
      ...(liveCtx?.lastTurnStatuses ? { lastTurnStatuses } : {}),
    });

    const livePr =
      linkedAgent && liveCtx?.prStates ? this.#lookupPr(liveCtx.prStates, linkedAgent) : null;
    const useLivePr =
      livePr !== null &&
      (todo.state !== "done" || todo.done_by !== "merge" || todo.pr_url === livePr.url);
    const prUrl = useLivePr && livePr ? livePr.url : todo.pr_url;
    const prState: PrState | null =
      useLivePr && livePr
        ? livePr.state
        : todo.done_by === "merge" && todo.pr_url
          ? "merged"
          : null;

    return {
      ...todo,
      phase,
      project: todo.t3_project_id
        ? (this.#registry.getProject(todo.t3_project_id)?.slug ?? null)
        : null,
      agent: this.#registry.addressOf(todo.agent_id),
      plan: this.#registry.addressOf(todo.plan_agent_id),
      pr_url: prUrl,
      pr_state: prState,
    };
  }

  add(input: TodoInput, by: string = "human"): Todo {
    const title = input.title.trim();
    if (!title) throw new SocietyError("invalid_request", "A to-do needs a title");
    let t3ProjectId: string | null = null;
    let noProject = false;
    if (input.project === null) {
      noProject = true;
    } else if (input.project !== undefined) {
      t3ProjectId = this.#registry.requireProject(input.project).t3_project_id;
    }
    const now = nowIso();
    const todo: Todo = {
      id: makeId("todo"),
      title,
      body: input.body ?? "",
      t3_project_id: t3ProjectId,
      state: "open",
      touched_at: now,
      tracked: false,
      agent_id: null,
      handed_to: null,
      plan_agent_id: null,
      created_by: by,
      created_at: now,
      updated_at: now,
      started_at: null,
      started_by: null,
      done_at: null,
      done_by: null,
      outcome: null,
      pr_url: null,
      assign_asked_at: null,
      no_project: noProject,
      deleted_at: null,
    };
    return this.#change(() => this.#insertRow(todo));
  }

  update(id: string, patch: TodoPatch, by: string = "human"): Todo {
    const current = this.require(id);
    const now = nowIso();
    const changes: Partial<Todo> = {};
    let touched = patch.touch === true;
    let effectiveProjectId = current.t3_project_id;

    if (patch.title !== undefined) {
      const title = patch.title.trim();
      if (!title) throw new SocietyError("invalid_request", "A to-do needs a title");
      changes.title = title;
      touched = true;
    }
    if (patch.body !== undefined) {
      changes.body = patch.body;
      touched = true;
    }
    if (patch.project !== undefined) {
      if (patch.project === null) {
        changes.t3_project_id = null;
        changes.no_project = true;
        changes.assign_asked_at = null;
        effectiveProjectId = null;
      } else {
        const project = this.#registry.requireProject(patch.project);
        changes.t3_project_id = project.t3_project_id;
        changes.no_project = false;
        effectiveProjectId = project.t3_project_id;
      }
      touched = true;
    }
    if (patch.undo_assign) {
      if (patch.project !== undefined) {
        throw new SocietyError("invalid_request", "undo_assign takes no project");
      }
      changes.t3_project_id = null;
      changes.no_project = false;
      effectiveProjectId = null;
      touched = true;
    }

    let state: Todo["state"] = current.state;
    if (patch.undo_done) {
      if (current.state !== "done") {
        throw new SocietyError(
          "invalid_request",
          `${current.id} is not done, so there is nothing to undo`,
        );
      }
      const started = current.started_at !== null;
      changes.state = started ? "active" : "open";
      changes.done_at = null;
      changes.done_by = null;
      changes.outcome = null;
      changes.pr_url = null;
      state = started ? "active" : "open";
      touched = true;
    }

    if (patch.agent !== undefined) {
      if (patch.agent === null) {
        changes.agent_id = null;
        if (state === "active") {
          changes.state = "open";
          changes.handed_to = null;
          changes.started_at = null;
          changes.started_by = null;
          state = "open";
        }
      } else {
        const agent = this.#agentForLink(patch.agent);
        changes.state = "active";
        changes.agent_id = agent.id;
        changes.handed_to = null;
        changes.started_at = current.started_at ?? now;
        changes.started_by = current.started_by ?? by;
        if (current.state === "done") {
          changes.done_at = null;
          changes.done_by = null;
          changes.outcome = null;
          changes.pr_url = null;
        }
        state = "active";
      }
      touched = true;
    }

    if (patch.state === "done") {
      if (state !== "done") {
        changes.state = "done";
        changes.done_at = now;
        changes.done_by = by;
        changes.pr_url = current.pr_url;
      }
      state = "done";
    } else if (patch.state === "open" && state !== "open") {
      changes.state = "open";
      changes.agent_id = null;
      changes.handed_to = null;
      changes.started_at = null;
      changes.started_by = null;
      changes.done_at = null;
      changes.done_by = null;
      changes.outcome = null;
      changes.pr_url = null;
      state = "open";
      touched = true;
    }

    if (patch.outcome !== undefined) {
      changes.outcome = patch.outcome;
    }

    if (patch.ask_master) {
      if (effectiveProjectId !== null) {
        const slug = this.#registry.getProject(effectiveProjectId)?.slug ?? effectiveProjectId;
        throw new SocietyError(
          "invalid_request",
          `${current.id} is already in ${slug}; the master is asked only about to-dos with no project`,
        );
      }
      changes.no_project = false;
      changes.assign_asked_at = null;
    }

    if (touched) changes.touched_at = now;
    if (Object.keys(changes).length === 0) return current;
    changes.updated_at = now;
    const updated = this.#change(() => this.#updateRow(current.id, changes));
    if (current.state === "active" && updated.state === "done" && patch.no_finish !== true) {
      const recipientId = current.agent_id ?? current.handed_to;
      if (recipientId && recipientId !== by) {
        const recipient = this.#registry.getAgent(recipientId);
        if (recipient && !recipient.settled && recipient.address !== by) {
          const outcomeLine = updated.outcome ? ` Outcome: ${updated.outcome}` : "";
          const notice = `To-do ${updated.id} (${updated.title}) was marked done by ${by}.${outcomeLine} Wrap up any loose ends or stop working on it.`;
          void this.#mailbox.sendSystem(recipient.id, notice).catch(() => {});
        }
      }
    }
    return updated;
  }

  async start(
    id: string,
    input?: TodoStart,
    by: string = "human",
  ): Promise<{ todo: Todo; agent?: SocietyAgent; message?: SocietyMessage }> {
    const todoId = this.require(id).id;
    const previous: Promise<unknown> = this.#starting.get(todoId) ?? Promise.resolve(null);
    const run: Promise<{ todo: Todo; agent?: SocietyAgent; message?: SocietyMessage }> = previous
      .catch(() => null)
      .then(() => this.#startSerialized(todoId, input, by));
    this.#starting.set(todoId, run);
    try {
      return await run;
    } finally {
      if (this.#starting.get(todoId) === run) this.#starting.delete(todoId);
    }
  }

  async #startSerialized(
    id: string,
    input?: TodoStart,
    by: string = "human",
  ): Promise<{ todo: Todo; agent?: SocietyAgent; message?: SocietyMessage }> {
    const todo = this.require(id);
    if (todo.state === "done") {
      throw new SocietyError("conflict", `${todo.id} is done; reopen it before starting it`);
    }
    const master = this.#registry.findMaster();
    const canHandoffFromMaster =
      todo.state === "active" &&
      todo.agent_id === null &&
      master !== null &&
      todo.handed_to === master.id &&
      (input?.via === "direct" ||
        input?.agent !== undefined ||
        this.#ownerFor(todo).id !== master.id);
    if (todo.state === "active" && !canHandoffFromMaster) {
      throw new SocietyError("conflict", this.#whoHas(todo));
    }
    const now = nowIso();

    if (input?.agent) {
      const agent = this.#agentForLink(input.agent);
      const changes: Partial<Todo> = {
        state: "active",
        agent_id: agent.id,
        handed_to: null,
        started_at: todo.started_at ?? now,
        started_by: todo.started_by ?? by,
        touched_at: now,
        updated_at: now,
      };
      const updated = this.#change(() => this.#updateRow(todo.id, changes));
      return { todo: updated, agent };
    }

    if (input?.via === "direct") {
      const agent = await this.#registry.spawn(null, {
        project: todo.t3_project_id,
        title: todo.title,
        brief: this.#todoBrief(todo),
      });
      const changes: Partial<Todo> = {
        state: "active",
        agent_id: agent.id,
        handed_to: null,
        started_at: todo.started_at ?? now,
        started_by: todo.started_by ?? by,
        touched_at: now,
        updated_at: now,
      };
      const updated = this.#change(() => this.#updateRow(todo.id, changes));
      return { todo: updated, agent };
    }

    const owner = this.#ownerFor(todo);
    const message = await this.#mailbox.sendSystem(owner.id, this.#handoverBody(todo));
    if (message.state === "failed") {
      throw new SocietyError(
        "invalid_request",
        `Could not deliver to-do ${todo.id} to ${owner.address}`,
      );
    }
    const changes: Partial<Todo> = {
      state: "active",
      handed_to: owner.id,
      started_at: todo.started_at ?? now,
      started_by: todo.started_by ?? by,
      touched_at: now,
      updated_at: now,
    };
    const updated = this.#change(() => this.#updateRow(todo.id, changes));
    return { todo: updated, message };
  }

  remove(id: string, _by: string = "human"): { removed: string; done_total: number } {
    const todo = this.require(id);
    const now = nowIso();
    this.#store.db
      .prepare("UPDATE society_todos SET deleted_at = ?, updated_at = ? WHERE id = ?")
      .run(now, now, todo.id);
    const doneTotal = this.doneTotal();
    this.#events.emit("todo.removed", { id: todo.id, done_total: doneTotal });
    return { removed: todo.id, done_total: doneTotal };
  }

  /**
   * The to-do's plan chat: created once and reused afterwards. Returns the to-do with
   * `plan_agent_id` set, the plan agent and whether this call created it.
   */
  async ensurePlanChat(
    todoId: string,
    model?: RoleModelSelection | null,
  ): Promise<{ todo: Todo; agent: SocietyAgent; created: boolean }> {
    const id = this.require(todoId).id;
    const previous: Promise<unknown> = this.#planning.get(id) ?? Promise.resolve(null);
    const run: Promise<{ todo: Todo; agent: SocietyAgent; created: boolean }> = previous
      .catch(() => null)
      .then(() => this.#ensurePlanChat(id, model));
    this.#planning.set(id, run);
    try {
      return await run;
    } finally {
      if (this.#planning.get(id) === run) this.#planning.delete(id);
    }
  }

  async #ensurePlanChat(
    todoId: string,
    model?: RoleModelSelection | null,
  ): Promise<{ todo: Todo; agent: SocietyAgent; created: boolean }> {
    const todo = this.require(todoId);
    if (todo.state === "done") {
      throw new SocietyError("conflict", `${todo.id} is done; reopen it before planning it`);
    }
    if (todo.plan_agent_id) {
      const existing = this.#registry.getAgent(todo.plan_agent_id);
      if (existing) {
        if (existing.settled) {
          const revived = await this.#registry.settle(existing.id, false);
          return { todo, agent: revived, created: false };
        }
        return { todo, agent: existing, created: false };
      }
    }
    const resolvedModel = model ?? (await this.#models.resolve("plan"));
    const suffix =
      todo.id
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(-16) || "todo";
    const agent = await this.#registry.spawn(null, {
      project: todo.t3_project_id,
      slug: `plan-${suffix}`,
      title: `Plan: ${todo.title}`,
      brief: "",
      workspace: "root",
      model: resolvedModel,
      notify: false,
      planTodoId: todo.id,
      sendBrief: false,
    });
    const now = nowIso();
    const updated = this.#change(() =>
      this.#updateRow(todo.id, {
        plan_agent_id: agent.id,
        touched_at: now,
        updated_at: now,
      }),
    );
    return { todo: updated, agent, created: true };
  }

  /**
   * Links a freshly spawned agent to a to-do, or makes a tracking to-do for it when none was
   * named. `todo: false` asks for no to-do at all.
   */
  trackSpawnedAgent(
    agent: SocietyAgent,
    brief: string,
    todoOpt?: string | false | null,
  ): Todo | null {
    if (todoOpt === false) return null;
    const now = nowIso();
    if (typeof todoOpt === "string" && todoOpt.trim() !== "") {
      const todo = this.require(todoOpt);
      const changes: Partial<Todo> = {
        state: "active",
        agent_id: agent.id,
        handed_to: null,
        started_at: todo.started_at ?? now,
        started_by: todo.started_by ?? agent.address,
        touched_at: now,
        updated_at: now,
      };
      if (todo.state === "done") {
        changes.done_at = null;
        changes.done_by = null;
        changes.outcome = null;
        changes.pr_url = null;
      }
      return this.#change(() => this.#updateRow(todo.id, changes));
    }
    const creator = this.#registry.addressOf(agent.parent_id) ?? "human";
    const todo: Todo = {
      id: makeId("todo"),
      title: agent.title.trim() || agent.address,
      body: brief.slice(0, TRACKED_BODY_MAX),
      t3_project_id: agent.t3_project_id,
      state: "active",
      touched_at: now,
      tracked: true,
      agent_id: agent.id,
      handed_to: null,
      plan_agent_id: null,
      created_by: creator,
      created_at: now,
      updated_at: now,
      started_at: now,
      started_by: creator,
      done_at: null,
      done_by: null,
      outcome: null,
      pr_url: null,
      assign_asked_at: null,
      no_project: agent.t3_project_id === null,
      deleted_at: null,
    };
    return this.#change(() => this.#insertRow(todo));
  }

  /**
   * A specialist's pull request merged: the active to-do it is working on is done and the
   * specialist is settled.
   */
  async onPrMerged(t3ThreadId: string, prUrl: string): Promise<Todo | null> {
    const agent = this.#registry.findByThreadId(t3ThreadId);
    if (!agent) return null;
    const active = this.#activeTodoForAgent(agent.id);
    let updated: Todo | null = null;
    if (active) {
      const now = nowIso();
      updated = this.#change(() =>
        this.#updateRow(active.id, {
          state: "done",
          done_at: now,
          done_by: "merge",
          pr_url: prUrl,
          outcome: "Pull request merged",
          updated_at: now,
        }),
      );
    }
    if (agent.kind === "specialist" && !agent.settled) {
      await this.#registry.settle(agent.id, true);
    }
    return updated;
  }

  /**
   * Tells the master, in one message, about every open to-do with no project that it has not
   * been asked about yet. Returns how many to-dos it reported.
   */
  async sweepUnassignedToMaster(): Promise<number> {
    const master = this.#registry.findMaster();
    if (!master || master.settled) return 0;
    const rows = this.#store.db
      .prepare(
        `SELECT * FROM society_todos
         WHERE t3_project_id IS NULL AND no_project = 0 AND assign_asked_at IS NULL
           AND deleted_at IS NULL AND state IN ('open', 'active')
         ORDER BY id`,
      )
      .all() as unknown as TodoRow[];
    if (rows.length === 0) return 0;
    const todos = rows.map(toTodo);
    const body = [
      todos.length === 1 ? "This to-do has no project yet:" : "These to-dos have no project yet:",
      ...todos.map((todo) => `- ${todo.id}: ${todo.title}`),
      "",
      "Assign each to its project with update_todo (id: the to-do, project: the project's slug), or leave it when it belongs to none. list_todos with unassigned: true lists them again.",
    ].join("\n");
    const message = await this.#mailbox.sendSystem(master.id, body);
    if (message.state === "failed") return 0;
    const now = nowIso();
    for (const todo of todos) {
      this.#change(() => this.#updateRow(todo.id, { assign_asked_at: now, updated_at: now }));
    }
    return todos.length;
  }

  readonly #activeFeedSlots = new Map<string, { id: string; text: string }>();

  /**
   * Coalesces incremental streaming deltas for a `(threadId, turnId, kind)` into one live feed
   * entry instead of appending a new row on every token chunk.
   */
  upsertTurnFeedEntry(
    t3ThreadId: string,
    turnId: string,
    kind: "said" | "thought",
    delta: string,
    ts: string,
  ): void {
    const slotKey = `${t3ThreadId}\u001f${turnId}\u001f${kind}`;
    const existingSlot = this.#activeFeedSlots.get(slotKey);
    const accumulated = (existingSlot?.text ?? "") + delta;
    const text = feedText(accumulated);
    if (!text) {
      this.#activeFeedSlots.set(slotKey, { id: existingSlot?.id ?? "", text: accumulated });
      return;
    }
    const buffer = this.#feedBuffers.get(t3ThreadId) ?? [];
    if (existingSlot && existingSlot.id) {
      const idx = buffer.findIndex((entry) => entry.id === existingSlot.id);
      if (idx !== -1) {
        const current = buffer[idx]!;
        buffer[idx] = { ...current, ts, text };
        this.#activeFeedSlots.set(slotKey, { id: current.id, text: accumulated });
        return;
      }
    }
    const seq = (this.#feedSeq += 1);
    const id = `feed_${seq}`;
    buffer.push({ id, seq, ts, kind, text });
    if (buffer.length > MAX_FEED_BUFFER_PER_THREAD) {
      buffer.splice(0, buffer.length - MAX_FEED_BUFFER_PER_THREAD);
    }
    this.#feedBuffers.set(t3ThreadId, buffer);
    this.#activeFeedSlots.set(slotKey, { id, text: accumulated });
  }

  clearTurnFeedSlots(t3ThreadId: string, turnId: string): void {
    this.#activeFeedSlots.delete(`${t3ThreadId}\u001f${turnId}\u001fsaid`);
    this.#activeFeedSlots.delete(`${t3ThreadId}\u001f${turnId}\u001fthought`);
  }

  recordFeedEntry(t3ThreadId: string, entry: Omit<FeedEntry, "id" | "seq">): void {
    const seq = (this.#feedSeq += 1);
    const full: FeedEntry = { id: `feed_${seq}`, seq, ...entry };
    const buffer = this.#feedBuffers.get(t3ThreadId) ?? [];
    buffer.push(full);
    if (buffer.length > MAX_FEED_BUFFER_PER_THREAD) {
      buffer.splice(0, buffer.length - MAX_FEED_BUFFER_PER_THREAD);
    }
    this.#feedBuffers.set(t3ThreadId, buffer);
  }

  /** For each to-do with an agent, its agent's newest `limit` feed entries, oldest first. */
  feed(
    todoIds: readonly string[],
    limit: number = DEFAULT_FEED_LIMIT,
  ): Record<string, FeedEntry[]> {
    const n = Math.max(1, Math.min(100, Math.trunc(limit)));
    const out: Record<string, FeedEntry[]> = {};
    for (const ref of todoIds) {
      const todo = this.get(ref);
      if (!todo) continue;
      const agent = todo.agent_id ? this.#registry.getAgent(todo.agent_id) : null;
      if (!agent) {
        out[todo.id] = [];
        continue;
      }
      const buffer = this.#feedBuffers.get(agent.t3_thread_id) ?? [];
      out[todo.id] = buffer.slice(-n).map((entry) => ({ ...entry }));
    }
    return out;
  }

  /** Hard-deletes to-dos deleted more than seven days before `nowMs`. Returns how many. */
  purgeDeleted(nowMs: number = Date.now()): number {
    const cutoff = new Date(nowMs - PURGE_AFTER_MS).toISOString();
    const result = this.#store.db
      .prepare("DELETE FROM society_todos WHERE deleted_at IS NOT NULL AND deleted_at < ?")
      .run(cutoff);
    return Number(result.changes);
  }

  #change(write: () => Todo): Todo {
    const todo = this.#store.transaction(() => write());
    this.#events.emit("todo.updated", { ...todo, done_total: this.doneTotal() });
    return todo;
  }

  #insertRow(todo: Todo): Todo {
    this.#store.db
      .prepare(
        `INSERT INTO society_todos (
           id, title, body, t3_project_id, state, touched_at, tracked, agent_id, handed_to,
           plan_agent_id, created_by, created_at, updated_at, started_at, started_by, done_at,
           done_by, outcome, pr_url, assign_asked_at, no_project, deleted_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        todo.id,
        todo.title,
        todo.body,
        todo.t3_project_id,
        todo.state,
        todo.touched_at,
        todo.tracked ? 1 : 0,
        todo.agent_id,
        todo.handed_to,
        todo.plan_agent_id,
        todo.created_by,
        todo.created_at,
        todo.updated_at,
        todo.started_at,
        todo.started_by,
        todo.done_at,
        todo.done_by,
        todo.outcome,
        todo.pr_url,
        todo.assign_asked_at,
        todo.no_project ? 1 : 0,
        todo.deleted_at,
      );
    return todo;
  }

  #updateRow(id: string, fields: Partial<Todo>): Todo {
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    for (const key of Object.keys(fields) as Array<keyof Todo>) {
      const value = fields[key];
      if (value === undefined) continue;
      sets.push(`${key} = ?`);
      if (typeof value === "boolean") values.push(value ? 1 : 0);
      else values.push(value);
    }
    if (sets.length > 0) {
      values.push(id);
      this.#store.db
        .prepare(`UPDATE society_todos SET ${sets.join(", ")} WHERE id = ?`)
        .run(...values);
    }
    return this.require(id);
  }

  #agentForLink(ref: string): SocietyAgent {
    const agent = this.#registry.requireAgent(ref);
    if (agent.settled) {
      throw new SocietyError(
        "conflict",
        `${agent.address} is settled; unsettle it before linking it to a to-do`,
      );
    }
    return agent;
  }

  #ownerFor(todo: Todo): SocietyAgent {
    let owner: SocietyAgent | null = null;
    if (todo.t3_project_id) owner = this.#registry.findProjectAgent(todo.t3_project_id);
    if (!owner) owner = this.#registry.findMaster();
    if (!owner) {
      throw new SocietyError("conflict", "There is no project agent or master to start this to-do");
    }
    if (owner.settled) {
      throw new SocietyError("conflict", `${owner.address} is settled and cannot start work`);
    }
    return owner;
  }

  #whoHas(todo: Todo): string {
    const agent = this.#registry.addressOf(todo.agent_id);
    if (agent) return `${todo.id} is already started: ${agent} is working on it`;
    const handed = this.#registry.addressOf(todo.handed_to);
    if (handed) return `${todo.id} is already started: it was handed to ${handed}`;
    return `${todo.id} is already started`;
  }

  #todoBrief(todo: Todo): string {
    const parts = [todoText(todo)];
    const plan = this.#registry.addressOf(todo.plan_agent_id);
    if (plan) {
      parts.push(
        `A plan chat for this to-do exists: ${plan}. Read it or ask it questions with \`send\`.`,
      );
    }
    return parts.join("\n\n");
  }

  #handoverBody(todo: Todo): string {
    const lines = [`The user started this to-do: ${todo.id}`, "", todoText(todo)];
    const plan = this.#registry.addressOf(todo.plan_agent_id);
    if (plan) {
      lines.push(
        "",
        `Its plan chat is ${plan}. Read it or ask it questions with \`send\` before or while you work.`,
      );
    }
    if (todo.t3_project_id === null) {
      lines.push(
        "",
        "It has no project yet. Assign it to a project with update_todo, or delegate it with spawn and its todo.",
      );
    }
    return lines.join("\n");
  }

  #activeTodoForAgent(agentId: string): Todo | null {
    const row = this.#store.db
      .prepare(
        `SELECT * FROM society_todos
         WHERE agent_id = ? AND state = 'active' AND deleted_at IS NULL
         ORDER BY id LIMIT 1`,
      )
      .get(agentId) as unknown as TodoRow | undefined;
    return row ? toTodo(row) : null;
  }

  #lookupPr(
    table: Readonly<Record<string, { url: string; state: PrState }>>,
    agent: SocietyAgent,
  ): { url: string; state: PrState } | null {
    const direct = table[agent.id];
    if (direct) return direct;
    const byThread = table[agent.t3_thread_id];
    return byThread ?? null;
  }
}
