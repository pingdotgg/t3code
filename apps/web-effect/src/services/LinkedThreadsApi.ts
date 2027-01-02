import {
  followLinkedThread,
  isLinkedThreadWorking,
  type LinkedThreadView,
} from "@t3tools/client-runtime/linked-thread";
import { initialThreadStreamState } from "@t3tools/client-runtime/state/thread-stream";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { type PeerLinkClientPairingResult } from "@t3tools/contracts/peerLink";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { projectThreadDetail, type ThreadDetail } from "../model.ts";
import type * as Environments from "./Environments.ts";
import * as T3Rpc from "./T3Rpc.ts";

/** A linked environment's thread as read through the environment it is linked to. */
export interface LinkedThreadState {
  /** Null until the first snapshot arrives. */
  readonly detail: ThreadDetail | null;
  readonly working: boolean;
  /** Why the read stopped, for client-runtime's `linkedThreadFailure`; null while it reads. */
  readonly error: unknown;
}

/** What a linked thread's view shows of `view`. */
export const linkedThreadState = (view: LinkedThreadView | null): LinkedThreadState => {
  const projection = view?.thread.projection ?? null;
  return {
    detail: projection === null ? null : projectThreadDetail(projection),
    // A failed read is not working, as apps/web's failure argument says.
    working: (view?.error ?? null) === null && isLinkedThreadWorking(projection, null),
    error: view?.error ?? null,
  };
};

/** A view that has read nothing yet. */
export const emptyLinkedThreadView: LinkedThreadView = {
  thread: initialThreadStreamState,
  snapshot: null,
  error: null,
  history: { loading: false, failed: false },
  loadedHistory: null,
  loadEarlier: () => {},
};

export class LinkedEnvironmentNamesError extends Schema.TaggedError<LinkedEnvironmentNamesError>()(
  "LinkedEnvironmentNamesError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not load linked environment names";
  }
}

export class LinkedThreadsApi extends Context.Service<
  LinkedThreadsApi,
  {
    /** The labels this environment knows its linked environments by. */
    readonly names: Effect.Effect<
      ReadonlyMap<EnvironmentId, string>,
      LinkedEnvironmentNamesError | Environments.ClientError
    >;
    /**
     * A one-time pairing credential from the linked environment, through this one, and the
     * addresses to reach it at; null when this environment cannot ask.
     */
    readonly pairClient: (
      linkedEnvironmentId: EnvironmentId,
    ) => Effect.Effect<PeerLinkClientPairingResult | null>;
    /**
     * Follows the thread read-only through `peerLinks.subscribeThread` on this environment,
     * carrying on from `previous`, what a read of it last showed. A read that ends shows why in
     * its last view's `error`.
     */
    readonly follow: (input: {
      readonly linkedEnvironmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly previous: LinkedThreadView | null;
    }) => Stream.Stream<LinkedThreadView>;
  }
>()("@t3tools/web-effect/services/LinkedThreadsApi") {}

const make = Effect.gen(function* () {
  const rpc = yield* T3Rpc.T3Rpc;
  return LinkedThreadsApi.of({
    pairClient: Effect.fn("LinkedThreadsApi.pairClient")(function* (linkedEnvironmentId) {
      return yield* rpc.client.pipe(
        Effect.flatMap((client) =>
          client[WS_METHODS.peerLinksPairClient]({
            environmentId: linkedEnvironmentId,
          }),
        ),
        Effect.orElseSucceed(() => null),
      );
    }),
    names: rpc.client.pipe(
      Effect.flatMap((client) =>
        client[WS_METHODS.peerLinksNames]({}).pipe(
          Effect.mapError((cause) => new LinkedEnvironmentNamesError({ cause })),
        ),
      ),
      Effect.map(({ links }) => new Map(links.map((link) => [link.environmentId, link.label]))),
    ),
    follow: ({ linkedEnvironmentId, threadId, previous }) =>
      Stream.suspend(() => {
        const input = { environmentId: linkedEnvironmentId, threadId };
        let last = previous ?? emptyLinkedThreadView;
        return followLinkedThread({
          items: ({ acceptTextDeltas, ifSnapshotMatches }) =>
            rpc.follow((client) =>
              client[WS_METHODS.peerLinksSubscribeThread]({
                ...input,
                ifSnapshotMatches,
                acceptCompactTurnItems: true,
                acceptDedupedBodies: true,
                ...(acceptTextDeltas ? { acceptTextDeltas: true } : {}),
                acceptCompactItemBodies: true,
              }),
            ),
          historyPage: (cursor) =>
            Effect.flatMap(rpc.client, (client) =>
              client[WS_METHODS.peerLinksThreadHistoryPage]({ ...input, cursor }),
            ),
          previous,
        }).pipe(
          Stream.tap((view) => Effect.sync(() => (last = view))),
          Stream.catchCause((cause) => Stream.succeed({ ...last, error: cause })),
        );
      }),
  });
});

export const layer = Layer.effect(LinkedThreadsApi, make);
