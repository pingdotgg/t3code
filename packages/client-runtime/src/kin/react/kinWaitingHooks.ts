// @effect-diagnostics globalDate:off - A message's time, read in a React handler outside an Effect runtime.
import { useAtomValue } from "@effect/atom-react";
import type { KinMessage, KinPresence } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useEffect } from "react";

import { kinNowMs } from "../kinNow.ts";
import {
  KIN_WAITING_EMPTY,
  kinWaitingAdd,
  kinWaitingChatView,
  kinWaitingCount,
  kinWaitingNow,
  kinWaitingRows,
  kinWaitingRunGoing,
  kinWaitingStopped,
  type KinWaitingChat,
  type KinWaitingRow,
  type KinWaitingState,
} from "../kinWaiting.ts";
import type { KinWaitingChatKey, KinWaitingStore } from "../kinWaitingStore.ts";
import type { KinWaitingWatcher } from "../kinWaitingWatcher.ts";

const NO_WAITING = Atom.make<KinWaitingState>(KIN_WAITING_EMPTY);
const NO_COUNT = Atom.make<string | null>(null);

export interface KinWaitingControls {
  /** The person may set a message to wait now: a direct chat whose agent's run is going. */
  readonly offered: boolean;
  readonly rows: ReadonlyArray<KinWaitingRow>;
  /** "2 waiting" or "2 held"; null with none. */
  readonly count: string | null;
  /**
   * "added" once this device has saved it. "notOffered": nothing is going to wait behind, so the
   * caller sends it. "notSaved": nothing was kept; the caller keeps the text and says so.
   */
  readonly add: (body: string) => Promise<"added" | "notOffered" | "notSaved">;
  /** Stop was pressed here on that wake-up. */
  readonly stopped: (wakeupId: string) => void;
  readonly sendNow: (id: string) => Promise<void>;
  readonly sendAll: () => Promise<void>;
  readonly remove: (id: string) => void;
  /** Takes the message out for the composer to edit; null if it is gone. */
  readonly take: (id: string) => string | null;
}

/**
 * A chat's waiting messages on this device. The open chat tells the app's one watcher what it
 * shows of its runs; leaving it hands the chat back to the Chats list row, and nothing is held.
 */
export function useKinWaiting(
  store: KinWaitingStore,
  watcher: KinWaitingWatcher,
  input: {
    /** Null until the host has said who is signed in. */
    readonly key: KinWaitingChatKey | null;
    readonly chat: KinWaitingChat;
    /** The chat's stream is connected and caught up. */
    readonly live: boolean;
    readonly presence: ReadonlyArray<KinPresence>;
    readonly messages: ReadonlyArray<KinMessage>;
  },
): KinWaitingControls {
  const { key, chat, live, presence, messages } = input;
  const { session } = store;
  const state = useAtomValue(key === null ? NO_WAITING : store.chatAtom(key));
  const environmentId = key?.environmentId ?? null;
  const personId = key?.personId ?? null;
  const chatId = key?.chatId ?? null;
  const agentId = chat?.kind === "direct" ? chat.agentId : null;
  const chatKind = chat?.kind ?? null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the app's watcher, outside React, what this chat shows of its runs; the watcher sends or holds
  useEffect(() => {
    if (environmentId === null || personId === null || chatId === null) return;
    const shown =
      chatKind === null
        ? null
        : chatKind === "other"
          ? ({ kind: "other" } as const)
          : agentId === null
            ? null
            : ({ kind: "direct", agentId } as const);
    watcher.show({ environmentId, personId, chatId }, { chat: shown, live, presence, messages });
  }, [watcher, environmentId, personId, chatId, chatKind, agentId, live, presence, messages]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the chat back to the watcher's Chats list view when it leaves the screen
  useEffect(() => {
    if (environmentId === null || personId === null || chatId === null) return;
    return () => watcher.hide({ environmentId, personId, chatId });
  }, [watcher, environmentId, personId, chatId]);

  const view =
    agentId === null
      ? null
      : kinWaitingChatView({ session, live, agentId, presence, messages, now: kinNowMs() });
  const rows = kinWaitingRows(state.items, session);
  const waitingNow = state.items.some((item) => kinWaitingNow(item, session));
  const offered =
    key !== null &&
    view !== null &&
    (kinWaitingRunGoing(view) || (live && waitingNow && state.watch?.kind === "next"));

  const without = (id: string) => {
    if (key === null) return null;
    const current = store.read(key);
    const item = current.items.find((one) => one.id === id);
    if (item === undefined) return null;
    store.write(key, { ...current, items: current.items.filter((one) => one.id !== id) });
    return item;
  };

  return {
    offered,
    rows,
    count: kinWaitingCount(rows),
    add: async (body) => {
      if (key === null || view === null) return "notOffered";
      const message = { id: store.makeId(), body, createdAt: new Date(kinNowMs()).toISOString() };
      return store.add(key, message.id, (current) => kinWaitingAdd(current, view, message));
    },
    stopped: (wakeupId) => {
      if (key !== null) store.write(key, kinWaitingStopped(store.read(key), session, wakeupId));
    },
    sendNow: async (id) => {
      if (key !== null) await watcher.sendNow(key, id);
    },
    sendAll: async () => {
      if (key === null) return;
      for (const item of store.read(key).items) if (!(await watcher.sendNow(key, item.id))) return;
    },
    remove: (id) => {
      without(id);
    },
    take: (id) => without(id)?.body ?? null,
  };
}

/** What a Chats list row says in place of its preview: "2 waiting", "2 held", or nothing. */
export function useKinWaitingCount(
  store: KinWaitingStore,
  row: { readonly environmentId: string; readonly chatId: string } | null,
): string | null {
  return useAtomValue(row === null ? NO_COUNT : store.countAtom(row));
}
