import type {
  CabriCodeThreadAuthor,
  CabriCodeThreadAuthorsEvent,
  CabriCodeThreadAuthorsSnapshot,
} from "@t3tools/contracts/cabricodeEnvironment";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Stream from "effect/Stream";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcSubscriptionAtomFamily } from "./runtime.ts";

const NO_THREAD_AUTHORS: CabriCodeThreadAuthorsSnapshot = {
  authorsByMessageId: {},
  authorsByUserId: {},
};

function applyThreadAuthorsEvent(
  current: CabriCodeThreadAuthorsSnapshot,
  event: CabriCodeThreadAuthorsEvent,
): CabriCodeThreadAuthorsSnapshot {
  if (event.type === "snapshot") return event.snapshot;
  const { messageId, author } = event;
  return {
    authorsByMessageId: { ...current.authorsByMessageId, [messageId]: author.userId },
    authorsByUserId: { ...current.authorsByUserId, [author.userId]: author },
  };
}

export function threadMessageAuthor(
  authors: CabriCodeThreadAuthorsSnapshot,
  messageId: MessageId,
): CabriCodeThreadAuthor | undefined {
  const userId = authors.authorsByMessageId[messageId];
  return userId === undefined ? undefined : authors.authorsByUserId[userId];
}

/** Subscribe only where the environment has the `cabricodeThreadAuthors` capability. */
export const createThreadAuthorsAtoms = <R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) =>
  createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:cabricode:thread-authors",
    tag: WS_METHODS.cabricodeSubscribeThreadAuthors,
    // `scan` emits its seed first; skipping it keeps the authors "loading" until the snapshot.
    transform: (events) =>
      events.pipe(
        Stream.scan(() => NO_THREAD_AUTHORS, applyThreadAuthorsEvent),
        Stream.filter((authors) => authors !== NO_THREAD_AUTHORS),
      ),
  });
