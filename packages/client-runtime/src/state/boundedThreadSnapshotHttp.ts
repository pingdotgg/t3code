import type { OrchestrationV2ThreadBoundedSnapshot, ThreadId } from "@t3tools/contracts";
import { boundedSnapshotProjection } from "@t3tools/shared/orchestrationV2BoundedSnapshot";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient } from "effect/http";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import type { PreparedConnection } from "../connection/model.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import {
  executeAuthenticatedEnvironmentHttpRequest,
  withOrchestrationProtocolHeader,
} from "./environmentHttpAuth.ts";
import * as ThreadSnapshotLoader from "./threadSnapshotHttp.ts";

const DEFAULT_BOUNDED_THREAD_SNAPSHOT_TIMEOUT_MS = 6_000;

const boundedSnapshotQuery = (options: ThreadSnapshotLoader.ThreadSnapshotLoadOptions) => ({
  compactTurnItems: "1",
  dedupeBodies: "1",
  compactIds: "1",
  compactItemBodies: "1",
  pruneOffWindowMessages: "1",
  deferWork: "1",
  ...(options.deferTurns === false ? {} : { deferTurns: "1" }),
  ...(options.historyGap === true ? { historyGap: "1" } : {}),
});

const restoreBoundedSnapshot = ({
  turnItemsOmitLocalVisible,
  ...snapshot
}: Omit<OrchestrationV2ThreadBoundedSnapshot, "idTable">) => ({
  ...snapshot,
  projection: boundedSnapshotProjection({ ...snapshot, turnItemsOmitLocalVisible }),
});

const snapshotPage = (
  bounded: ReturnType<typeof restoreBoundedSnapshot>,
): ThreadSnapshotLoader.ThreadSnapshotPage => ({
  _tag: "present",
  snapshot: {
    snapshotSequence: bounded.snapshotSequence,
    projection: bounded.projection,
    latestLocalTurnOrdinal: bounded.latestLocalTurnOrdinal,
  },
  history: {
    historyCursor: bounded.historyCursor,
    hasMoreHistory: bounded.hasMoreHistory,
    latestLocalTurnOrdinal: bounded.latestLocalTurnOrdinal,
    ...(bounded.historyGapCursor === undefined
      ? {}
      : { historyGapCursor: bounded.historyGapCursor }),
  },
});

export const fetchEnvironmentBoundedThreadSnapshot = Effect.fn(
  "clientRuntime.state.fetchEnvironmentBoundedThreadSnapshot",
)(function* (input: {
  readonly prepared: PreparedConnection;
  readonly threadId: ThreadId;
  readonly signer: Option.Option<ManagedRelay.ManagedRelayDpopSigner["Service"]>;
  readonly remoteAuthorization?: Option.Option<
    RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization["Service"]
  >;
  readonly deferTurns?: boolean;
  readonly historyGap?: boolean;
  readonly timeoutMs?: number;
}) {
  const endpoint = { params: { threadId: input.threadId }, query: boundedSnapshotQuery(input) };
  return yield* executeAuthenticatedEnvironmentHttpRequest({
    ...input,
    group: "orchestration",
    method: "GET",
    url: (urls) => urls.threadBoundedSnapshot(endpoint),
    timeoutMs: input.timeoutMs ?? DEFAULT_BOUNDED_THREAD_SNAPSHOT_TIMEOUT_MS,
    request: ({ client, headers }) =>
      client.threadBoundedSnapshot({
        ...endpoint,
        headers: withOrchestrationProtocolHeader(headers),
      }),
  }).pipe(Effect.map(restoreBoundedSnapshot));
});

const fetchEnvironmentThreadLatestPages = Effect.fn(
  "clientRuntime.state.fetchEnvironmentThreadLatestPages",
)(function* (input: {
  readonly prepared: PreparedConnection;
  readonly threadIds: ReadonlyArray<ThreadId>;
  readonly options: ThreadSnapshotLoader.ThreadSnapshotLoadOptions;
  readonly signer: Option.Option<ManagedRelay.ManagedRelayDpopSigner["Service"]>;
  readonly remoteAuthorization: Option.Option<
    RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization["Service"]
  >;
}) {
  const endpoint = {
    query: { ...boundedSnapshotQuery(input.options), threadIds: input.threadIds },
  };
  const { pages } = yield* executeAuthenticatedEnvironmentHttpRequest({
    ...input,
    group: "orchestration",
    method: "GET",
    url: (urls) => urls.threadLatestPages(endpoint),
    timeoutMs: DEFAULT_BOUNDED_THREAD_SNAPSHOT_TIMEOUT_MS,
    request: ({ client, headers }) =>
      client.threadLatestPages({ ...endpoint, headers: withOrchestrationProtocolHeader(headers) }),
  });
  return pages.map((page) => snapshotPage(restoreBoundedSnapshot(page)));
});

/**
 * A structured EnvironmentResourceNotFoundError means the thread is missing. Any other failure
 * leaves the snapshot to the socket.
 */
export const layer: Layer.Layer<
  ThreadSnapshotLoader.ThreadSnapshotLoader,
  never,
  HttpClient.HttpClient
> = Layer.effect(
  ThreadSnapshotLoader.ThreadSnapshotLoader,
  Effect.gen(function* () {
    const httpClient = yield* HttpClient.HttpClient;
    const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
    const remoteAuthorization = yield* Effect.serviceOption(
      RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
    );
    return ThreadSnapshotLoader.ThreadSnapshotLoader.of({
      loadLatestPages: Effect.fn("ThreadSnapshotLoader.loadLatestPages")(
        (prepared, threadIds, options) =>
          fetchEnvironmentThreadLatestPages({
            prepared,
            threadIds,
            options: options ?? {},
            signer,
            remoteAuthorization,
          }).pipe(
            Effect.provideService(HttpClient.HttpClient, httpClient),
            Effect.catchCause((cause) =>
              Effect.logDebug(
                "Could not load the latest pages together; loading them singly.",
              ).pipe(Effect.annotateLogs({ cause: Cause.pretty(cause) }), Effect.as([])),
            ),
          ),
      ),
      load: Effect.fn("ThreadSnapshotLoader.load")(function (
        prepared: PreparedConnection,
        threadId: ThreadId,
        options?: ThreadSnapshotLoader.ThreadSnapshotLoadOptions,
      ) {
        return fetchEnvironmentBoundedThreadSnapshot({
          prepared,
          threadId,
          signer,
          remoteAuthorization,
          ...(options?.deferTurns === undefined ? {} : { deferTurns: options.deferTurns }),
          ...(options?.historyGap === undefined ? {} : { historyGap: options.historyGap }),
        }).pipe(
          Effect.map((bounded): ThreadSnapshotLoader.ThreadSnapshotLoadResult =>
            snapshotPage(bounded),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.catchTags({
            EnvironmentResourceNotFoundError: () =>
              Effect.logDebug(
                "Bounded thread snapshot not found over HTTP; treating the thread as deleted.",
              ).pipe(
                Effect.annotateLogs({ threadId }),
                Effect.as({
                  _tag: "missing",
                } satisfies ThreadSnapshotLoader.ThreadSnapshotLoadResult),
              ),
          }),
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "Could not load the bounded thread snapshot over HTTP; using the socket snapshot instead.",
            ).pipe(
              Effect.annotateLogs({ threadId, cause: Cause.pretty(cause) }),
              Effect.as({
                _tag: "unavailable",
              } satisfies ThreadSnapshotLoader.ThreadSnapshotLoadResult),
            ),
          ),
        );
      }),
    });
  }),
);
