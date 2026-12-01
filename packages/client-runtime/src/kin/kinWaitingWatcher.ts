// @effect-diagnostics globalTimers:off globalDate:off - One timer per watched chat, outside an Effect runtime.
import type { KinMessage, KinPresence } from "@t3tools/contracts";
import type { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import type { KinInboxState } from "./kinInboxModel.ts";
import { KIN_COMPOSER_COPY, KIN_MESSAGE_MAX_LENGTH } from "./kinOutbox.ts";
import { kinNowMs } from "./kinNow.ts";
import type { KinSynced } from "./kinStreams.ts";
import {
  KIN_WAITING_AWAY_MS,
  KIN_WAITING_EMPTY,
  kinWaitingAway,
  kinWaitingChat,
  kinWaitingChatView,
  kinWaitingListView,
  kinWaitingNow,
  kinWaitingSendFailed,
  kinWaitingStep,
  kinWaitingStopped,
  type KinWaitingChat,
  type KinWaitingItem,
  type KinWaitingState,
  type KinWaitingView,
} from "./kinWaiting.ts";
import type { KinWaitingChatKey, KinWaitingClaim, KinWaitingStore } from "./kinWaitingStore.ts";

/** What the ordinary send made of a message: the outbox's own answers. */
export type KinWaitingSendResult = "queued" | "full" | "too_long";

const refusal = (result: KinWaitingSendResult): string | null =>
  result === "queued"
    ? null
    : result === "full"
      ? KIN_COMPOSER_COPY.tooMany
      : `Too long to send: over ${KIN_MESSAGE_MAX_LENGTH} characters.`;

/** What an open chat shows of its runs, from its own stream. */
interface KinWaitingOpenChat {
  readonly chat: KinWaitingChat;
  /** The chat's stream is connected and caught up. */
  readonly live: boolean;
  readonly presence: ReadonlyArray<KinPresence>;
  readonly messages: ReadonlyArray<KinMessage>;
}

type InboxResult = AsyncResult.AsyncResult<KinSynced<KinInboxState>, unknown>;

/** Newest messages a list row showed, kept per chat while something waits there. */
const SEEN_MAX = 50;

const idOf = (key: KinWaitingChatKey) =>
  `${key.environmentId}\u0000${key.personId}\u0000${key.chatId}`;

/**
 * The app's one sender of waiting messages. It watches each chat where this session has
 * something waiting: from the open chat's stream while it is on screen, otherwise from the Chats
 * list row the app already streams for the badge. It never opens a stream or asks the host.
 */
export function createKinWaitingWatcher(options: {
  readonly store: KinWaitingStore;
  readonly registry: AtomRegistry.AtomRegistry;
  /** The Chats list stream the app already holds for each host. */
  readonly inbox: (environmentId: string) => Atom.Atom<InboxResult>;
  /** Whether the app is connected to the host now. */
  readonly connected: (environmentId: string) => Atom.Atom<boolean>;
  /** The ordinary send: the outbox, as Send uses it. */
  readonly send: (key: KinWaitingChatKey, body: string) => Promise<KinWaitingSendResult>;
  /** This device's clock. */
  readonly now?: () => number;
}) {
  const { store, registry } = options;
  const { session } = store;
  const now = options.now ?? kinNowMs;
  const open = new Map<string, KinWaitingOpenChat>();
  const seen = new Map<string, ReadonlyArray<KinMessage>>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const hosts = new Map<string, () => void>();
  let foreground = true;
  // When the app stopped being in front, by this device's clock; null while it is in front.
  let leftAt: number | null = null;
  // Returns that held everything: a send decided before one of them doesn't go.
  let longReturns = 0;
  // People signing out of a host right now: nothing of theirs goes out until that settles.
  const leaving = new Set<(key: KinWaitingChatKey) => boolean>();

  /**
   * The wall, checked after the claim is won and just before the outbox: a forgotten chat's
   * message goes with the rest; one whose person is leaving, or (sent by itself) whose app is
   * not in front or came back from a long absence since it was decided, is held.
   */
  const wall = (key: KinWaitingChatKey, decidedIn: number | null) =>
    store.forgotten(key)
      ? ("forget" as const)
      : [...leaving].some((matches) => matches(key)) ||
          (decidedIn !== null && (!foreground || longReturns !== decidedIn))
        ? ("hold" as const)
        : null;

  const keyFor = (id: string) => store.chats().find((entry) => idOf(entry.key) === id)?.key;

  const listView = (key: KinWaitingChatKey): { view: KinWaitingView | null; drop: boolean } => {
    const id = idOf(key);
    const result = registry.get(options.inbox(key.environmentId));
    // Nothing read yet: there is nothing to judge by.
    if (result._tag !== "Success") return { view: null, drop: false };
    const summary = result.value.value.chats.find((chat) => chat.chatId === key.chatId);
    const chat = kinWaitingChat(summary);
    if (chat?.kind === "other") return { view: null, drop: true };
    const last = summary?.lastMessage ?? null;
    if (last !== null) {
      const known = seen.get(id) ?? [];
      const rest = known.filter((one) => one.messageId !== last.messageId);
      seen.set(id, [...rest, last].slice(-SEEN_MAX));
    }
    if (summary === undefined || chat === null) return { view: null, drop: false };
    return {
      view: kinWaitingListView({
        session,
        live: result.value.live && registry.get(options.connected(key.environmentId)),
        agentId: chat.agentId,
        summary,
        seen: seen.get(id) ?? [],
        now: now(),
      }),
      drop: false,
    };
  };

  /** Puts a message back where it stood, held: storage couldn't record that it was taken. */
  const putBack = (key: KinWaitingChatKey, item: KinWaitingItem, index: number) => {
    const now = store.read(key);
    if (now.items.some((one) => one.id === item.id)) return;
    const items = [...now.items];
    items.splice(Math.min(index, items.length), 0, { ...item, held: "notSaved" });
    store.write(key, { ...now, items });
  };

  const deliver = async (
    key: KinWaitingChatKey,
    item: KinWaitingItem,
    claimed: Promise<KinWaitingClaim>,
    decidedIn: number,
  ) => {
    const claim = await claimed;
    if (claim === "failed") {
      // The ones behind it waited on its send: they are held with it, and it goes back first.
      const held = kinWaitingSendFailed(store.read(key), session, item, "");
      return store.write(key, {
        ...held,
        items: held.items.map((one) =>
          one.id === item.id ? { ...one, held: "notSaved", error: null } : one,
        ),
      });
    }
    if (claim === "lost") return;
    const stopped = wall(key, decidedIn);
    if (stopped === "forget") return store.settle(key, item, true);
    // The app left since it decided: nothing goes by itself across a break.
    if (stopped === "hold") {
      const away = { ...item, held: "away" as const };
      const now = store.read(key);
      store.write(key, { ...now, items: [away, ...now.items] });
      return store.settle(key, away, false);
    }
    const refused = refusal(await options.send(key, item.body));
    if (refused === null) return store.settle(key, item, true);
    const failed = { ...item, held: "sendFailed" as const, error: refused };
    store.write(key, kinWaitingSendFailed(store.read(key), session, item, refused));
    await store.settle(key, failed, false);
  };

  /** Judges a chat's waiting messages against what this window has seen; on the line. */
  const judge = async (id: string) => {
    const key = keyFor(id);
    if (key === undefined || !foreground) return;
    const current = store.read(key);
    const shown = open.get(id);
    let view: KinWaitingView | null = null;
    if (shown !== undefined) {
      if (shown.chat?.kind === "other") return store.write(key, { ...current, items: [] });
      if (shown.chat?.kind === "direct")
        view = kinWaitingChatView({
          session,
          live: shown.live,
          agentId: shown.chat.agentId,
          presence: shown.presence,
          messages: shown.messages,
          now: now(),
        });
    } else {
      const list = listView(key);
      if (list.drop) return store.write(key, { ...current, items: [] });
      view = list.view;
    }
    if (view === null) return;
    const next = kinWaitingStep(current, view);
    clearTimeout(timers.get(id));
    timers.delete(id);
    if (next.wakeAt !== null)
      timers.set(
        id,
        setTimeout(() => step(id), Math.max(0, next.wakeAt - now())),
      );
    if (next.send !== null) {
      // Claimed in storage before it leaves `items`, so no other window can take it too.
      const claimed = store.claim(key, next.send.id);
      store.write(key, next.state);
      await deliver(key, next.send, claimed, longReturns);
    } else if (next.state !== current) store.write(key, next.state);
  };

  // Not merged with a look already queued: one queued before a save would run before it.
  const step = (id: string) => void store.line(() => judge(id));

  const stepHost = (environmentId: string) => {
    for (const { key } of store.chats())
      if (key.environmentId === environmentId && !open.has(idOf(key))) step(idOf(key));
  };

  // A host is watched only while something of this session waits on it, and the app is in front.
  const followHosts = () => {
    const needed = new Set(
      foreground
        ? store
            .chats()
            .filter(({ state }) => state.items.some((item) => kinWaitingNow(item, session)))
            .map(({ key }) => key.environmentId)
        : [],
    );
    for (const [environmentId, stop] of hosts)
      if (!needed.has(environmentId)) {
        stop();
        hosts.delete(environmentId);
      }
    for (const environmentId of needed) {
      if (hosts.has(environmentId)) continue;
      const stopInbox = registry.subscribe(options.inbox(environmentId), () =>
        stepHost(environmentId),
      );
      const stopLink = registry.subscribe(options.connected(environmentId), () =>
        stepHost(environmentId),
      );
      hosts.set(environmentId, () => {
        stopInbox();
        stopLink();
      });
    }
  };

  /**
   * Takes a message out for Edit or Remove: the same claim a send takes comes first, so nothing on
   * screen changes until it is won. Lost, or not recorded: nothing happens here.
   */
  const takeOut = (key: KinWaitingChatKey, id: string) =>
    store.line(async () => {
      const item = store.read(key).items.find((one) => one.id === id);
      if (item === undefined || item.elsewhere === true) return null;
      if ((await store.claim(key, id)) !== "won") return null;
      const now = store.read(key);
      store.write(key, { ...now, items: now.items.filter((one) => one.id !== id) });
      await store.settle(key, item, true);
      return item;
    });

  /** Replaces a chat's state with what `change` makes of it when its turn on the line comes. */
  const change = (key: KinWaitingChatKey, next: (current: KinWaitingState) => KinWaitingState) =>
    store.line(() => store.write(key, next(store.read(key))));

  const stopTimers = () => {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
  };

  /** The app stopped being in front (the first inactive or background report): nothing sends. */
  const pause = () => {
    if (!foreground) return;
    foreground = false;
    leftAt = now();
    stopTimers();
    followHosts();
  };
  /**
   * Back in front. Away 30 s or more, or since an unknown moment: everything waiting is held at
   * once, whatever any chat shows now or later. Less: it carries on as if it had stayed.
   */
  const resume = () => {
    const away = foreground || leftAt === null ? Infinity : now() - leftAt;
    foreground = true;
    leftAt = null;
    if (away >= KIN_WAITING_AWAY_MS) {
      longReturns += 1;
      for (const { key } of store.chats())
        void change(key, (current) => kinWaitingAway(current, session));
    }
    followHosts();
    for (const { key } of store.chats()) step(idOf(key));
  };

  let stop: (() => void) | null = null;
  return {
    /** Reads saved messages and follows them; returns how to stop. Idempotent. */
    start: () => {
      if (stop === null) {
        const unsubscribe = store.subscribe(followHosts);
        void store.load();
        stop = () => {
          unsubscribe();
          foreground = false;
          followHosts();
          stopTimers();
          foreground = true;
          stop = null;
        };
      }
      return () => stop?.();
    },
    /** An open chat's view of its runs; it is watched from it until `hide`. */
    show: (key: KinWaitingChatKey, chat: KinWaitingOpenChat) => {
      open.set(idOf(key), chat);
      step(idOf(key));
    },
    /** The chat left the screen: its list row watches on, from the newest messages it held. */
    hide: (key: KinWaitingChatKey) => {
      const id = idOf(key);
      const shown = open.get(id);
      open.delete(id);
      if (shown !== undefined) seen.set(id, shown.messages.slice(-SEEN_MAX));
      step(id);
    },
    /** The app went to the background: nothing sends, and on return an unseen end holds. */
    pause,
    resume,
    /**
     * Leave or sign-out: nothing sends on the way out, and once `signOut` succeeds this person's
     * messages for the host are gone from this device. A failed sign-out changes nothing.
     */
    leave: async (environmentId: string, personId: string | null, signOut: () => Promise<void>) => {
      const theirs = (key: KinWaitingChatKey) =>
        key.environmentId === environmentId && (personId === null || key.personId === personId);
      leaving.add(theirs);
      pause();
      try {
        await signOut();
      } catch (error) {
        leaving.delete(theirs);
        resume();
        throw error;
      }
      try {
        await store.forgetPerson(environmentId, personId);
      } finally {
        leaving.delete(theirs);
      }
    },
    /**
     * Sets a message to wait, then judges it at once against what this window has already seen:
     * a reply that landed while it was being saved sends it or holds it now.
     */
    add: async (
      key: KinWaitingChatKey,
      id: string,
      place: (current: KinWaitingState) => KinWaitingState | null,
    ) => {
      const added = await store.add(key, id, place);
      if (added === "added") step(idOf(key));
      return added;
    },
    /** Stop was pressed on that wake-up: what waited behind it is held. */
    stopped: (key: KinWaitingChatKey, wakeupId: string) =>
      change(key, (current) => kinWaitingStopped(current, session, wakeupId)),
    /** The person's Send now: claimed in storage first, then the ordinary send. */
    sendNow: (key: KinWaitingChatKey, id: string) =>
      store.line(async () => {
        const current = store.read(key);
        const index = current.items.findIndex((item) => item.id === id);
        if (index < 0) return false;
        const item = current.items[index]!;
        // Another open window set it to wait: that window sends it.
        if (item.elsewhere === true) return false;
        const claimed = store.claim(key, id);
        store.write(key, { ...current, items: current.items.filter((one) => one.id !== id) });
        const claim = await claimed;
        if (claim === "failed") putBack(key, item, index);
        if (claim !== "won") return false;
        const stopped = wall(key, null);
        if (stopped === "forget") {
          await store.settle(key, item, true);
          return false;
        }
        if (stopped === "hold") {
          const away = { ...item, held: "away" as const };
          const now = store.read(key);
          const items = [...now.items];
          items.splice(Math.min(index, items.length), 0, away);
          store.write(key, { ...now, items });
          await store.settle(key, away, false);
          return false;
        }
        const refused = refusal(await options.send(key, item.body));
        if (refused === null) {
          await store.settle(key, item, true);
          return true;
        }
        const failed = { ...item, held: "sendFailed" as const, error: refused };
        const now = store.read(key);
        const items = [...now.items];
        items.splice(Math.min(index, items.length), 0, failed);
        store.write(key, { ...now, items });
        await store.settle(key, failed, false);
        return false;
      }),
    /** Edit: the message's text for the composer once it is this window's, else null. */
    take: async (key: KinWaitingChatKey, id: string) => (await takeOut(key, id))?.body ?? null,
    /** Remove: true once this window had it and it is gone. */
    remove: async (key: KinWaitingChatKey, id: string) => (await takeOut(key, id)) !== null,
    /** Empties a chat that is no longer one to wait in. */
    clear: (key: KinWaitingChatKey) => change(key, () => KIN_WAITING_EMPTY),
  };
}

export type KinWaitingWatcher = ReturnType<typeof createKinWaitingWatcher>;
