// @effect-diagnostics globalTimers:off globalDate:off - One React timer per open chat, outside an Effect runtime.
import { useAtomValue } from "@effect/atom-react";
import type { KinMessage, KinPresence } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useEffect, useEffectEvent, useState } from "react";

import { KIN_COMPOSER_COPY, KIN_MESSAGE_MAX_LENGTH } from "../kinOutbox.ts";
import { kinNowMs } from "../kinNow.ts";
import {
  KIN_WAITING_EMPTY,
  kinWaitingAdd,
  kinWaitingCount,
  kinWaitingLeft,
  kinWaitingNow,
  kinWaitingRows,
  kinWaitingRun,
  kinWaitingSendFailed,
  kinWaitingStep,
  kinWaitingStopped,
  type KinWaitingChat,
  type KinWaitingItem,
  type KinWaitingRow,
  type KinWaitingState,
} from "../kinWaiting.ts";
import type { KinWaitingChatKey, KinWaitingStore } from "../kinWaitingStore.ts";

const NO_WAITING = Atom.make<KinWaitingState>(KIN_WAITING_EMPTY);

/** What the ordinary send made of a message: the outbox's own answers. */
export type KinWaitingSendResult = "queued" | "full" | "too_long";

const refusal = (result: KinWaitingSendResult): string | null =>
  result === "queued"
    ? null
    : result === "full"
      ? KIN_COMPOSER_COPY.tooMany
      : `Too long to send: over ${KIN_MESSAGE_MAX_LENGTH} characters.`;

export interface KinWaitingControls {
  /** The person may set a message to wait now: a direct chat whose agent's run is going. */
  readonly offered: boolean;
  readonly rows: ReadonlyArray<KinWaitingRow>;
  /** "2 waiting" or "2 held"; null with none. */
  readonly count: string | null;
  /** False when nothing is going to wait behind; the caller sends it instead. */
  readonly add: (body: string) => boolean;
  /** Stop was pressed here on that wake-up. */
  readonly stopped: (wakeupId: string) => void;
  readonly sendNow: (id: string) => Promise<void>;
  readonly sendAll: () => Promise<void>;
  readonly remove: (id: string) => void;
  /** Takes the message out for the composer to edit; null if it is gone. */
  readonly take: (id: string) => string | null;
}

/**
 * A chat's waiting messages on this device, and the one moment one goes by itself: this view saw
 * the run they wait behind end with its reply landed. Leaving the chat holds what still waits.
 */
export function useKinWaiting(
  store: KinWaitingStore,
  input: {
    /** Null until the host has said who is signed in. */
    readonly key: KinWaitingChatKey | null;
    readonly chat: KinWaitingChat;
    /** The chat's stream is connected and caught up. */
    readonly live: boolean;
    readonly presence: ReadonlyArray<KinPresence>;
    readonly messages: ReadonlyArray<KinMessage>;
    /** The ordinary send: the outbox, as Send uses it. */
    readonly send: (body: string) => Promise<KinWaitingSendResult>;
  },
): KinWaitingControls {
  const { key, chat, live, presence, messages } = input;
  const { session } = store;
  const state = useAtomValue(key === null ? NO_WAITING : store.chatAtom(key));
  // When the step last asked to look again; the clock is read fresh each look.
  const [woke, setWoke] = useState(0);
  const agentId = chat?.kind === "direct" ? chat.agentId : null;
  const chatKind = chat?.kind ?? null;
  const environmentId = key?.environmentId ?? null;
  const personId = key?.personId ?? null;
  const chatId = key?.chatId ?? null;

  const deliver = useEffectEvent(async (item: KinWaitingItem) => {
    if (key === null) return;
    const refused = refusal(await input.send(item.body));
    if (refused !== null)
      store.write(key, kinWaitingSendFailed(store.read(key), session, item, refused));
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads this device's saved waiting messages once
  useEffect(() => {
    void store.load();
  }, [store]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the run outside React: its end sends the first waiting message or holds them all, and one timer looks again
  useEffect(() => {
    if (environmentId === null || personId === null || chatId === null) return;
    const at = { environmentId, personId, chatId };
    const current = state;
    if (chatKind === "other") {
      if (current.items.length > 0) store.write(at, KIN_WAITING_EMPTY);
      return;
    }
    if (agentId === null) return;
    const step = kinWaitingStep(current, {
      session,
      live,
      agentId,
      presence,
      messages,
      now: Math.max(woke, kinNowMs()),
    });
    if (step.state !== current) store.write(at, step.state);
    if (step.send !== null) void deliver(step.send);
    if (step.wakeAt === null) return;
    const timer = setTimeout(() => setWoke(kinNowMs()), Math.max(0, step.wakeAt - kinNowMs()));
    return () => clearTimeout(timer);
  }, [
    environmentId,
    personId,
    chatId,
    chatKind,
    agentId,
    state,
    live,
    presence,
    messages,
    woke,
    store,
    session,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- nothing waits unwatched: leaving the chat holds what still waits
  useEffect(() => {
    if (environmentId === null || personId === null || chatId === null) return;
    const at = { environmentId, personId, chatId };
    return () => {
      const current = store.read(at);
      if (current.items.some((item) => kinWaitingNow(item, session)))
        store.write(at, kinWaitingLeft(current, session));
    };
  }, [environmentId, personId, chatId, store, session]);

  const rows = kinWaitingRows(state.items, session);
  const waitingNow = state.items.some((item) => kinWaitingNow(item, session));
  const offered =
    key !== null &&
    agentId !== null &&
    live &&
    (kinWaitingRun(presence, agentId) !== null || (waitingNow && state.watch?.kind === "next"));

  const without = (id: string) => {
    if (key === null) return null;
    const current = store.read(key);
    const index = current.items.findIndex((item) => item.id === id);
    if (index < 0) return null;
    const item = current.items[index]!;
    store.write(key, { ...current, items: current.items.filter((one) => one.id !== id) });
    return { item, index };
  };

  const sendNow = async (id: string) => {
    const taken = without(id);
    if (taken === null || key === null) return;
    const refused = refusal(await input.send(taken.item.body));
    if (refused === null) return;
    const current = store.read(key);
    const items = [...current.items];
    items.splice(Math.min(taken.index, items.length), 0, {
      ...taken.item,
      held: "sendFailed",
      error: refused,
    });
    store.write(key, { ...current, items });
  };

  return {
    offered,
    rows,
    count: kinWaitingCount(rows),
    add: (body) => {
      if (key === null || agentId === null) return false;
      const next = kinWaitingAdd(
        store.read(key),
        { session, live, agentId, presence, messages, now: kinNowMs() },
        { id: store.makeId(), body, createdAt: new Date(kinNowMs()).toISOString() },
      );
      if (next === null) return false;
      store.write(key, next);
      return true;
    },
    stopped: (wakeupId) => {
      if (key !== null) store.write(key, kinWaitingStopped(store.read(key), session, wakeupId));
    },
    sendNow,
    sendAll: async () => {
      if (key === null) return;
      for (const item of store.read(key).items) {
        await sendNow(item.id);
        if (store.read(key).items.some((one) => one.id === item.id)) return;
      }
    },
    remove: (id) => {
      without(id);
    },
    take: (id) => without(id)?.item.body ?? null,
  };
}
