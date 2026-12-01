// @effect-diagnostics globalConsole:off - A promise-based store driven from React, outside an Effect runtime.
import * as Schema from "effect/Schema";
import { Atom, type AtomRegistry } from "effect/reactivity";

import {
  KIN_WAITING_EMPTY,
  kinWaitingCount,
  kinWaitingRows,
  type KinHeldReason,
  type KinWaitingItem,
  type KinWaitingState,
} from "./kinWaiting.ts";

/**
 * Where this device keeps a chat's messages that wait for the agent's reply: one payload in the
 * app's own storage (the browser's local storage, a file in the phone's app documents). Never the
 * host, a URL, a log or a report.
 */
export interface KinWaitingStorage {
  readonly load: () => Promise<string | null>;
  readonly save: (payload: string) => Promise<void>;
  /**
   * Runs `work` alone among every window sharing this storage (a browser's tabs). A single-window
   * app leaves it out.
   */
  readonly exclusive?: <T>(work: () => Promise<T>) => Promise<T>;
  /** Hears another window write the payload; returns how to stop. */
  readonly onOtherWrite?: (changed: () => void) => () => void;
  /**
   * Which windows are open (a browser's Web Locks): each holds its session for its life, so a
   * message another open window set to wait reads as waiting there. Without it, another window's
   * new waiting message isn't shown, and one from before this window loaded reads as held.
   */
  readonly liveness?: {
    readonly hold: (session: string) => void;
    readonly alive: () => Promise<ReadonlySet<string>>;
    /** Resolves once that session's window has closed or crashed. */
    readonly whenGone: (session: string) => Promise<void>;
  };
}

/**
 * Taking a message to send, edit or remove: "won" is this window's alone; "lost" means another
 * window has it or it is gone; "failed" means storage couldn't record the claim.
 */
export type KinWaitingClaim = "won" | "lost" | "failed";

/** Whose chat on which host: one person's waiting messages are never another's. */
export interface KinWaitingChatKey {
  readonly environmentId: string;
  readonly personId: string;
  readonly chatId: string;
}

const HELD_REASONS = [
  "stopped",
  "closed",
  "offline",
  "noReply",
  "unfinished",
  "offscreen",
  "away",
  "earlierFailed",
  "sendFailed",
  "notSaved",
  "sendUnknown",
] as const satisfies ReadonlyArray<KinHeldReason>;

const Record_ = Schema.Struct({
  environmentId: Schema.String,
  personId: Schema.String,
  chatId: Schema.String,
  id: Schema.String,
  body: Schema.String,
  createdAt: Schema.String,
  session: Schema.String,
  // Round one's "left the chat" reads as away.
  held: Schema.NullOr(Schema.Literals([...HELD_REASONS, "left"])),
  error: Schema.NullOr(Schema.String),
  /** The session sending it right now; no other window may send or change it. */
  claimedBy: Schema.optional(Schema.String),
});
type WaitingRecord = typeof Record_.Type;
const decodeRecord = Schema.decodeUnknownOption(Record_);
const decodeFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ version: Schema.Literal(1), records: Schema.Array(Schema.Unknown) }),
  ),
);

const keyOf = (key: KinWaitingChatKey) =>
  `${key.environmentId}\u0000${key.personId}\u0000${key.chatId}`;

const toItem = ({
  environmentId: _e,
  personId: _p,
  chatId: _c,
  claimedBy: _claimed,
  held,
  ...item
}: WaitingRecord): KinWaitingItem => ({ ...item, held: held === "left" ? "away" : held });

/** A change to the stored records, applied to what storage holds when it is written. */
type Op =
  | { readonly kind: "add"; readonly record: WaitingRecord }
  | { readonly kind: "update"; readonly record: WaitingRecord }
  | { readonly kind: "remove"; readonly id: string }
  | { readonly kind: "drop"; readonly matches: (record: WaitingRecord) => boolean };

export function createKinWaiting(options: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly storage: KinWaitingStorage;
  /** This app session: a message set to wait in another one reads as held. */
  readonly session: string;
  readonly makeId: () => string;
  readonly warn?: (message: string, error: unknown) => void;
}) {
  const { session, storage } = options;
  const warn = options.warn ?? ((message, error) => console.warn(message, error));
  const exclusive = storage.exclusive ?? (<T>(work: () => Promise<T>) => work());
  const chatAtom = Atom.family((_key: string) =>
    Atom.make<KinWaitingState>(KIN_WAITING_EMPTY).pipe(
      Atom.keepAlive,
      Atom.withLabel("kin:waiting:chat"),
    ),
  );
  // What a Chats list row says in place of its preview: "2 waiting" or "2 held". The row knows
  // the host and chat; one person per host keeps messages here (see `keepPerson`).
  const countAtom = Atom.family((_rowKey: string) =>
    Atom.make<string | null>(null).pipe(Atom.keepAlive, Atom.withLabel("kin:waiting:count")),
  );
  const rowKeyOf = (key: { readonly environmentId: string; readonly chatId: string }) =>
    `${key.environmentId}\u0000${key.chatId}`;
  const chats = new Map<string, { readonly key: KinWaitingChatKey; state: KinWaitingState }>();
  const listeners = new Set<() => void>();
  // Taken out to send: storage keeps them, claimed, until the send settles.
  const sending = new Set<string>();
  // Settles storage refused: read as done here, and written by the next save that succeeds.
  const owed = new Map<string, Op>();
  let loaded: Promise<void> | null = null;
  let writes: Promise<unknown> = Promise.resolve();
  // This window's one line of actions on waiting messages: each starts once the last has ended.
  let actions: Promise<unknown> = Promise.resolve();
  const line = <T>(action: () => Promise<T> | T): Promise<T> => {
    const next = actions.then(action, action);
    actions = next.catch((error) => warn("[kin-waiting] action failed", error));
    return next;
  };

  const readFile = async (): Promise<Array<WaitingRecord>> => {
    const payload = await storage.load().catch(() => null);
    if (payload === null) return [];
    const file = decodeFile(payload);
    if (file._tag === "None") return [];
    return file.value.records.flatMap((raw) => {
      const record = decodeRecord(raw);
      return record._tag === "Some" ? [record.value] : [];
    });
  };
  const writeFile = (records: ReadonlyArray<WaitingRecord>) =>
    storage.save(JSON.stringify({ version: 1, records }));

  const { liveness } = storage;
  // Without liveness: the sessions in storage when this window first read it are closed ones.
  let closedBefore: ReadonlySet<string> | null = null;
  const followed = new Set<string>();

  const openTest = async (records: ReadonlyArray<WaitingRecord>) => {
    if (liveness !== undefined) {
      const open = await liveness.alive();
      return (other: string) => other === session || open.has(other);
    }
    closedBefore ??= new Set(
      records.flatMap((record) =>
        record.claimedBy === undefined ? [record.session] : [record.session, record.claimedBy],
      ),
    );
    const closed = closedBefore;
    return (other: string) => other === session || !closed.has(other);
  };

  /** A window that took one to send and is gone: unclaimed and held, as it may have gone out. */
  const orphansHeld = (records: Array<WaitingRecord>, isOpen: (other: string) => boolean) =>
    records.map((record): WaitingRecord => {
      if (record.claimedBy === undefined || isOpen(record.claimedBy)) return record;
      const { claimedBy: _gone, ...rest } = record;
      return { ...rest, held: "sendUnknown" };
    });

  // Another window is sending it: it is theirs until that send settles.
  const ours = (record: WaitingRecord) =>
    record.claimedBy === undefined || record.claimedBy === session;

  const apply = (records: Array<WaitingRecord>, ops: ReadonlyArray<Op>) => {
    let next = records;
    for (const op of ops) {
      if (op.kind === "add") {
        if (!next.some((record) => record.id === op.record.id)) next = next.concat([op.record]);
      } else if (op.kind === "update") {
        // Gone means sent or removed elsewhere.
        next = next.map((record) =>
          record.id === op.record.id && ours(record) ? op.record : record,
        );
      } else if (op.kind === "remove") {
        next = next.filter((record) => record.id !== op.id || !ours(record));
      } else {
        next = next.filter((record) => !op.matches(record));
      }
    }
    return next;
  };

  /** Runs after every queued write, alone among the windows sharing storage. */
  const queue = <T>(
    work: (
      records: Array<WaitingRecord>,
      isOpen: (other: string) => boolean,
      save: (records: ReadonlyArray<WaitingRecord>) => Promise<void>,
    ) => Promise<T>,
  ): Promise<T> => {
    const run = () =>
      exclusive(async () => {
        const stored = await readFile();
        const isOpen = await openTest(stored);
        const settled = [...owed];
        const save = async (records: ReadonlyArray<WaitingRecord>) => {
          await writeFile(records);
          for (const [id, op] of settled) if (owed.get(id) === op) owed.delete(id);
        };
        const records = apply(
          orphansHeld(stored, isOpen),
          settled.map(([, op]) => op),
        );
        return work(records, isOpen, save);
      });
    const next = writes.then(run, run);
    writes = next.catch((error) => warn("[kin-waiting] save failed", error));
    return next;
  };

  const persist = (ops: ReadonlyArray<Op>) =>
    queue(async (records, _isOpen, save) => {
      await save(apply(records, ops));
    });

  const publish = (id: string, key: KinWaitingChatKey) => {
    options.registry.set(chatAtom(id), chats.get(id)?.state ?? KIN_WAITING_EMPTY);
    const row = rowKeyOf(key);
    const items = [...chats.values()].flatMap((entry) =>
      rowKeyOf(entry.key) === row ? entry.state.items : [],
    );
    options.registry.set(countAtom(row), kinWaitingCount(kinWaitingRows(items, session)));
  };
  const notify = () => {
    for (const listener of listeners) listener();
  };

  const read = (key: KinWaitingChatKey): KinWaitingState =>
    chats.get(keyOf(key))?.state ?? KIN_WAITING_EMPTY;

  const recordOf = (key: KinWaitingChatKey, item: KinWaitingItem): WaitingRecord => ({
    ...key,
    ...item,
  });

  const commit = (key: KinWaitingChatKey, state: KinWaitingState) => {
    const id = keyOf(key);
    chats.set(id, { key, state });
    publish(id, key);
    notify();
  };

  /**
   * Storage refused a change: the messages it named stay in sight here, held, so nothing that
   * still waits can go by itself from a record storage doesn't have.
   */
  const unsaved = (key: KinWaitingChatKey, ids: ReadonlySet<string>) => {
    const current = read(key);
    if (!current.items.some((item) => ids.has(item.id) && item.held === null)) return;
    commit(key, {
      ...current,
      items: current.items.map((item) =>
        ids.has(item.id) && item.held === null ? { ...item, held: "notSaved" } : item,
      ),
    });
  };

  /** Replaces a chat's state; its messages' changes are saved as changes, not as a copy. */
  const write = (key: KinWaitingChatKey, state: KinWaitingState) => {
    const before = read(key).items;
    commit(key, state);
    if (before === state.items) return;
    const ops: Array<Op> = [];
    for (const item of before)
      if (!sending.has(item.id) && !state.items.some((one) => one.id === item.id))
        ops.push({ kind: "remove", id: item.id });
    for (const item of state.items) {
      if (sending.has(item.id)) continue;
      const was = before.find((one) => one.id === item.id);
      if (was === undefined) ops.push({ kind: "add", record: recordOf(key, item) });
      else if (was !== item) ops.push({ kind: "update", record: recordOf(key, item) });
    }
    if (ops.length === 0) return;
    const named = new Set(ops.flatMap((op) => (op.kind === "update" ? [op.record.id] : [])));
    persist(ops).catch(() => unsaved(key, named));
  };

  /** Reads storage again once another window that holds something here closes. */
  const follow = (other: string) => {
    if (liveness === undefined || other === session || followed.has(other)) return;
    followed.add(other);
    void liveness.whenGone(other).then(() => {
      followed.delete(other);
      void reload();
    });
  };

  /** Replaces what each chat holds with storage's records; the runs being watched stay. */
  const adopt = (records: ReadonlyArray<WaitingRecord>, isOpen: (other: string) => boolean) => {
    const byChat = new Map<string, { key: KinWaitingChatKey; items: Array<KinWaitingItem> }>();
    for (const record of records) {
      // This window's claim with no send behind it: in sight here, held, for a tap.
      const stale = record.claimedBy === session && !sending.has(record.id);
      // A claimed one is on its way, from this window or another that is still open.
      if (record.claimedBy !== undefined && !stale) {
        follow(record.claimedBy);
        continue;
      }
      // Another open window's waiting message is that window's to send.
      const elsewhere =
        record.held === null && record.session !== session && isOpen(record.session);
      if (elsewhere) {
        if (liveness === undefined) continue;
        follow(record.session);
      }
      const key = {
        environmentId: record.environmentId,
        personId: record.personId,
        chatId: record.chatId,
      };
      const id = keyOf(key);
      const entry = byChat.get(id) ?? { key, items: [] };
      entry.items.push(
        elsewhere
          ? { ...toItem(record), elsewhere: true }
          : stale
            ? { ...toItem(record), held: "sendUnknown" }
            : toItem(record),
      );
      byChat.set(id, entry);
    }
    for (const id of new Set([...chats.keys(), ...byChat.keys()])) {
      const current = chats.get(id);
      const found = byChat.get(id);
      const key = found?.key ?? current!.key;
      chats.set(id, {
        key,
        state: { ...(current?.state ?? KIN_WAITING_EMPTY), items: found?.items ?? [] },
      });
      publish(id, key);
    }
    notify();
  };

  // One waiting is enough: it reads storage when it runs.
  let reloading: Promise<void> | null = null;
  const reload = () =>
    (reloading ??= line(() => {
      reloading = null;
      return queue(async (records, isOpen) => adopt(records, isOpen));
    }).catch((error) => warn("[kin-waiting] load failed", error)));

  const load = (): Promise<void> =>
    (loaded ??= (async () => {
      liveness?.hold(session);
      storage.onOtherWrite?.(() => void reload());
      await reload();
    })());

  // Forgets asked for and not yet done: what they cover is gone already for anything on the line.
  const forgetting = new Set<(key: KinWaitingChatKey) => boolean>();
  const dropWhere = (matches: (key: KinWaitingChatKey) => boolean) => {
    forgetting.add(matches);
    return line(() => {
      for (const [id, { key }] of chats) {
        if (!matches(key)) continue;
        chats.delete(id);
        publish(id, key);
      }
      notify();
      return persist([{ kind: "drop", matches }]);
    }).finally(() => forgetting.delete(matches));
  };
  const kept = new Map<string, string | null>();

  return {
    session,
    makeId: options.makeId,
    load,
    chatAtom: (key: KinWaitingChatKey) => chatAtom(keyOf(key)),
    /** A Chats list row's count, by host and chat. */
    countAtom: (row: { readonly environmentId: string; readonly chatId: string }) =>
      countAtom(rowKeyOf(row)),
    read,
    /** Leave, sign-out or a removed host is forgetting this chat: nothing in it may go out. */
    forgotten: (key: KinWaitingChatKey) => [...forgetting].some((matches) => matches(key)),
    /**
     * Runs an action on waiting messages once every earlier one in this window has ended. Hold,
     * edit, remove, claim, send and settle happen inside one, after reading the message again.
     */
    line,
    /** Replaces a chat's state; inside `line`. */
    write,
    /**
     * Sets a message to wait only once storage holds it, on the line: `place` puts it into the
     * chat's state as it is then. "notSaved" leaves nothing behind, so the composer keeps the text.
     */
    add: (
      key: KinWaitingChatKey,
      id: string,
      place: (current: KinWaitingState) => KinWaitingState | null,
    ) =>
      line(async (): Promise<"added" | "notOffered" | "notSaved"> => {
        const planned = place(read(key))?.items.find((item) => item.id === id);
        if (planned === undefined) return "notOffered";
        try {
          await persist([{ kind: "add", record: recordOf(key, planned) }]);
        } catch {
          return "notSaved";
        }
        const next = place(read(key));
        if (next === null) {
          await persist([{ kind: "remove", id }]).catch(() => undefined);
          return "notOffered";
        }
        commit(key, next);
        return "added";
      }),
    /** Every chat holding messages, with its key. */
    chats: () =>
      [...chats.values()].filter(
        (entry) => entry.state.items.length > 0 || entry.state.watch !== null,
      ),
    /** Hears every change, from this window or another. */
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /**
     * Takes the message for this session to send, in storage first: "lost" when it is gone or
     * already taken, by another window or this one, and then the caller does nothing. Inside
     * `line`, before taking it out of `items`.
     */
    claim: (key: KinWaitingChatKey, id: string): Promise<KinWaitingClaim> => {
      if (sending.has(id)) return Promise.resolve("lost");
      sending.add(id);
      return queue(async (records, isOpen, save): Promise<KinWaitingClaim> => {
        const record = records.find((one) => one.id === id && keyOf(one) === keyOf(key));
        // Claimed already, here too: one send, or one draft, per message.
        if (record === undefined || record.claimedBy !== undefined) return "lost";
        // Still waiting in the open window that set it: that window sends it.
        if (record.held === null && record.session !== session && isOpen(record.session))
          return "lost";
        await save(records.map((one) => (one === record ? { ...one, claimedBy: session } : one)));
        return "won";
      })
        .catch((): KinWaitingClaim => "failed")
        .then((claim) => {
          if (claim !== "won") sending.delete(id);
          // Not written: it stays here, in sight and held, rather than go unclaimed.
          if (claim === "failed") unsaved(key, new Set([id]));
          return claim;
        });
    },
    /**
     * A claimed message's send ended, inside `line`: gone when sent, back as held with the refusal
     * otherwise. Not written: this window reads it as settled, and its next save writes it.
     */
    settle: (key: KinWaitingChatKey, item: KinWaitingItem, sent: boolean) => {
      const op: Op = sent
        ? { kind: "remove", id: item.id }
        : { kind: "update", record: recordOf(key, item) };
      owed.set(item.id, op);
      sending.delete(item.id);
      return persist([]).catch(() => undefined);
    },
    /** The chat was cleared: what waited in it goes. */
    clearChat: (environmentId: string, chatId: string) =>
      dropWhere((key) => key.environmentId === environmentId && key.chatId === chatId),
    /** The host was removed or unpaired. */
    clearEnvironment: (environmentId: string) =>
      dropWhere((key) => key.environmentId === environmentId),
    /** This person left or signed out on this host: what they kept here goes, at once. */
    forgetPerson: (environmentId: string, personId: string | null) =>
      dropWhere(
        (key) =>
          key.environmentId === environmentId && (personId === null || key.personId === personId),
      ),
    /** The host says who is signed in now; anyone else's waiting messages go. */
    keepPerson: (environmentId: string, personId: string | null) => {
      // The directory is read often; only a change of person drops anything.
      if (kept.has(environmentId) && kept.get(environmentId) === personId) return writes;
      kept.set(environmentId, personId);
      return dropWhere((key) => key.environmentId === environmentId && key.personId !== personId);
    },
    /** Resolves once every action on the line, and every save it queued, has ended. */
    flushWrites: () => actions.then(() => writes).then(() => undefined),
  };
}

export type KinWaitingStore = ReturnType<typeof createKinWaiting>;
