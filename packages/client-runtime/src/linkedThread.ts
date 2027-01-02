import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import type { PeerLinkClientPairingResult } from "@t3tools/contracts/peerLink";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { subscriptionRetryDelay } from "./rpc/client.ts";
import {
  deriveRunlessWorkStartedAt,
  deriveThreadStructureRuntime,
} from "./state/threadExecution.ts";
import {
  EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET,
  nextEarlierHistoryContinuationBudget,
  type EarlierHistoryContinuationBudget,
} from "./state/threadHistoryMerge.ts";
import {
  applyThreadHistoryPage,
  applyThreadStreamItem,
  initialThreadStreamState,
  MAX_TEXT_DELTA_RESYNCS,
  prependThreadHistory,
  THREAD_SUBSCRIPTION_RETRY_DELAY,
  type ThreadStreamState,
} from "./state/threadStream.ts";

/** A thread on a linked environment, read through the environment that holds the link. */
export interface LinkedThreadTarget {
  /** The environment this client is connected to, which reads the thread over its link. */
  readonly viaEnvironmentId: EnvironmentId;
  /** The linked environment the thread lives in. */
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** What to call the linked environment and the thread until the first page names them. */
  readonly label: string;
  readonly title: string | null;
}

export type LinkedThreadOpen = "direct" | "linked" | "unavailable";

/**
 * How a client opens a thread on `environmentId` that a thread or link in `viaEnvironmentId`
 * points at. A connection of the client's own always wins, since it can do more than read. Without
 * one, the environment holding the link reads it. A saved environment that neither answers nor is
 * linked still opens directly, where the client says it is offline.
 */
export function resolveLinkedThreadOpen(input: {
  readonly environmentId: EnvironmentId;
  readonly viaEnvironmentId: EnvironmentId;
  /** The client's own saved connection to `environmentId`, when it has one. */
  readonly own: { readonly connected: boolean } | undefined;
  /** Whether `viaEnvironmentId` holds a link to `environmentId`. */
  readonly linked: boolean;
}): LinkedThreadOpen {
  if (input.environmentId === input.viaEnvironmentId) return "direct";
  if (input.own?.connected === true) return "direct";
  if (input.linked) return "linked";
  return input.own === undefined ? "unavailable" : "direct";
}

export type LinkedEnvironmentConnection =
  /** This client paired with the linked environment and saved it. */
  | { readonly type: "connected" }
  /** No address the linking environment knows answers from this device. */
  | { readonly type: "unreachable"; readonly label: string }
  /** The user pairs with a code of their own, in the add-environment flow, with this filled in. */
  | { readonly type: "manual"; readonly label: string; readonly host: string | null };

/**
 * Connects this client to a linked environment. The linking environment asks it for a one-time
 * pairing over a full-access link, and the client redeems that at an address it can reach itself.
 * Anything short of that leaves the user to pair by hand.
 */
export async function connectLinkedEnvironment(options: {
  readonly label: string;
  /** Asks the linking environment for a pairing; null when it could not answer. */
  readonly requestPairing: () => Promise<PeerLinkClientPairingResult | null>;
  /** Whether an address answers this device as the linked environment. */
  readonly reaches: (host: string) => Promise<boolean>;
  /** Pairs at `host` with the one-time credential and saves the environment. */
  readonly pair: (input: {
    readonly host: string;
    readonly pairingCode: string;
  }) => Promise<boolean>;
}): Promise<LinkedEnvironmentConnection> {
  const pairing = await options.requestPairing();
  if (pairing === null) return { type: "manual", label: options.label, host: null };
  const { label, urls } = pairing;
  // Asked together, taken in the linking environment's order of preference.
  const probes = urls.map((url) =>
    options.reaches(url).then(
      (reached) => (reached ? url : null),
      () => null,
    ),
  );
  let host: string | null = null;
  for (const probe of probes) {
    host = await probe;
    if (host !== null) break;
  }
  if (pairing.type === "unsupported") {
    return { type: "manual", label, host: host ?? urls[0] ?? null };
  }
  if (host === null) return { type: "unreachable", label };
  return (await options.pair({ host, pairingCode: pairing.credential }))
    ? { type: "connected" }
    : { type: "manual", label, host };
}

const hasStringField = <K extends string>(value: unknown, key: K): value is Record<K, string> =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as Record<string, unknown>)[key] === "string";

/** Whether a failed read can succeed later with nothing changed: the linked environment was only out of reach. */
const isLinkedThreadUnreachable = (error: unknown): boolean =>
  hasStringField(error, "_tag") &&
  error._tag === "PeerLinkThreadReadError" &&
  hasStringField(error, "reason") &&
  error.reason === "unreachable";

export interface LinkedThreadFailure {
  readonly title: string;
  readonly detail: string;
  /** Whether reading again can succeed without the user changing something first. */
  readonly retryable: boolean;
}

/**
 * A failed read in the user's words. `via` and `label` name the two environments as the client
 * knows them; the server's own label wins once it has answered with one.
 */
export function linkedThreadFailure(
  error: unknown,
  names: { readonly via: string; readonly label: string },
  resolve: M = mSource,
): LinkedThreadFailure {
  const via = names.via;
  const serverMessage = hasStringField(error, "message") ? error.message : "";
  if (!hasStringField(error, "_tag") || error._tag !== "PeerLinkThreadReadError") {
    // An environment from before this read answers with an unknown method.
    return {
      title: resolve(msg`Could not read this thread through ${{ via }}`),
      detail:
        serverMessage ||
        resolve(msg`${{ via }} may need an update before it can read linked threads.`),
      retryable: true,
    };
  }
  const retryable = isLinkedThreadUnreachable(error);
  const label = hasStringField(error, "label") ? error.label : names.label;
  const reason = hasStringField(error, "reason") ? error.reason : "";
  switch (reason) {
    case "disabled":
      return {
        title: resolve(msg`Linked environments is off on ${{ via }}`),
        // Older versions turn links off in Labs; newer ones only by policy, which names itself.
        detail:
          serverMessage ||
          resolve(
            msg`Turn it on in ${{ via }}'s Settings → Labs to read threads on the machines it links to.`,
          ),
        retryable,
      };
    case "unknown_link":
      return {
        title: resolve(msg`${{ via }} is no longer linked to ${{ label }}`),
        detail: resolve(
          msg`Link it again in ${{ via }}'s Settings → Connections to read its threads from here.`,
        ),
        retryable,
      };
    case "expired":
      return {
        title: resolve(msg`The link from ${{ via }} to ${{ label }} expired`),
        detail: resolve(
          msg`Link it again in ${{ via }}'s Settings → Connections with a new pairing code.`,
        ),
        retryable,
      };
    case "rejected":
      return {
        title: resolve(msg`${{ label }} refused the read`),
        detail: serverMessage,
        retryable,
      };
    case "thread_not_found":
      return {
        title: resolve(msg`This thread is no longer on ${{ label }}`),
        detail: resolve(msg("It may have been deleted there.")),
        retryable,
      };
    case "incompatible":
      return {
        title: resolve(msg`${{ label }} needs an update`),
        detail: serverMessage,
        retryable,
      };
    default:
      return {
        title: resolve(msg`${{ label }} is not answering ${{ via }}`),
        detail: serverMessage,
        retryable,
      };
  }
}

const WORKING_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

/** A failed read leaves the transcript visible, but its last activity may be stale. */
export function isLinkedThreadWorking(
  projection: OrchestrationV2ThreadProjection | null,
  failure: LinkedThreadFailure | null,
): boolean {
  if (projection === null || failure !== null) return false;
  return (
    WORKING_STATUSES.has(deriveThreadStructureRuntime(projection)?.status ?? "") ||
    deriveRunlessWorkStartedAt(projection) !== null
  );
}

/** How long a view waits before asking again for a thread whose environment did not answer. */
export const LINKED_THREAD_RETRY_MS = 15_000;

type HistoryAnchor = Pick<OrchestrationV2ProjectedTurnItem, "sourceThreadId" | "sourceItemId">;

interface LinkedHistoryWindow {
  readonly sequence: number;
  readonly cursor: string;
}

interface LinkedHistoryRequest {
  readonly window: LinkedHistoryWindow;
  readonly cursor: string;
  readonly kind: "earlier" | "restore";
  readonly budget: EarlierHistoryContinuationBudget;
}

function includesHistoryAnchor(rows: ReadonlyArray<HistoryAnchor>, anchor: HistoryAnchor): boolean {
  return rows.some(
    (row) =>
      row.sourceThreadId === anchor.sourceThreadId && row.sourceItemId === anchor.sourceItemId,
  );
}

/** A linked thread as its view holds it: the thread's own stream, reduced as any thread's is. */
export interface LinkedThreadView {
  readonly thread: ThreadStreamState;
  /** Original window, before the view added any history pages. */
  readonly snapshot: Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "snapshot" }> | null;
  /** Why the stream stopped, while the view waits to ask again; the next item clears it. */
  readonly error: unknown;
  readonly history: { readonly loading: boolean; readonly failed: boolean };
  /** Pagination progress survives the temporary view that hides the cursor during reconnect. */
  readonly loadedHistory: {
    readonly window: LinkedHistoryWindow;
    readonly nextCursor: string | null;
    /** The oldest row still to recover, even if a read fails or the view closes during backfill. */
    readonly restoreThrough: HistoryAnchor | null;
  } | null;
  /** Loads the turns before the ones shown. Does nothing while a page loads or none is left. */
  readonly loadEarlier: () => void;
}

const linkedThreadDeleted = { _tag: "PeerLinkThreadReadError", reason: "thread_not_found" };

/**
 * What a view keeps once its stream shows `next`. A stream that was opened again has read nothing
 * until its snapshot arrives, so the thread read before stays, with the new stream's state beside
 * it. Its earlier turns load again only once that stream has a thread of its own to add them to.
 */
export const keepLinkedThreadView = (
  kept: LinkedThreadView | null,
  next: LinkedThreadView,
): LinkedThreadView =>
  next.error === linkedThreadDeleted ||
  next.thread.projection !== null ||
  kept === null ||
  kept.thread.projection === null
    ? next
    : {
        ...next,
        thread: { ...kept.thread, historyCursor: null },
        snapshot: kept.snapshot,
        loadedHistory: kept.loadedHistory,
      };

/**
 * Follows a linked environment's thread for as long as something consumes the result. The thread
 * is built from the same stream items and with the same reducer as a guest page's, and older
 * turns load through the same cursor. A linked environment that stops answering is asked again
 * after a wait, with what was read kept; any other failure ends the stream.
 */
export const followLinkedThread = <E, R, E2, R2>(source: {
  readonly items: (options: {
    readonly acceptTextDeltas: boolean;
    readonly ifSnapshotMatches: string | null;
  }) => Stream.Stream<OrchestrationV2ThreadStreamItem, E, R>;
  readonly historyPage: (cursor: string) => Effect.Effect<OrchestrationV2ThreadHistoryPage, E2, R2>;
  readonly previous?: LinkedThreadView | null;
}): Stream.Stream<LinkedThreadView, E, R | R2> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const requests = yield* Queue.unbounded<LinkedHistoryRequest | null>();
      let requested = false;
      let previous = source.previous ?? null;
      let snapshotWindow: LinkedHistoryWindow | null = null;
      let deltaResyncs = 0;
      let activeAttempt: Deferred.Deferred<Duration.Input | null> | null = null;
      const requestPage = (
        window: LinkedHistoryWindow,
        cursor: string,
        kind: LinkedHistoryRequest["kind"],
        budget: EarlierHistoryContinuationBudget = EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET,
      ) => {
        requested = true;
        Queue.offerUnsafe(requests, { window, cursor, kind, budget });
      };
      let view: LinkedThreadView = {
        thread: initialThreadStreamState,
        snapshot: null,
        error: null,
        history: { loading: false, failed: false },
        loadedHistory: null,
        loadEarlier: () => {
          const cursor = view.thread.historyCursor;
          if (requested || snapshotWindow === null || cursor === null) return;
          requestPage(snapshotWindow, cursor, "earlier");
        },
      };
      const show = (patch: Partial<LinkedThreadView>) => {
        view = { ...view, ...patch };
        return view;
      };

      const onItem = (item: OrchestrationV2ThreadStreamItem): LinkedThreadView | null => {
        if (
          item.kind === "event" &&
          item.event.type === "thread.deleted" &&
          item.sequence > view.thread.sequence &&
          item.event.threadId === view.thread.projection?.thread.id
        ) {
          snapshotWindow = null;
          return show({
            thread: { ...initialThreadStreamState, sequence: item.sequence },
            loadedHistory: null,
            history: { loading: false, failed: false },
            error: linkedThreadDeleted,
          });
        }
        let thread = applyThreadStreamItem(view.thread, item);
        if (
          item.kind === "text-delta" &&
          item.sequence > view.thread.sequence &&
          thread === view.thread
        ) {
          return null;
        }
        if (item.kind !== "snapshot") return show({ thread, snapshot: null, error: null });

        const kept = view.thread.projection === null ? previous : view;
        previous = null;
        const loaded = kept?.loadedHistory;
        const window =
          thread.historyCursor === null
            ? null
            : { sequence: thread.sequence, cursor: thread.historyCursor };
        let loadedHistory: LinkedThreadView["loadedHistory"] = null;
        if (window && kept?.thread.projection && loaded) {
          // A live update can advance the revision and move the window without invalidating held rows.
          if (
            kept.thread.sequence === window.sequence &&
            (window.sequence > loaded.window.sequence || window.cursor === loaded.window.cursor)
          ) {
            thread = prependThreadHistory(
              thread,
              {
                items: kept.thread.projection.visibleTurnItems,
                subagents: kept.thread.projection.subagents,
                messages: kept.thread.projection.messages,
              },
              loaded.nextCursor,
            );
            loadedHistory = { ...loaded, window };
          } else if (window.sequence > kept.thread.sequence) {
            const oldest = loaded.restoreThrough ?? kept.thread.projection.visibleTurnItems[0];
            if (oldest && !includesHistoryAnchor(item.projection.visibleTurnItems, oldest)) {
              const { sourceThreadId, sourceItemId } = oldest;
              loadedHistory = {
                window,
                nextCursor: window.cursor,
                restoreThrough: { sourceThreadId, sourceItemId },
              };
            }
          }
        }

        snapshotWindow = window;
        requested = false;
        if (window && thread.historyCursor !== null && loadedHistory?.restoreThrough) {
          requestPage(window, thread.historyCursor, "restore");
        } else {
          Queue.offerUnsafe(requests, null);
        }
        return show({
          thread,
          snapshot: item.snapshotHash ? item : null,
          loadedHistory,
          history: { loading: requested, failed: false },
          error: null,
        });
      };

      type Attempt = Deferred.Deferred<Duration.Input | null>;
      type StreamUpdate =
        | {
            readonly kind: "item";
            readonly attempt: Attempt;
            readonly item: OrchestrationV2ThreadStreamItem;
          }
        | { readonly kind: "eof"; readonly attempt: Attempt }
        | { readonly kind: "unreachable"; readonly error: E };

      const attempt = (): Stream.Stream<StreamUpdate, E, R> =>
        Stream.unwrap(
          Effect.gen(function* () {
            const resync = yield* Deferred.make<Duration.Input | null>();
            activeAttempt = resync;
            const held = view.thread.projection === null ? previous : view;
            // A failed delta always needs a fresh snapshot.
            let cached = deltaResyncs === 0 ? (held?.snapshot ?? null) : null;
            const options = {
              acceptTextDeltas: deltaResyncs < MAX_TEXT_DELTA_RESYNCS,
              ifSnapshotMatches: cached?.snapshotHash ?? null,
            };
            return source.items(options).pipe(
              Stream.interruptWhen(Deferred.await(resync)),
              Stream.map((item): StreamUpdate => {
                // Only the first item can confirm the cache. Use the normal snapshot reducer
                // so the view restores older rows, message records and the paging cursor.
                const next = item.kind === "synchronized" && cached ? cached : item;
                cached = null;
                return { kind: "item", attempt: resync, item: next };
              }),
              Stream.concat(Stream.succeed<StreamUpdate>({ kind: "eof", attempt: resync })),
              Stream.catch((error) =>
                isLinkedThreadUnreachable(error)
                  ? Stream.succeed<StreamUpdate>({ kind: "unreachable", error }).pipe(
                      Stream.ensuring(Deferred.succeed(resync, LINKED_THREAD_RETRY_MS)),
                    )
                  : Stream.fail(error),
              ),
              Stream.concat(
                Stream.unwrap(
                  Deferred.await(resync).pipe(
                    Effect.flatMap((delay) =>
                      delay === null
                        ? Effect.succeed(Stream.empty)
                        : (delay === 0 ? Effect.void : Effect.sleep(delay)).pipe(
                            Effect.as(attempt()),
                          ),
                    ),
                  ),
                ),
              ),
            );
          }),
        );

      const earlier = Stream.fromQueue(requests).pipe(
        Stream.switchMap((request) =>
          request === null
            ? Stream.empty
            : Stream.make({ kind: "loading" as const, request }).pipe(
                Stream.concat(
                  Stream.fromEffect(
                    source.historyPage(request.cursor).pipe(
                      Effect.result,
                      Effect.map((page) => ({ kind: "page" as const, request, page })),
                    ),
                  ),
                ),
              ),
        ),
      );

      // Reduce snapshots, live items and history results in publication order.
      return Stream.merge(attempt(), earlier, { haltStrategy: "left" }).pipe(
        Stream.filterMap((update) => {
          if (update.kind === "eof") {
            Deferred.doneUnsafe(update.attempt, Exit.succeed(null));
            return Result.failVoid;
          }
          if (update.kind === "item") {
            if (update.attempt !== activeAttempt) return Result.failVoid;
            const next = onItem(update.item);
            if (next !== null) return Result.succeed(next);
            deltaResyncs += 1;
            activeAttempt = null;
            Deferred.doneUnsafe(
              update.attempt,
              Exit.succeed(
                deltaResyncs > MAX_TEXT_DELTA_RESYNCS
                  ? subscriptionRetryDelay(
                      THREAD_SUBSCRIPTION_RETRY_DELAY,
                      deltaResyncs - MAX_TEXT_DELTA_RESYNCS - 1,
                    )
                  : 0,
              ),
            );
            return Result.failVoid;
          }
          if (update.kind === "unreachable") return Result.succeed(show({ error: update.error }));
          const { window, cursor } = update.request;
          if (snapshotWindow !== window || view.thread.historyCursor !== cursor) {
            return Result.failVoid;
          }
          if (update.kind === "loading") {
            return view.history.loading
              ? Result.failVoid
              : Result.succeed(show({ history: { loading: true, failed: false } }));
          }
          requested = false;
          const page = update.page;
          if (
            Result.isFailure(page) ||
            page.success.snapshotSequence < window.sequence ||
            (page.success.hasMoreHistory && page.success.nextCursor === cursor)
          ) {
            return Result.succeed(show({ history: { loading: false, failed: true } }));
          }

          const thread = applyThreadHistoryPage(view.thread, cursor, page.success);
          let restoreThrough = view.loadedHistory?.restoreThrough ?? null;
          const nextCursor = thread.historyCursor;
          if (
            restoreThrough !== null &&
            (nextCursor === null ||
              includesHistoryAnchor(thread.projection?.visibleTurnItems ?? [], restoreThrough))
          ) {
            restoreThrough = null;
          }
          if (restoreThrough !== null && nextCursor !== null) {
            requestPage(window, nextCursor, "restore");
          } else if (
            update.request.kind === "earlier" &&
            nextCursor !== null &&
            nextCursor !== cursor
          ) {
            const nextBudget = nextEarlierHistoryContinuationBudget(
              page.success,
              update.request.budget,
            );
            if (nextBudget !== null) {
              requestPage(window, nextCursor, "earlier", nextBudget);
            }
          }
          return Result.succeed(
            show({
              thread,
              loadedHistory: { window, nextCursor, restoreThrough },
              history: { loading: requested, failed: false },
            }),
          );
        }),
        Stream.takeUntil((view) => view.error === linkedThreadDeleted),
      );
    }),
  );
