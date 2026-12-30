import type { T3Bridge } from "../bridge.ts";
import {
  type BreakerConfig,
  type BreakerMode,
  type MessageDelivery,
  type MessageState,
  type SocietyAgent,
  type SocietyMessage,
  makeId,
  renderMessages,
} from "../protocol/index.ts";
import { SocietyError } from "./errors.ts";
import type { SocietyEventBus } from "./events.ts";
import type { NotificationManager } from "./notifications.ts";
import type { SocietyRegistry } from "./registry.ts";
import type { SocietyStore } from "./store.ts";

/** Used when nothing is stored in `society_kv["breaker_config"]`. */
export const DEFAULT_BREAKER_CONFIG: BreakerConfig = {
  mode: "hold",
  maxMessages: 20,
  windowMs: 5 * 60_000,
};

const BREAKER_CONFIG_KEY = "breaker_config";
const BREAKER_MODES: readonly BreakerMode[] = ["hold", "notify", "off"];

export interface SendMessageInput {
  readonly to: string;
  readonly body: string;
  readonly reply_to?: string | null | undefined;
  readonly delivery?: MessageDelivery | undefined;
}

export interface ListMessagesFilter {
  readonly agentId?: string | undefined;
  readonly state?: MessageState | undefined;
  readonly limit?: number | undefined;
}

const iso = (ms: number): string => new Date(ms).toISOString();

const nullableString = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

const MESSAGE_STATES: readonly MessageState[] = [
  "queued",
  "sending",
  "delivered",
  "held",
  "failed",
  "cancelled",
];

function asMessageState(value: unknown): MessageState {
  const state = String(value ?? "queued");
  return (MESSAGE_STATES as readonly string[]).includes(state) ? (state as MessageState) : "failed";
}

function asDelivery(value: unknown): MessageDelivery {
  return String(value ?? "steer") === "queue" ? "queue" : "steer";
}

function mapMessageRow(row: Record<string, unknown>): SocietyMessage {
  return {
    id: String(row.id ?? ""),
    from: String(row.from_participant ?? ""),
    to: String(row.to_participant ?? ""),
    body: String(row.body ?? ""),
    reply_to: nullableString(row.reply_to),
    state: asMessageState(row.state),
    delivery: asDelivery(row.delivery),
    created_at: String(row.created_at ?? ""),
    delivered_at: nullableString(row.delivered_at),
  };
}

function sanitizeBreakerConfig(input: Partial<BreakerConfig> | null | undefined): BreakerConfig {
  const mode = input?.mode;
  const maxMessages = input?.maxMessages;
  const windowMs = input?.windowMs;
  return {
    mode:
      typeof mode === "string" && (BREAKER_MODES as readonly string[]).includes(mode)
        ? (mode as BreakerMode)
        : DEFAULT_BREAKER_CONFIG.mode,
    maxMessages:
      typeof maxMessages === "number" && Number.isFinite(maxMessages) && maxMessages > 0
        ? Math.trunc(maxMessages)
        : DEFAULT_BREAKER_CONFIG.maxMessages,
    windowMs:
      typeof windowMs === "number" && Number.isFinite(windowMs) && windowMs > 0
        ? Math.trunc(windowMs)
        : DEFAULT_BREAKER_CONFIG.windowMs,
  };
}

const MESSAGE_COLUMNS =
  "id, from_participant, to_participant, body, reply_to, state, delivery, created_at, delivered_at";

/**
 * The society's one mailbox: agent-to-agent messages, their delivery state, and the runaway
 * breaker. `send` is agent-to-agent only (`human` is reached with `notify_human`, `system` only
 * ever sends); delivery goes through {@link T3Bridge.sendTurn} as a `<base-layer-messages>`
 * envelope carrying the sender, id and reply link.
 */
export class SocietyMailbox {
  readonly #store: SocietyStore;
  readonly #bridge: T3Bridge;
  readonly #events: SocietyEventBus;
  readonly #registry: SocietyRegistry;
  readonly #notifications: NotificationManager;
  readonly #clock: () => number;
  /** When each unordered pair was last reported to the user, so a tripped breaker tells them once per window. */
  readonly #breakerNotified = new Map<string, number>();

  constructor(
    store: SocietyStore,
    bridge: T3Bridge,
    events: SocietyEventBus,
    registry: SocietyRegistry,
    notifications: NotificationManager,
    clock: () => number = Date.now,
  ) {
    this.#store = store;
    this.#bridge = bridge;
    this.#events = events;
    this.#registry = registry;
    this.#notifications = notifications;
    this.#clock = clock;
  }

  /** The breaker config: `society_kv["breaker_config"]` merged over the defaults. */
  getBreakerConfig(): BreakerConfig {
    const stored = this.#store.getKvJson<Partial<BreakerConfig>>(BREAKER_CONFIG_KEY);
    return sanitizeBreakerConfig(stored);
  }

  setBreakerConfig(patch: Partial<BreakerConfig>): BreakerConfig {
    const current = this.getBreakerConfig();
    const next = sanitizeBreakerConfig({
      mode: patch.mode ?? current.mode,
      maxMessages: patch.maxMessages ?? current.maxMessages,
      windowMs: patch.windowMs ?? current.windowMs,
    });
    this.#store.setKvJson(BREAKER_CONFIG_KEY, next, iso(this.#clock()));
    return next;
  }

  get(messageId: string): SocietyMessage | null {
    const row = this.#store.db
      .prepare(`SELECT ${MESSAGE_COLUMNS} FROM society_messages WHERE id = ?`)
      .get(messageId);
    return row ? mapMessageRow(row) : null;
  }

  require(messageId: string): SocietyMessage {
    const message = this.get(messageId);
    if (!message) throw new SocietyError("not_found", `No message ${messageId}`);
    return message;
  }

  listHeld(): SocietyMessage[] {
    const rows = this.#store.db
      .prepare(`SELECT ${MESSAGE_COLUMNS} FROM society_messages WHERE state = 'held' ORDER BY id`)
      .all();
    return rows.map((row) => mapMessageRow(row));
  }

  listMessages(filter: ListMessagesFilter = {}): SocietyMessage[] {
    const where: string[] = [];
    const params: string[] = [];
    if (filter.agentId !== undefined) {
      const agent = this.#registry.getAgent(filter.agentId);
      const ref = agent?.address ?? filter.agentId;
      where.push("(from_participant = ? OR to_participant = ?)");
      params.push(ref, ref);
    }
    if (filter.state !== undefined) {
      where.push("state = ?");
      params.push(filter.state);
    }
    const rawLimit = filter.limit ?? 100;
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(1, Math.trunc(rawLimit)), 1000)
      : 100;
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const rows = this.#store.db
      .prepare(
        `SELECT ${MESSAGE_COLUMNS} FROM society_messages ${clause} ORDER BY id DESC LIMIT ${limit}`,
      )
      .all(...params);
    return rows.map((row) => mapMessageRow(row));
  }

  /**
   * Sends an agent-to-agent message: validates, persists, checks the runaway breaker, and delivers
   * a `<base-layer-messages>` envelope into the recipient's thread (notifying sender on failure).
   */
  async send(fromAgentId: string, input: SendMessageInput): Promise<SocietyMessage> {
    const toRaw = input.to.trim();
    const toLower = toRaw.toLowerCase();
    if (toLower === "human") {
      throw new SocietyError(
        "invalid_request",
        "send is agent-to-agent only. Write your response once as your normal chat reply and call notify_human({ kind, headline }) to alert the user.",
      );
    }
    if (toLower === "system") {
      throw new SocietyError("invalid_request", "`system` does not receive messages.");
    }
    if (input.body.trim().length === 0) {
      throw new SocietyError("invalid_request", "The message body is empty.");
    }
    const replyTo = input.reply_to ?? null;
    if (replyTo !== null && this.get(replyTo) === null) {
      throw new SocietyError("invalid_request", `reply_to: no message ${replyTo}`);
    }

    const sender = this.#registry.requireAgent(fromAgentId);
    const recipient = this.#registry.getAgent(toRaw);
    if (!recipient) {
      throw new SocietyError("not_found", `No agent ${toRaw}`);
    }
    if (recipient.settled) {
      throw new SocietyError(
        "conflict",
        `${recipient.address} is settled and cannot receive messages.`,
      );
    }

    const nowMs = this.#clock();
    const message = this.#insertMessage({
      from: sender.address,
      to: recipient.address,
      body: input.body,
      reply_to: replyTo,
      delivery: input.delivery ?? "steer",
      created_at: iso(nowMs),
    });
    this.#events.emit("message.created", message);

    if (this.#applyBreaker(message, sender, recipient, nowMs)) {
      return this.require(message.id);
    }
    return this.#deliver(message, sender.t3_thread_id);
  }

  /**
   * A message the society itself writes (idle notices, failure reports, breaker alerts). Sent as
   * `from="system"`, never breaker-checked, and never throws for a missing or settled recipient:
   * the row is persisted as `failed` and returned.
   */
  async sendSystem(
    toAgentId: string,
    body: string,
    replyTo?: string | null,
  ): Promise<SocietyMessage> {
    if (body.trim().length === 0) {
      throw new SocietyError("invalid_request", "The message body is empty.");
    }
    const replyToId = replyTo ?? null;
    if (replyToId !== null && this.get(replyToId) === null) {
      throw new SocietyError("invalid_request", `reply_to: no message ${replyToId}`);
    }
    const recipient = this.#registry.getAgent(toAgentId);
    const message = this.#insertMessage({
      from: "system",
      to: recipient?.address ?? toAgentId,
      body,
      reply_to: replyToId,
      delivery: "steer",
      created_at: iso(this.#clock()),
    });
    this.#events.emit("message.created", message);
    if (!recipient || recipient.settled) {
      return this.#transition(message.id, "failed");
    }
    return this.#deliver(message, null);
  }

  /** Deliver a message the breaker held. Bypasses the breaker: the user asked for it. */
  async releaseHeld(messageId: string): Promise<SocietyMessage> {
    const message = this.require(messageId);
    if (message.state !== "held") {
      throw new SocietyError("conflict", `Message ${messageId} is ${message.state}, not held`);
    }
    this.#transition(messageId, "queued");
    const sender = this.#registry.getAgent(message.from);
    return this.#deliver(this.require(messageId), sender?.t3_thread_id ?? null);
  }

  /** Drop a message the breaker held; it is never delivered. */
  cancelHeld(messageId: string): SocietyMessage {
    const message = this.require(messageId);
    if (message.state !== "held") {
      throw new SocietyError("conflict", `Message ${messageId} is ${message.state}, not held`);
    }
    return this.#transition(messageId, "cancelled");
  }

  #insertMessage(input: {
    readonly from: string;
    readonly to: string;
    readonly body: string;
    readonly reply_to: string | null;
    readonly delivery: MessageDelivery;
    readonly created_at: string;
  }): SocietyMessage {
    const message: SocietyMessage = {
      id: makeId("message"),
      from: input.from,
      to: input.to,
      body: input.body,
      reply_to: input.reply_to,
      state: "queued",
      delivery: input.delivery,
      created_at: input.created_at,
      delivered_at: null,
    };
    this.#store.db
      .prepare(
        `INSERT INTO society_messages
           (id, from_participant, to_participant, body, reply_to, state, delivery, created_at, delivered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        message.id,
        message.from,
        message.to,
        message.body,
        message.reply_to,
        message.state,
        message.delivery,
        message.created_at,
        message.delivered_at,
      );
    return message;
  }

  #transition(messageId: string, state: MessageState, deliveredAt?: string | null): SocietyMessage {
    const current = this.require(messageId);
    const next: SocietyMessage = {
      ...current,
      state,
      delivered_at: deliveredAt !== undefined ? deliveredAt : current.delivered_at,
    };
    this.#store.db
      .prepare("UPDATE society_messages SET state = ?, delivered_at = ? WHERE id = ?")
      .run(next.state, next.delivered_at, next.id);
    this.#events.emit("message.updated", next);
    return next;
  }

  /**
   * The runaway breaker: when a pair has exchanged at least `maxMessages` in `windowMs`, tell
   * the user once per window, and in `hold` mode hold this message instead of delivering it.
   * Returns true when the message was held.
   */
  #applyBreaker(
    message: SocietyMessage,
    sender: SocietyAgent,
    recipient: SocietyAgent,
    nowMs: number,
  ): boolean {
    const config = this.getBreakerConfig();
    if (config.mode === "off") return false;

    const since = iso(nowMs - config.windowMs);
    const counted = this.#store.db
      .prepare(
        `SELECT COUNT(*) AS n FROM society_messages
         WHERE ((from_participant = ? AND to_participant = ?)
             OR (from_participant = ? AND to_participant = ?))
           AND created_at >= ? AND id != ?`,
      )
      .get(sender.address, recipient.address, recipient.address, sender.address, since, message.id);
    const exchanged = Number(counted?.n ?? 0);
    if (exchanged < config.maxMessages) return false;

    const pair = [sender.id, recipient.id].sort().join("|");
    const lastNotified = this.#breakerNotified.get(pair);
    if (lastNotified === undefined || nowMs - lastNotified >= config.windowMs) {
      this.#breakerNotified.set(pair, nowMs);
      const minutes = Math.max(1, Math.round(config.windowMs / 60_000));
      const held = config.mode === "hold";
      const headline = held
        ? `Runaway breaker: ${sender.address} and ${recipient.address} exchanged more than ${config.maxMessages} messages in ${minutes} minutes. Further messages between them are held, starting with ${message.id}.`
        : `Runaway breaker (notify only): ${sender.address} and ${recipient.address} exchanged more than ${config.maxMessages} messages in ${minutes} minutes. Their messages are still being delivered.`;
      this.#notifications.raiseSystemAttention({
        agentId: sender.id,
        threadId: sender.t3_thread_id,
        kind: "breaker",
        headline,
      });
    }

    if (config.mode !== "hold") return false;
    this.#transition(message.id, "held");
    return true;
  }

  /** Render the envelope, hand it to T3, and record the outcome. */
  async #deliver(message: SocietyMessage, senderThreadId: string | null): Promise<SocietyMessage> {
    const recipient = this.#registry.getAgent(message.to);
    if (!recipient) {
      return this.#fail(message, "the recipient does not exist");
    }
    if (recipient.settled) {
      return this.#fail(message, `${recipient.address} is settled`);
    }

    this.#transition(message.id, "sending");
    const rendered = renderMessages([
      {
        id: message.id,
        from: message.from,
        sent: message.created_at,
        body: message.body,
        ...(message.reply_to !== null ? { reply_to: message.reply_to } : {}),
      },
    ]);
    try {
      await this.#bridge.sendTurn({
        threadId: recipient.t3_thread_id,
        text: rendered,
        delivery: message.delivery,
        ...(senderThreadId !== null ? { senderThreadId } : {}),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return this.#fail(message, reason);
    }
    return this.#transition(message.id, "delivered", iso(this.#clock()));
  }

  /**
   * Fail loudly: the message becomes `failed` and, unless it came from `system` (which never
   * gets a notice, so a failed notice cannot recurse), its sender hears why from `system`.
   */
  async #fail(message: SocietyMessage, reason: string): Promise<SocietyMessage> {
    const failed = this.#transition(message.id, "failed");
    if (message.from !== "system" && message.from !== "human") {
      const sender = this.#registry.getAgent(message.from);
      const target = sender?.id ?? message.from;
      try {
        await this.sendSystem(
          target,
          `Your message ${message.id} to ${message.to} could not be delivered: ${reason}.`,
          message.id,
        );
      } catch {
        // A broken notice must never mask the delivery failure it was reporting.
      }
    }
    return failed;
  }
}
