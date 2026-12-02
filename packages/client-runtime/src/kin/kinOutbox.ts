// @effect-diagnostics globalDate:off globalTimers:off globalConsole:off - A promise-based store driven from React, outside an Effect runtime.
import {
  EnvironmentAuthorizationError,
  EnvironmentId,
  KIN_MESSAGE_BODY_MAX_LENGTH,
  KinAttachment,
  KinChatError,
  KinChatId,
  KinMemberId,
  KinMessageRef,
  type KinMessage,
  type KinOrgsListResult,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Atom, type AtomRegistry } from "effect/reactivity";

/** `KinMessagesSendInput.body`'s max length; longer bodies would be refused for good. */
export const KIN_MESSAGE_MAX_LENGTH = KIN_MESSAGE_BODY_MAX_LENGTH;
/** Unsent messages one environment may hold; past it, Send keeps the text in the draft. */
const KIN_OUTBOX_MAX_ENTRIES = 200;
/** A send with no reply by then waits for the next attempt; dedupe makes the resend safe. */
const KIN_SEND_TIMEOUT_MS = 30_000;

/**
 * Sends wait here, keyed by `clientMessageId`, until the host acks them. The host dedupes a
 * repeated `(chat, author, clientMessageId)`, so resending after a lost reply, a reconnect or a
 * restart yields the first message, never a second one.
 */
const KinOutboxRecord = Schema.Struct({
  environmentId: EnvironmentId,
  chatId: KinChatId,
  clientMessageId: Schema.String,
  /** Who the session was when it was written (`identity`); absent from older builds. */
  author: Schema.optional(Schema.NullOr(Schema.String)),
  body: Schema.String,
  /** Uploads the host already holds; the bytes never wait here. */
  attachments: Schema.optional(Schema.Array(KinAttachment)),
  /** The leads the message names, so the right one answers in a group. */
  mentions: Schema.optional(Schema.Array(KinMemberId)),
  /** Doc sections the message points at, with the titles its chip shows until the host answers. */
  refs: Schema.optional(Schema.Array(KinMessageRef)),
  createdAt: Schema.String,
  /** Null while it waits to go out; why the host refused it for good otherwise. */
  error: Schema.NullOr(Schema.String),
  /** A send was tried; the host may hold it even if no reply came, so it can't be taken back. */
  attempted: Schema.optional(Schema.Boolean),
});
export type KinOutboxRecord = typeof KinOutboxRecord.Type;

const recordCodec = Schema.toCodecJson(KinOutboxRecord);
const decodeRecord = Schema.decodeUnknownOption(recordCodec);
const encodeRecord = Schema.encodeSync(recordCodec);
// Entries decode one by one, so one corrupt record never costs the rest.
const decodeFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ version: Schema.Literal(1), entries: Schema.Array(Schema.Unknown) }),
  ),
);

export type KinOutboxEntry = KinOutboxRecord & {
  readonly state: "waiting" | "sending" | "failed" | "sent";
  /** The host's message once acked; shown until the stream carries its own copy. */
  readonly sent: KinMessage | null;
};

export type KinSendOutcome =
  | { readonly _tag: "sent"; readonly message: KinMessage }
  /** Not reachable now, or no answer; the entry waits for the next attempt. */
  | { readonly _tag: "offline" }
  /** Refused for good. Resending the same body can't succeed. */
  | { readonly _tag: "rejected"; readonly message: string };

export interface KinOutboxStorage {
  readonly load: () => Promise<string | null>;
  readonly save: (payload: string) => Promise<void>;
}

export interface KinOutboxOptions {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly storage: KinOutboxStorage;
  readonly send: (record: KinOutboxRecord) => Promise<KinSendOutcome>;
  /**
   * Who the environment's current session is, as `syncIdentity` names them; undefined until the
   * host has said. A record goes out only while its author is that person.
   */
  readonly identity: (environmentId: EnvironmentId) => string | null | undefined;
  readonly makeId: () => string;
  readonly now?: () => Date;
  readonly sendTimeoutMs?: number;
  readonly maxEntries?: number;
  readonly warn?: (message: string, error: unknown) => void;
}

const EMPTY: ReadonlyArray<KinOutboxEntry> = [];
const chatKey = (environmentId: EnvironmentId, chatId: KinChatId) =>
  `${environmentId}\u0000${chatId}`;

const isChatError = Schema.is(KinChatError);
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);

const refusalReasons: Partial<Record<KinChatError["reason"], string>> = {
  not_found: "this chat is gone",
  not_allowed: "you can't post here",
  disabled: "Avalon Flow is turned off on this server",
  invalid_state: "the chat can't take it",
  limit: "over the limit",
};

/**
 * Only a typed refusal, Kin turned off included, fails the bubble. A Kin outage, a dropped
 * connection, a lost or undecodable reply all wait and resend under the same id.
 */
export function classifyKinSendFailure(error: unknown): KinSendOutcome {
  if (isAuthorizationError(error)) return { _tag: "rejected", message: "not allowed here" };
  if (!isChatError(error) || error.reason === "unavailable") return { _tag: "offline" };
  // The host says which file and why; an upload it no longer holds can't be sent again.
  if (error.reason === "invalid_state" && error.message.startsWith("Attachment"))
    return { _tag: "rejected", message: "an attachment is no longer available" };
  return { _tag: "rejected", message: refusalReasons[error.reason] ?? error.message };
}

const TIMED_OUT: KinSendOutcome = { _tag: "offline" };

/**
 * Whether the author may still edit or delete an unsent message: one never handed to the host,
 * or one the host refused. A tried send that got no answer may already be posted.
 */
export const kinOutboxRetractable = (entry: KinOutboxEntry): boolean =>
  entry.state === "failed" || (entry.state === "waiting" && entry.attempted !== true);

/** Unsent this long, a waiting message stops waiting quietly: it may never go from this page. */
export const KIN_OUTBOX_STUCK_MS = 3 * 60_000;

export const KIN_OUTBOX_STATUS = {
  sending: "Sending…",
  waiting: "Waiting for connection",
  stuck: "Not sent yet",
  copy: "Copy",
  copied: "Copied",
} as const;

export type KinPendingStatus =
  | { readonly kind: "failed"; readonly text: string }
  /** `stuckInMs`: when a queued one turns into `stuck`, for one repaint then. */
  | { readonly kind: "sending"; readonly text: string; readonly stuckInMs?: number }
  | { readonly kind: "waiting"; readonly text: string; readonly stuckInMs: number }
  /** Offer Copy and Try again: the address it was written at may never reach the host again. */
  | { readonly kind: "stuck"; readonly text: string };

/** What an unsent message's line says, on web and phone, at `now`. */
export function kinPendingStatus(
  entry: KinOutboxEntry,
  connected: boolean,
  now: number,
): KinPendingStatus {
  if (entry.state === "failed")
    return { kind: "failed", text: `Not sent: ${entry.error ?? "refused"}` };
  if (entry.state === "sending") return { kind: "sending", text: KIN_OUTBOX_STATUS.sending };
  const written = Date.parse(entry.createdAt);
  const stuckInMs = Number.isNaN(written) ? 0 : written + KIN_OUTBOX_STUCK_MS - now;
  if (stuckInMs <= 0) return { kind: "stuck", text: KIN_OUTBOX_STATUS.stuck };
  return connected
    ? { kind: "sending", text: KIN_OUTBOX_STATUS.sending, stuckInMs }
    : { kind: "waiting", text: KIN_OUTBOX_STATUS.waiting, stuckInMs };
}

export function createKinOutbox(options: KinOutboxOptions) {
  const now = options.now ?? (() => new Date());
  const warn = options.warn ?? ((message, error) => console.warn(message, error));
  const sendTimeoutMs = options.sendTimeoutMs ?? KIN_SEND_TIMEOUT_MS;
  const maxEntries = options.maxEntries ?? KIN_OUTBOX_MAX_ENTRIES;
  // One atom per chat, so a send repaints only that chat's feed.
  const chatAtom = Atom.family((_key: string) =>
    Atom.make<ReadonlyArray<KinOutboxEntry>>(EMPTY).pipe(
      Atom.keepAlive,
      Atom.withLabel("kin:outbox:chat"),
    ),
  );
  // The cap counts unsent messages per environment, so the composer can disable Send before a try.
  const fullAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make(false).pipe(Atom.keepAlive, Atom.withLabel("kin:outbox:full")),
  );
  const waitingAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make(false).pipe(Atom.keepAlive, Atom.withLabel("kin:outbox:waiting")),
  );
  const entries = new Map<string, KinOutboxEntry>();
  // Another instance (a second tab) saves to the same storage: what it holds is kept on save,
  // unless this one ever held that entry, or dropped its environment or person after it was written.
  const held = new Set<string>();
  const dropped = new Map<
    EnvironmentId,
    { readonly at: number; readonly keeps: string | null | undefined }
  >();
  const delivering = new Set<EnvironmentId>();
  const deliverAgain = new Set<EnvironmentId>();
  let loaded: Promise<void> | null = null;
  let writes: Promise<void> = Promise.resolve();

  const unsentIn = (environmentId: EnvironmentId) => {
    let unsent = 0;
    for (const entry of entries.values()) {
      if (entry.environmentId === environmentId && entry.state !== "sent") unsent++;
    }
    return unsent;
  };

  const publish = (environmentId: EnvironmentId, chatId: KinChatId) => {
    const forChat = [...entries.values()].filter(
      (entry) => entry.environmentId === environmentId && entry.chatId === chatId,
    );
    options.registry.set(
      chatAtom(chatKey(environmentId, chatId)),
      forChat.length ? forChat : EMPTY,
    );
    options.registry.set(fullAtom(environmentId), unsentIn(environmentId) >= maxEntries);
    options.registry.set(
      waitingAtom(environmentId),
      [...entries.values()].some(
        (entry) => entry.environmentId === environmentId && entry.state === "waiting",
      ),
    );
  };

  const set = (entry: KinOutboxEntry) => {
    held.add(entry.clientMessageId);
    entries.set(entry.clientMessageId, entry);
    publish(entry.environmentId, entry.chatId);
  };

  const remove = (entry: KinOutboxEntry) => {
    entries.delete(entry.clientMessageId);
    publish(entry.environmentId, entry.chatId);
  };

  const othersIn = async (): Promise<ReadonlyArray<unknown>> => {
    const payload = await options.storage.load().catch(() => null);
    if (payload === null) return [];
    const file = decodeFile(payload);
    if (file._tag === "None") return [];
    return file.value.entries.filter((raw) => {
      const record = decodeRecord(raw);
      if (record._tag === "None" || held.has(record.value.clientMessageId)) return false;
      const drop = dropped.get(record.value.environmentId);
      return (
        drop === undefined ||
        Date.parse(record.value.createdAt) > drop.at ||
        (drop.keeps !== undefined && record.value.author === drop.keeps)
      );
    });
  };

  // Acked entries stay in memory only: the host holds them, so a restart must not resend them.
  const persist = (): Promise<void> => {
    const save = async () => {
      const others = await othersIn();
      const records = [...entries.values()]
        .filter((entry) => entry.state !== "sent")
        .map(({ state: _state, sent: _sent, ...record }) => encodeRecord(record));
      await options.storage.save(JSON.stringify({ version: 1, entries: [...others, ...records] }));
    };
    writes = writes.then(save, save);
    return writes.catch((error) => warn("[kin-outbox] save failed", error));
  };

  const load = (): Promise<void> =>
    (loaded ??= options.storage
      .load()
      .then((payload) => {
        if (payload === null) return;
        const file = decodeFile(payload);
        if (file._tag === "None") {
          warn("[kin-outbox] unreadable outbox file, starting empty", payload.length);
          return;
        }
        let corrupt = 0;
        for (const raw of file.value.entries) {
          const record = decodeRecord(raw);
          if (record._tag === "None") {
            corrupt++;
            continue;
          }
          if (entries.has(record.value.clientMessageId)) continue;
          // A send cut off by the restart goes out again under the same id.
          const state = record.value.error === null ? "waiting" : "failed";
          // Older builds never wrote `attempted`, even mid-send: take it as tried, so posted stays.
          const attempted = record.value.attempted ?? true;
          set({ ...record.value, attempted, state, sent: null });
        }
        if (corrupt > 0) warn("[kin-outbox] skipped corrupt entries", corrupt);
      })
      .catch((error) => warn("[kin-outbox] load failed", error)));

  const sendWithTimeout = (entry: KinOutboxEntry): Promise<KinSendOutcome> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<KinSendOutcome>((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), sendTimeoutMs);
    });
    const sent = options
      .send(entry)
      .catch(classifyKinSendFailure)
      .finally(() => clearTimeout(timer));
    return Promise.race([sent, timeout]);
  };

  const sendable = (entry: KinOutboxEntry) =>
    entry.state === "waiting" &&
    entry.author !== undefined &&
    entry.author === options.identity(entry.environmentId);

  const deliverOne = async (entry: KinOutboxEntry): Promise<"next" | "stop"> => {
    set({ ...entry, state: "sending", attempted: true });
    // On disk before the host can see it, so a restart never offers to delete a posted message.
    if (entry.attempted !== true) await persist();
    const outcome = await sendWithTimeout(entry);
    const current = entries.get(entry.clientMessageId);
    // Discarded while in flight, or a duplicate ack for an entry that already settled.
    if (current === undefined || current.state === "sent") return "next";
    switch (outcome._tag) {
      case "sent":
        set({ ...current, state: "sent", error: null, sent: outcome.message });
        await persist();
        return "next";
      case "offline":
        set({ ...current, state: "waiting" });
        return "stop";
      case "rejected":
        set({ ...current, state: "failed", error: outcome.message });
        await persist();
        return "next";
    }
  };

  /** Sends everything waiting for one environment, oldest first, one at a time. */
  const deliver = async (environmentId: EnvironmentId): Promise<void> => {
    await load();
    if (delivering.has(environmentId)) {
      deliverAgain.add(environmentId);
      return;
    }
    delivering.add(environmentId);
    try {
      do {
        deliverAgain.delete(environmentId);
        for (;;) {
          const next = [...entries.values()].find(
            (entry) => entry.environmentId === environmentId && sendable(entry),
          );
          if (next === undefined || (await deliverOne(next)) === "stop") break;
        }
      } while (deliverAgain.has(environmentId));
    } finally {
      delivering.delete(environmentId);
    }
  };

  const enqueue = async (input: {
    readonly environmentId: EnvironmentId;
    readonly chatId: KinChatId;
    readonly body: string;
    readonly attachments?: ReadonlyArray<KinAttachment>;
    readonly mentions?: ReadonlyArray<KinMemberId>;
    readonly refs?: ReadonlyArray<KinMessageRef>;
    /** Starts its `clientMessageId`, such as `KIN_SET_UP_MESSAGE_PREFIX` for the host to know it. */
    readonly idPrefix?: string;
  }): Promise<
    | { readonly _tag: "queued"; readonly entry: KinOutboxEntry }
    | { readonly _tag: "full" }
    | { readonly _tag: "too_long" }
  > => {
    if (input.body.length > KIN_MESSAGE_MAX_LENGTH) return { _tag: "too_long" };
    await load();
    if (unsentIn(input.environmentId) >= maxEntries) return { _tag: "full" };
    const author = options.identity(input.environmentId);
    const entry: KinOutboxEntry = {
      environmentId: input.environmentId,
      chatId: input.chatId,
      clientMessageId: `${input.idPrefix ?? ""}${options.makeId()}`,
      ...(author === undefined ? {} : { author }),
      body: input.body,
      ...(input.attachments === undefined || input.attachments.length === 0
        ? {}
        : { attachments: input.attachments }),
      ...(input.mentions === undefined || input.mentions.length === 0
        ? {}
        : { mentions: input.mentions }),
      ...(input.refs === undefined || input.refs.length === 0 ? {} : { refs: input.refs }),
      createdAt: now().toISOString(),
      error: null,
      attempted: false,
      state: "waiting",
      sent: null,
    };
    set(entry);
    await persist();
    return { _tag: "queued", entry };
  };

  /** Drops an unsent message for good; the same id is never sent again. Returns its body. */
  const discard = async (clientMessageId: string): Promise<string | null> => {
    const entry = entries.get(clientMessageId);
    if (entry === undefined || !kinOutboxRetractable(entry)) return null;
    remove(entry);
    await persist();
    return entry.body;
  };

  /** Forgets entries the chat's stream carries, acked or not, by `clientMessageId`. */
  const forgetEchoed = (clientMessageIds: ReadonlySet<string>) => {
    let unsent = false;
    for (const entry of entries.values()) {
      if (!clientMessageIds.has(entry.clientMessageId)) continue;
      unsent ||= entry.state !== "sent";
      remove(entry);
    }
    if (unsent) void persist();
  };

  /** The environment was removed from this device; its unsent messages go with it. */
  const clearEnvironment = async (environmentId: EnvironmentId): Promise<void> => {
    await load();
    for (const entry of entries.values()) {
      if (entry.environmentId === environmentId) remove(entry);
    }
    dropped.set(environmentId, { at: now().getTime(), keeps: undefined });
    await persist();
  };

  /**
   * The host said who this session is. When that person `changed` since this device last knew,
   * what is not provably theirs goes unsent; otherwise an entry with no author was this person's.
   */
  const syncIdentity = async (
    environmentId: EnvironmentId,
    identity: string | null,
    changed: boolean,
  ): Promise<void> => {
    await load();
    // What another instance saved under the person before goes too.
    if (changed) dropped.set(environmentId, { at: now().getTime(), keeps: identity });
    let touched = changed;
    for (const entry of entries.values()) {
      if (entry.environmentId !== environmentId || entry.author === identity) continue;
      if (changed) remove(entry);
      else if (entry.author === undefined) set({ ...entry, author: identity });
      else continue;
      touched = true;
    }
    if (touched) await persist();
  };

  const waitingEnvironments = (): ReadonlySet<EnvironmentId> =>
    new Set([...entries.values()].filter(sendable).map((entry) => entry.environmentId));

  /** Delivers what waits for each connected environment; true while one still has sends left. */
  const deliverConnected = async (
    connected: () => ReadonlySet<EnvironmentId>,
  ): Promise<boolean> => {
    await load();
    const before = connected();
    await Promise.all([...waitingEnvironments()].filter((id) => before.has(id)).map(deliver));
    const after = connected();
    return [...waitingEnvironments()].some((id) => after.has(id));
  };

  return {
    load,
    enqueue,
    deliver,
    deliverConnected,
    discard,
    forgetEchoed,
    clearEnvironment,
    syncIdentity,
    chatAtom: (environmentId: EnvironmentId, chatId: KinChatId) =>
      chatAtom(chatKey(environmentId, chatId)),
    /** True while the environment holds as many unsent messages as the outbox takes. */
    fullAtom,
    /** True while the environment holds a message waiting to go out, whoever wrote it. */
    waitingAtom,
    /** Resolves once every queued save has reached storage. */
    flushWrites: () => writes.catch(() => undefined),
  };
}

export type KinOutbox = ReturnType<typeof createKinOutbox>;

/** Who a directory answer says this session is, for `identity`; undefined before one. */
export const kinOutboxIdentity = (orgs: KinOrgsListResult | null): string | null | undefined =>
  orgs === null ? undefined : (orgs.me[0]?.personId ?? null);

/**
 * Splits a chat's outbox for the feed: acked messages join the stream's (its copy wins once it
 * arrives) and the rest render as pending bubbles after the last message. `echoed` lists the
 * `clientMessageId`s the stream already carries, even for a send whose reply never came back,
 * so the outbox can forget them and the author sees one bubble.
 */
export function splitKinOutbox(
  outbox: ReadonlyArray<KinOutboxEntry>,
  streamed: ReadonlyArray<KinMessage>,
): {
  readonly acked: ReadonlyArray<KinMessage>;
  readonly pending: ReadonlyArray<KinOutboxEntry>;
  readonly echoed: ReadonlyArray<string>;
} {
  if (outbox.length === 0) return { acked: [], pending: EMPTY, echoed: [] };
  // The host returns `clientMessageId` only to the message's author, which is who holds the outbox.
  const known = new Set(streamed.map((message) => message.clientMessageId));
  const acked: KinMessage[] = [];
  const pending: KinOutboxEntry[] = [];
  const echoed: string[] = [];
  for (const entry of outbox) {
    if (known.has(entry.clientMessageId)) echoed.push(entry.clientMessageId);
    else if (entry.sent === null) pending.push(entry);
    else acked.push(entry.sent);
  }
  return { acked, pending, echoed };
}

/** What the composer says when a message can't go yet. */
export const KIN_COMPOSER_COPY = {
  tooLong: (length: string, max: string) => `Too long to send: ${length} of ${max} characters.`,
  tooMany: "Too many unsent messages. Wait for them to go out.",
  agentsYouCanAsk: "Agents you can ask",
} as const;
