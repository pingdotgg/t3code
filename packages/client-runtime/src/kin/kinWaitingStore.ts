// @effect-diagnostics globalConsole:off - A promise-based store driven from React, outside an Effect runtime.
import * as Schema from "effect/Schema";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { KIN_WAITING_EMPTY, type KinHeldReason, type KinWaitingState } from "./kinWaiting.ts";

/**
 * Where this device keeps a chat's messages that wait for the agent's reply: one payload in the
 * app's own storage (the browser's local storage, a file in the phone's app documents). Never the
 * host, a URL, a log or a report.
 */
export interface KinWaitingStorage {
  readonly load: () => Promise<string | null>;
  readonly save: (payload: string) => Promise<void>;
}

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
  "left",
  "earlierFailed",
  "sendFailed",
] as const satisfies ReadonlyArray<KinHeldReason>;

const Record_ = Schema.Struct({
  environmentId: Schema.String,
  personId: Schema.String,
  chatId: Schema.String,
  id: Schema.String,
  body: Schema.String,
  createdAt: Schema.String,
  session: Schema.String,
  held: Schema.NullOr(Schema.Literals(HELD_REASONS)),
  error: Schema.NullOr(Schema.String),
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
const keyOfRecord = (record: WaitingRecord) => keyOf(record);

export function createKinWaiting(options: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly storage: KinWaitingStorage;
  /** This app session: a message set to wait in another one reads as held. */
  readonly session: string;
  readonly makeId: () => string;
  readonly warn?: (message: string, error: unknown) => void;
}) {
  const warn = options.warn ?? ((message, error) => console.warn(message, error));
  const chatAtom = Atom.family((_key: string) =>
    Atom.make<KinWaitingState>(KIN_WAITING_EMPTY).pipe(
      Atom.keepAlive,
      Atom.withLabel("kin:waiting:chat"),
    ),
  );
  const chats = new Map<string, { readonly key: KinWaitingChatKey; state: KinWaitingState }>();
  // Another tab saves to the same place: its chats are kept on save unless this one touched them
  // or dropped them since.
  const touched = new Set<string>();
  const drops: Array<(record: WaitingRecord) => boolean> = [];
  const kept = new Map<string, string | null>();
  let loaded: Promise<void> | null = null;
  let writes: Promise<void> = Promise.resolve();

  const readFile = async (): Promise<ReadonlyArray<WaitingRecord>> => {
    const payload = await options.storage.load().catch(() => null);
    if (payload === null) return [];
    const file = decodeFile(payload);
    if (file._tag === "None") return [];
    return file.value.records.flatMap((raw) => {
      const record = decodeRecord(raw);
      return record._tag === "Some" ? [record.value] : [];
    });
  };

  const persist = (): Promise<void> => {
    const save = async () => {
      const others = (await readFile()).filter(
        (record) => !touched.has(keyOfRecord(record)) && !drops.some((dropped) => dropped(record)),
      );
      const mine = [...chats.values()].flatMap(({ key, state }) =>
        state.items.map((item) => ({ ...key, ...item })),
      );
      await options.storage.save(JSON.stringify({ version: 1, records: [...others, ...mine] }));
    };
    writes = writes.then(save, save);
    return writes.catch((error) => warn("[kin-waiting] save failed", error));
  };

  const read = (key: KinWaitingChatKey): KinWaitingState =>
    chats.get(keyOf(key))?.state ?? KIN_WAITING_EMPTY;

  const write = (key: KinWaitingChatKey, state: KinWaitingState, save = true) => {
    const id = keyOf(key);
    const before = chats.get(id)?.state.items;
    chats.set(id, { key, state });
    touched.add(id);
    options.registry.set(chatAtom(id), state);
    if (save && before !== state.items) void persist();
  };

  const load = (): Promise<void> =>
    (loaded ??= readFile()
      .then((records) => {
        const byChat = new Map<string, Array<WaitingRecord>>();
        for (const record of records) {
          const list = byChat.get(keyOfRecord(record)) ?? [];
          list.push(record);
          byChat.set(keyOfRecord(record), list);
        }
        for (const [id, list] of byChat) {
          const [{ environmentId, personId, chatId }] = list as [WaitingRecord];
          const key = { environmentId, personId, chatId };
          const current = chats.get(id)?.state ?? KIN_WAITING_EMPTY;
          const known = new Set(current.items.map((item) => item.id));
          const items = list
            .filter((record) => !known.has(record.id))
            .map(({ environmentId: _e, personId: _p, chatId: _c, ...item }) => item);
          chats.set(id, { key, state: { ...current, items: [...items, ...current.items] } });
          options.registry.set(chatAtom(id), chats.get(id)!.state);
        }
      })
      .catch((error) => warn("[kin-waiting] load failed", error)));

  const dropWhere = (matches: (key: KinWaitingChatKey) => boolean) => {
    drops.push(matches);
    for (const [id, { key }] of chats) {
      if (!matches(key)) continue;
      chats.delete(id);
      options.registry.set(chatAtom(id), KIN_WAITING_EMPTY);
    }
    return persist();
  };

  return {
    session: options.session,
    makeId: options.makeId,
    load,
    chatAtom: (key: KinWaitingChatKey) => chatAtom(keyOf(key)),
    read,
    /** Replaces a chat's state; saves when its messages changed. */
    write,
    /** The chat was cleared: what waited in it goes. */
    clearChat: (environmentId: string, chatId: string) =>
      dropWhere((key) => key.environmentId === environmentId && key.chatId === chatId),
    /** The host was removed or unpaired. */
    clearEnvironment: (environmentId: string) =>
      dropWhere((key) => key.environmentId === environmentId),
    /** The host says who is signed in now; anyone else's waiting messages go. */
    keepPerson: (environmentId: string, personId: string | null) => {
      // The directory is read often; only a change of person drops anything.
      if (kept.has(environmentId) && kept.get(environmentId) === personId) return writes;
      kept.set(environmentId, personId);
      return dropWhere((key) => key.environmentId === environmentId && key.personId !== personId);
    },
    /** Resolves once every queued save has reached storage. */
    flushWrites: () => writes.catch(() => undefined),
  };
}

export type KinWaitingStore = ReturnType<typeof createKinWaiting>;
