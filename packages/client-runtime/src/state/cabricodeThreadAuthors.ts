import type {
  CabriCodeThreadAuthor,
  CabriCodeThreadAuthorsEvent,
  CabriCodeThreadAuthorsSnapshot,
} from "@t3tools/contracts/cabricodeEnvironment";
import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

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
  const { messageId, author, actorDeviceLabel } = event;
  return {
    authorsByMessageId: { ...current.authorsByMessageId, [messageId]: author.userId },
    authorsByUserId: { ...current.authorsByUserId, [author.userId]: author },
    deviceLabelsByMessageId: {
      ...current.deviceLabelsByMessageId,
      ...(actorDeviceLabel ? { [messageId]: actorDeviceLabel } : {}),
    },
  };
}

function threadMessageAuthor(
  authors: CabriCodeThreadAuthorsSnapshot,
  messageId: MessageId,
): CabriCodeThreadAuthor | undefined {
  const userId = authors.authorsByMessageId[messageId];
  return userId === undefined ? undefined : authors.authorsByUserId[userId];
}

const createThreadAuthorsAtoms = <R, E>(runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>) =>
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

/**
 * Set when another account wrote the message: its name, or null when the cloud sent none, and the
 * device it wrote on. Strings rather than objects, so that a new message re-renders no other row.
 */
export const createOtherMessageAuthorAtoms = <R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  configValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>,
) => {
  const threadAuthors = createThreadAuthorsAtoms(runtime);
  const select = <A>(
    read: (
      author: CabriCodeThreadAuthor,
      authors: CabriCodeThreadAuthorsSnapshot,
      id: MessageId,
    ) => A,
  ) =>
    Atom.family(
      (target: {
        readonly environmentId: EnvironmentId;
        readonly threadId: ThreadId;
        readonly messageId: MessageId;
      }) =>
        Atom.make((get) => {
          const { environmentId, threadId, messageId } = target;
          const config = get(configValueAtom(environmentId));
          if (config?.environment.capabilities.cabricodeThreadAuthors !== true) return undefined;
          const authors = Option.getOrUndefined(
            AsyncResult.value(get(threadAuthors({ environmentId, input: { threadId } }))),
          );
          const author = authors && threadMessageAuthor(authors, messageId);
          return author === undefined || author.self
            ? undefined
            : read(author, authors!, messageId);
        }),
    );
  return {
    authorAtom: select(({ displayName }) => displayName),
    deviceAtom: select((_, { deviceLabelsByMessageId }, id) => deviceLabelsByMessageId?.[id]),
  };
};
