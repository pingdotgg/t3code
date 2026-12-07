import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  createDispatchPairEnvironmentAtoms,
  dispatchPairForThread,
  dispatchPairWaitingOnPerson,
  type DispatchPairThreadRole,
} from "@t3tools/client-runtime/state/dispatch-pair";
import type {
  DispatchPair,
  DispatchPairSnapshot,
  EnvironmentId,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";

import {
  type PairNoteReadState,
  pairIsClosed,
  pairNoteForMessage,
  pairNoteReadState,
} from "./pairView.logic";

export const dispatchPairAtoms = createDispatchPairEnvironmentAtoms(connectionAtomRuntime);

export type PairWaitingKind = "input" | "decision";

export function pairWaitingKind(pair: DispatchPair): PairWaitingKind | null {
  if (pairIsClosed(pair) || !dispatchPairWaitingOnPerson(pair)) return null;
  return pair.lifecycle === "proposed" && !pair.notNow ? "input" : "decision";
}

const snapshotAtom = Atom.family((environmentId: EnvironmentId) => {
  const source = dispatchPairAtoms.snapshot({ environmentId, input: {} });
  return Atom.make((get): DispatchPairSnapshot | null => {
    const result = get(source);
    return AsyncResult.isSuccess(result) ? result.value : null;
  });
});

type PairSeatEntry = { readonly pair: DispatchPair; readonly role: DispatchPairThreadRole } | null;

const noPairAtom = Atom.make<PairSeatEntry>(null);
const noNoteAtom = Atom.make<SupervisorNoteView | null>(null);

const pairForThreadAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.family((threadId: ThreadId) =>
    Atom.make((get): PairSeatEntry => {
      const snapshot = get(snapshotAtom(environmentId));
      const next = snapshot === null ? null : dispatchPairForThread(snapshot, threadId);
      const previous = get.self<PairSeatEntry>();
      return Option.isSome(previous) &&
        previous.value?.pair === next?.pair &&
        previous.value?.role === next?.role
        ? previous.value
        : next;
    }),
  ),
);

export interface SupervisorNoteView {
  readonly supervisorThreadId: ThreadId;
  readonly readState: PairNoteReadState | null;
}

// A note row needs two small facts from its pair, not the pair: the server re-emits the whole
// pair every few seconds as spend moves, and handing it to the row would re-render its markdown.
const supervisorNoteAtom = Atom.family((key: string) => {
  const [environmentId, driverThreadId, senderThreadId, messageId]: [
    EnvironmentId,
    ThreadId,
    ThreadId,
    MessageId,
  ] = JSON.parse(key);
  return Atom.make((get): SupervisorNoteView | null => {
    const sender = get(pairForThreadAtom(environmentId)(senderThreadId));
    const driver = sender?.pair.seats.find((seat) => seat.role === "driver");
    let next: SupervisorNoteView | null = null;
    if (sender?.role === "supervisor" && driver?.threadId === driverThreadId) {
      const note = pairNoteForMessage(sender.pair, messageId);
      next = {
        supervisorThreadId: senderThreadId,
        readState: note === null ? null : pairNoteReadState(note),
      };
    }
    const previous = get.self<SupervisorNoteView | null>();
    return Option.isSome(previous) &&
      previous.value?.supervisorThreadId === next?.supervisorThreadId &&
      previous.value?.readState === next?.readState
      ? previous.value
      : next;
  });
});

const waitingThreadKeysAtom = Atom.family((key: string) => {
  const environmentIds: ReadonlyArray<EnvironmentId> = JSON.parse(key);
  return Atom.make((get): ReadonlyMap<string, PairWaitingKind> => {
    const next = new Map<string, PairWaitingKind>();
    for (const environmentId of environmentIds) {
      for (const pair of get(snapshotAtom(environmentId))?.pairs ?? []) {
        const kind = pairWaitingKind(pair);
        if (kind === null || pair.parentThreadId === null) continue;
        const threadKey = scopedThreadKey(scopeThreadRef(environmentId, pair.parentThreadId));
        if (next.get(threadKey) !== "decision") next.set(threadKey, kind);
      }
    }
    const previous = get.self<ReadonlyMap<string, PairWaitingKind>>();
    return Option.isSome(previous) &&
      previous.value.size === next.size &&
      [...next].every(([member, kind]) => previous.value.get(member) === kind)
      ? previous.value
      : next;
  });
});

function environmentIdsKey(environmentIds: ReadonlyArray<EnvironmentId>): string {
  return JSON.stringify(environmentIds);
}

export function useDispatchPairSnapshot(environmentId: EnvironmentId): DispatchPairSnapshot | null {
  return useAtomValue(snapshotAtom(environmentId));
}

/** A null id (no thread yet) finds no pair and subscribes to nothing. */
export function usePairForThread(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): PairSeatEntry {
  return useAtomValue(
    environmentId === null || threadId === null
      ? noPairAtom
      : pairForThreadAtom(environmentId)(threadId),
  );
}

/**
 * Set only when the message was sent by the supervisor seat of the pair whose driver seat is
 * `threadId`. A note the bridge no longer keeps still counts, with no read state.
 */
export function useSupervisorNote(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | undefined;
  readonly senderThreadId: ThreadId;
  readonly messageId: MessageId;
}): SupervisorNoteView | null {
  const { environmentId, threadId, senderThreadId, messageId } = input;
  return useAtomValue(
    threadId === undefined
      ? noNoteAtom
      : supervisorNoteAtom(JSON.stringify([environmentId, threadId, senderThreadId, messageId])),
  );
}

export function useDispatchPairWaitingThreadKeys(
  environmentIds: ReadonlyArray<EnvironmentId>,
): ReadonlyMap<string, PairWaitingKind> {
  return useAtomValue(waitingThreadKeysAtom(environmentIdsKey(environmentIds)));
}

export function readDispatchPairWaitingThreadKeys(
  environmentIds: ReadonlyArray<EnvironmentId>,
): ReadonlyMap<string, PairWaitingKind> {
  return appAtomRegistry.get(waitingThreadKeysAtom(environmentIdsKey(environmentIds)));
}
