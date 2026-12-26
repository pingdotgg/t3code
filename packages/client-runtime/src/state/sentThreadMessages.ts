import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { parseThreadKey, threadKey } from "./entities.ts";
import { type EnvironmentThreadState, threadHasCaughtUpTo } from "./threadState.ts";

export interface SentThreadMessage {
  readonly messageId: MessageId;
  readonly text: string;
  readonly createdAt: string;
}

interface SentEntry {
  readonly message: SentThreadMessage;
  accepted?: { readonly sequence?: number | undefined };
  sync: "unseen" | "live" | "resyncing";
}

const NO_ENTRIES: ReadonlyArray<SentEntry> = [];

/**
 * Messages from the tap on Send until the server accepted them and their thread synced past that.
 * The thread can hold the server's copy a little earlier, so a timeline skips those. Only a mounted
 * `messagesAtom` follows the thread, so a send that waits offline does not keep a thread loaded.
 */
export function createSentThreadMessages(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly stateAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadState>;
}) {
  const { registry } = input;
  const entriesAtom = Atom.make<ReadonlyMap<string, ReadonlyArray<SentEntry>>>(new Map()).pipe(
    Atom.keepAlive,
    Atom.withLabel("sent-thread-messages"),
  );
  const readers = new Set<string>();
  const entriesOf = (key: string) => registry.get(entriesAtom).get(key) ?? NO_ENTRIES;
  const keep = (key: string, wanted: (entry: SentEntry) => boolean) => {
    // Disposing the registry runs the reader's finalizer after its nodes are gone.
    if (!registry.getNodes().has(entriesAtom)) return;
    const entries = entriesOf(key);
    const kept = entries.filter(wanted);
    if (kept.length === entries.length) return;
    const next = new Map(registry.get(entriesAtom));
    if (kept.length === 0) next.delete(key);
    else next.set(key, kept);
    registry.set(entriesAtom, next);
  };

  const isOutstanding = (entry: SentEntry, state: EnvironmentThreadState) => {
    if (state.status === "deleted") return false;
    if (entry.accepted === undefined) return true;
    const { sequence } = entry.accepted;
    // The timeline draws turn items, which can arrive after the message record. Every update of
    // the thread runs this, so only a server that reports no sequence has its rows walked.
    const messages =
      sequence === undefined
        ? Option.getOrUndefined(state.data)?.visibleTurnItems.flatMap(({ item }) =>
            item.type === "user_message" ? [{ id: item.messageId }] : [],
          )
        : undefined;
    const write = { messageId: entry.message.messageId, sequence };
    if (threadHasCaughtUpTo(write, { sequence: state.sequence, messages })) return false;
    // A sync that began after the server accepted the send would have brought it, so a server
    // restored from a backup no longer has it.
    if (state.status !== "live") {
      if (entry.sync === "live") entry.sync = "resyncing";
      return true;
    }
    if (entry.sync === "resyncing") return false;
    entry.sync = "live";
    return true;
  };
  const reconcile = (key: string, state: EnvironmentThreadState) =>
    keep(key, (entry) => isOutstanding(entry, state));

  const readerAtom = Atom.family((key: string) =>
    Atom.make((get) => {
      readers.add(key);
      const stop = registry.subscribe(input.stateAtom(parseThreadKey(key)), (state) =>
        reconcile(key, state),
      );
      get.addFinalizer(() => {
        stop();
        readers.delete(key);
        // The next open loads what the server accepted.
        keep(key, (entry) => entry.accepted === undefined);
      });
      return null;
    }).pipe(Atom.withLabel(`sent-thread-messages:reader:${key}`)),
  );
  const shownAtom = Atom.family((key: string) =>
    Atom.make((get) => get(entriesAtom).get(key) ?? NO_ENTRIES),
  );
  const messagesAtom = Atom.family((key: string) =>
    Atom.make((get): ReadonlyArray<SentThreadMessage> => {
      get(readerAtom(key));
      return get(shownAtom(key)).map((entry) => entry.message);
    }).pipe(Atom.withLabel(`sent-thread-messages:${key}`)),
  );

  /** `settle` takes the server's answer to the send, or null when it failed. */
  const show = (ref: ScopedThreadRef, message: SentThreadMessage) => {
    const key = threadKey(ref);
    const entry: SentEntry = { message, sync: "unseen" };
    registry.set(
      entriesAtom,
      new Map(registry.get(entriesAtom)).set(key, [...entriesOf(key), entry]),
    );
    return {
      settle: (accepted: { readonly sequence?: number | undefined } | null) => {
        if (accepted === null || !readers.has(key)) {
          return keep(key, (candidate) => candidate !== entry);
        }
        entry.accepted = accepted;
        reconcile(key, registry.get(input.stateAtom(ref)));
      },
    };
  };

  return { messagesAtom: (ref: ScopedThreadRef) => messagesAtom(threadKey(ref)), show };
}
