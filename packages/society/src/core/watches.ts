import { type SocietyAgent, type SocietyWatch, makeId } from "../protocol/index.ts";
import { SocietyError } from "./errors.ts";
import type { SocietyEventBus } from "./events.ts";
import type { SocietyMailbox } from "./mailbox.ts";
import type { SocietyRegistry } from "./registry.ts";
import type { SocietyStore } from "./store.ts";

/**
 * Watches: an agent can ask to be told once when another agent next goes idle. The watch fires
 * at most once, and a specialist's owner notice (`notify_owner`) fires once per spawn. Both are
 * delivered as concise `system` messages, so the watcher wakes up and can call `read_agent`.
 */

const IDLE_SNIPPET_MAX = 240;

const WATCH_COLUMNS = "id, watcher_id, target_id, created_at, fired_at";

const iso = (ms: number): string => new Date(ms).toISOString();

const nullableString = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

function mapWatchRow(row: Record<string, unknown>): SocietyWatch {
  return {
    id: String(row.id ?? ""),
    watcher_id: String(row.watcher_id ?? ""),
    target_id: String(row.target_id ?? ""),
    created_at: String(row.created_at ?? ""),
    fired_at: nullableString(row.fired_at),
  };
}

/** The target's last words, trimmed and capped, for a one-glance idle notice. */
function idleSnippet(finalText: string): string {
  const trimmed = finalText.trim();
  if (trimmed.length === 0) return "(it said nothing)";
  if (trimmed.length <= IDLE_SNIPPET_MAX) return trimmed;
  return `${trimmed.slice(0, IDLE_SNIPPET_MAX - 1).trimEnd()}…`;
}

function idleNotice(agent: SocietyAgent, snippet: string): string {
  return `${agent.address} is idle. Its last words:\n\n${snippet}\n\nCall read_agent({ agent: "${agent.address}" }) to read its full chat.`;
}

export interface AgentIdleResult {
  /** Watchers actually sent an idle notice, in watch order, without duplicates. */
  readonly notifiedWatcherIds: string[];
  /** The owner sent a separate owner notice, or null when none was sent. */
  readonly notifiedOwnerId: string | null;
}

export class WatchManager {
  readonly #store: SocietyStore;
  readonly #events: SocietyEventBus;
  readonly #registry: SocietyRegistry;
  readonly #mailbox: SocietyMailbox;
  readonly #clock: () => number;

  constructor(
    store: SocietyStore,
    events: SocietyEventBus,
    registry: SocietyRegistry,
    mailbox: SocietyMailbox,
    clock: () => number = Date.now,
  ) {
    this.#store = store;
    this.#events = events;
    this.#registry = registry;
    this.#mailbox = mailbox;
    this.#clock = clock;
  }

  /**
   * Watch one or more agents. Watching an agent you already watch (before it fires) returns the
   * existing watch, so a watch is always one row that fires once.
   */
  watch(watcherId: string, targetRefs: readonly string[]): SocietyWatch[] {
    const watcher = this.#registry.requireAgent(watcherId);
    const watches: SocietyWatch[] = [];
    for (const ref of targetRefs) {
      const target = this.#registry.requireAgent(ref);
      if (target.id === watcher.id) {
        throw new SocietyError("invalid_request", "An agent cannot watch itself.");
      }
      if (target.settled) {
        throw new SocietyError("conflict", `${target.address} is settled and cannot be watched.`);
      }
      const existing = this.#findUnfired(watcher.id, target.id);
      if (existing) {
        watches.push(existing);
        continue;
      }
      const watch: SocietyWatch = {
        id: makeId("watch"),
        watcher_id: watcher.id,
        target_id: target.id,
        created_at: iso(this.#clock()),
        fired_at: null,
      };
      this.#store.db
        .prepare(
          `INSERT INTO society_watches (id, watcher_id, target_id, created_at, fired_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(watch.id, watch.watcher_id, watch.target_id, watch.created_at, watch.fired_at);
      this.#events.emit("watch.created", watch);
      watches.push(watch);
    }
    return watches;
  }

  /** Unfired watches, all of them or only one watcher's. */
  listActive(watcherId?: string): SocietyWatch[] {
    if (watcherId === undefined) {
      const rows = this.#store.db
        .prepare(`SELECT ${WATCH_COLUMNS} FROM society_watches WHERE fired_at IS NULL ORDER BY id`)
        .all();
      return rows.map((row) => mapWatchRow(row));
    }
    const watcher = this.#registry.getAgent(watcherId);
    const id = watcher?.id ?? watcherId;
    const rows = this.#store.db
      .prepare(
        `SELECT ${WATCH_COLUMNS} FROM society_watches
         WHERE fired_at IS NULL AND watcher_id = ? ORDER BY id`,
      )
      .all(id);
    return rows.map((row) => mapWatchRow(row));
  }

  readonly #inFlightWatchIds = new Set<string>();
  readonly #inFlightOwners = new Set<string>();

  /**
   * An agent went idle: fire its unfired watches and, when `notify_owner` is set, tell its owner
   * once. Watches and `notify_owner` are only consumed after delivery succeeds (or when the
   * recipient is gone/settled), while in-flight tracking prevents duplicate concurrent sends.
   */
  async onAgentIdle(agentId: string, finalText: string): Promise<AgentIdleResult> {
    const agent = this.#registry.getAgent(agentId);
    const nowIso = iso(this.#clock());
    const watches = this.#store.db
      .prepare(
        `SELECT ${WATCH_COLUMNS} FROM society_watches
         WHERE target_id = ? AND fired_at IS NULL ORDER BY id`,
      )
      .all(agentId)
      .map((row) => mapWatchRow(row))
      .filter((watch) => !this.#inFlightWatchIds.has(watch.id));

    const markFired = (watchId: string) => {
      this.#store.db
        .prepare("UPDATE society_watches SET fired_at = ? WHERE id = ? AND fired_at IS NULL")
        .run(nowIso, watchId);
    };

    const notifiedWatcherIds: string[] = [];
    if (!agent) {
      for (const watch of watches) markFired(watch.id);
      return { notifiedWatcherIds, notifiedOwnerId: null };
    }

    for (const watch of watches) this.#inFlightWatchIds.add(watch.id);
    const notified = new Set<string>();
    const snippet = idleSnippet(finalText);
    const notice = idleNotice(agent, snippet);

    try {
      for (const watch of watches) {
        if (notified.has(watch.watcher_id)) {
          markFired(watch.id);
          continue;
        }
        const watcher = this.#registry.getAgent(watch.watcher_id);
        if (!watcher || watcher.settled) {
          markFired(watch.id);
          continue;
        }
        const sent = await this.#mailbox.sendSystem(watcher.id, notice);
        if (sent.state !== "failed") {
          markFired(watch.id);
          notified.add(watcher.id);
          notifiedWatcherIds.push(watcher.id);
        }
      }
    } finally {
      for (const watch of watches) this.#inFlightWatchIds.delete(watch.id);
    }

    let notifiedOwnerId: string | null = null;
    if (agent.notify_owner && agent.parent_id && !this.#inFlightOwners.has(agent.id)) {
      this.#inFlightOwners.add(agent.id);
      try {
        const owner = this.#registry.getAgent(agent.parent_id);
        let clearOwner = false;
        if (!owner || owner.settled || notified.has(owner.id)) {
          clearOwner = true;
        } else {
          const sent = await this.#mailbox.sendSystem(owner.id, notice);
          if (sent.state !== "failed") {
            notified.add(owner.id);
            notifiedOwnerId = owner.id;
            clearOwner = true;
          }
        }
        if (clearOwner) {
          // The owner notice is one-shot per spawn: after the first delivered idle it is cleared.
          this.#store.db
            .prepare("UPDATE society_agents SET notify_owner = 0, updated_at = ? WHERE id = ?")
            .run(nowIso, agent.id);
        }
      } finally {
        this.#inFlightOwners.delete(agent.id);
      }
    }

    return { notifiedWatcherIds, notifiedOwnerId };
  }

  #findUnfired(watcherId: string, targetId: string): SocietyWatch | null {
    const row = this.#store.db
      .prepare(
        `SELECT ${WATCH_COLUMNS} FROM society_watches
         WHERE watcher_id = ? AND target_id = ? AND fired_at IS NULL
         ORDER BY id LIMIT 1`,
      )
      .get(watcherId, targetId);
    return row ? mapWatchRow(row) : null;
  }
}
