import type { NotificationKind, NotifyHumanKind, SocietyNotification } from "../protocol/index.ts";
import {
  NOTIFICATION_KINDS,
  isNotifyHumanKind,
  makeId,
  normalizeHeadline,
} from "../protocol/index.ts";
import { SocietyError } from "./errors.ts";
import type { SocietyEventBus } from "./events.ts";
import type { SocietyRegistry } from "./registry.ts";
import type { SocietyStore } from "./store.ts";

const SYSTEM_ATTENTION_KINDS = ["approval", "error", "breaker", "system"] as const;

type Row = Record<string, unknown>;

const textOf = (value: unknown): string =>
  value === null || value === undefined ? "" : String(value);

const nullableTextOf = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

const notificationKindOf = (value: unknown): NotificationKind =>
  NOTIFICATION_KINDS.find((kind) => kind === value) ?? "fyi";

const notificationFromRow = (row: Row): SocietyNotification => ({
  id: textOf(row["id"]),
  agent_id: textOf(row["agent_id"]),
  t3_thread_id: textOf(row["t3_thread_id"]),
  turn_id: nullableTextOf(row["turn_id"]),
  kind: notificationKindOf(row["kind"]),
  headline: textOf(row["headline"]),
  created_at: textOf(row["created_at"]),
  dismissed_at: nullableTextOf(row["dismissed_at"]),
});

interface NotificationFields {
  agent_id: string;
  t3_thread_id: string;
  turn_id: string | null;
  kind: NotificationKind;
  headline: string;
}

/** Bodyless inbox pointers from agents (`notify_human`) and from the daemon itself. */
export class NotificationManager {
  readonly #store: SocietyStore;
  readonly #events: SocietyEventBus;
  readonly #registry: SocietyRegistry;

  constructor(store: SocietyStore, events: SocietyEventBus, registry: SocietyRegistry) {
    this.#store = store;
    this.#events = events;
    this.#registry = registry;
  }

  #now(): string {
    return new Date().toISOString();
  }

  #headline(raw: string): string {
    const headline = normalizeHeadline(raw);
    if (headline.length === 0) {
      throw new SocietyError("invalid_request", "A notification needs a non-empty headline");
    }
    return headline;
  }

  #insert(fields: NotificationFields): SocietyNotification {
    const notification: SocietyNotification = {
      id: makeId("notification"),
      agent_id: fields.agent_id,
      t3_thread_id: fields.t3_thread_id,
      turn_id: fields.turn_id,
      kind: fields.kind,
      headline: fields.headline,
      created_at: this.#now(),
      dismissed_at: null,
    };
    this.#store.db
      .prepare(
        `INSERT INTO society_notifications
          (id, agent_id, t3_thread_id, turn_id, kind, headline, created_at, dismissed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        notification.id,
        notification.agent_id,
        notification.t3_thread_id,
        notification.turn_id,
        notification.kind,
        notification.headline,
        notification.created_at,
        null,
      );
    this.#events.emit("notification.created", notification);
    return notification;
  }

  #byId(notificationId: string): SocietyNotification | null {
    const row = this.#store.db
      .prepare("SELECT * FROM society_notifications WHERE id = ?")
      .get(notificationId);
    return row === undefined ? null : notificationFromRow(row);
  }

  notifyHuman(
    agentId: string,
    input: { kind: NotifyHumanKind; headline: string; turnId?: string | null | undefined },
  ): SocietyNotification {
    if (!isNotifyHumanKind(input.kind)) {
      throw new SocietyError(
        "invalid_request",
        `Not a notify_human kind: ${JSON.stringify(input.kind)}`,
      );
    }
    const agent = this.#registry.requireAgent(agentId);
    return this.#insert({
      agent_id: agent.id,
      t3_thread_id: agent.t3_thread_id,
      turn_id: input.turnId ?? null,
      kind: input.kind,
      headline: this.#headline(input.headline),
    });
  }

  raiseSystemAttention(input: {
    agentId: string;
    threadId: string;
    kind: "approval" | "error" | "breaker" | "system";
    headline: string;
    turnId?: string | null | undefined;
  }): SocietyNotification {
    if (!(SYSTEM_ATTENTION_KINDS as readonly string[]).includes(input.kind)) {
      throw new SocietyError(
        "invalid_request",
        `Not a system attention kind: ${JSON.stringify(input.kind)}`,
      );
    }
    const agent = this.#registry.getAgent(input.agentId);
    const threadId = input.threadId.trim() || agent?.t3_thread_id || "";
    if (threadId.length === 0) {
      throw new SocietyError("invalid_request", "A system attention needs a thread id");
    }
    return this.#insert({
      agent_id: agent?.id ?? input.agentId,
      t3_thread_id: threadId,
      turn_id: input.turnId ?? null,
      kind: input.kind,
      headline: this.#headline(input.headline),
    });
  }

  dismiss(notificationId: string): SocietyNotification {
    const existing = this.#byId(notificationId);
    if (!existing) {
      throw new SocietyError("not_found", `No notification ${JSON.stringify(notificationId)}`);
    }
    if (existing.dismissed_at !== null) return existing;
    const dismissedAt = this.#now();
    this.#store.db
      .prepare("UPDATE society_notifications SET dismissed_at = ? WHERE id = ?")
      .run(dismissedAt, existing.id);
    const updated: SocietyNotification = { ...existing, dismissed_at: dismissedAt };
    this.#events.emit("notification.dismissed", updated);
    return updated;
  }

  dismissByThread(t3ThreadId: string, kinds?: readonly NotificationKind[]): number {
    if (kinds !== undefined && kinds.length === 0) return 0;
    const params: Array<string | number> = [t3ThreadId];
    let kindClause = "";
    if (kinds !== undefined) {
      kindClause = ` AND kind IN (${kinds.map(() => "?").join(", ")})`;
      params.push(...kinds);
    }
    const rows = this.#store.db
      .prepare(
        `SELECT * FROM society_notifications
         WHERE t3_thread_id = ? AND dismissed_at IS NULL${kindClause}
         ORDER BY created_at ASC, id ASC`,
      )
      .all(...params);
    if (rows.length === 0) return 0;
    const dismissedAt = this.#now();
    const update = this.#store.db.prepare(
      "UPDATE society_notifications SET dismissed_at = ? WHERE id = ?",
    );
    let count = 0;
    for (const row of rows) {
      const notification = notificationFromRow(row);
      update.run(dismissedAt, notification.id);
      this.#events.emit("notification.dismissed", { ...notification, dismissed_at: dismissedAt });
      count += 1;
    }
    return count;
  }

  listActive(): SocietyNotification[] {
    return this.#store.db
      .prepare(
        `SELECT * FROM society_notifications
         WHERE dismissed_at IS NULL
         ORDER BY created_at DESC, id DESC`,
      )
      .all()
      .map(notificationFromRow);
  }

  listForThread(t3ThreadId: string, includeDismissed?: boolean): SocietyNotification[] {
    const dismissedClause = includeDismissed === true ? "" : " AND dismissed_at IS NULL";
    return this.#store.db
      .prepare(
        `SELECT * FROM society_notifications
         WHERE t3_thread_id = ?${dismissedClause}
         ORDER BY created_at DESC, id DESC`,
      )
      .all(t3ThreadId)
      .map(notificationFromRow);
  }
}
