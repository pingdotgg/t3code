import type {
  EnvironmentId,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadStreamItem,
  PeerLinkClientPairingResult,
  PeerLinkForwardPairingResult,
  ThreadId,
} from "@t3tools/contracts";
import { environmentBasePath } from "@t3tools/shared/advertisedEndpoint";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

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
  prependThreadHistory,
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
  /** No address the linking environment knows answers from this device, and it forwards none. */
  | { readonly type: "unreachable"; readonly label: string }
  /** The user pairs with a code of their own, in the add-environment flow, with this filled in. */
  | { readonly type: "manual"; readonly label: string; readonly host: string | null }
  /**
   * The linking environment forwards it once given a pairing code minted on the linked machine;
   * `refused` when the code given was not taken.
   */
  | { readonly type: "forward_code"; readonly label: string; readonly refused: boolean };

/**
 * Where the linking environment forwards `path` for this client: on the origin the client reaches
 * it at. Null when the client reaches the linking environment through a forward itself, since
 * that one forwards only its own links.
 */
function linkedEnvironmentForwardUrl(viaHttpBaseUrl: string, path: string): string | null {
  const via = new URL(viaHttpBaseUrl);
  if (environmentBasePath(via.pathname) !== "/") return null;
  return new URL(path, via.origin).toString();
}

/**
 * Connects this client to a linked environment: at an address of its own when this device reaches
 * one, else, or when the user gave a code for the forward, at the path where the linking
 * environment forwards it. Anything short of that leaves the user to pair by hand.
 */
export async function connectLinkedEnvironment(options: {
  readonly label: string;
  /** Asks the linking environment for a pairing; null when it could not answer. */
  readonly requestPairing: () => Promise<PeerLinkClientPairingResult | null>;
  /**
   * Asks the linking environment for a pairing at its forward, giving it `pairingCode` from the
   * linked machine when set; null when it could not answer.
   */
  readonly requestForwardPairing?: (
    pairingCode?: string,
  ) => Promise<PeerLinkForwardPairingResult | null>;
  /** A pairing code from the linked machine for the forward, which the user typed. */
  readonly forwardPairingCode?: string;
  /** Where this client reaches the linking environment. */
  readonly viaHttpBaseUrl?: string | null;
  /** Whether an address answers this device as the linked environment. */
  readonly reaches: (host: string) => Promise<boolean>;
  /** Pairs at `host` with the one-time credential and saves the environment. */
  readonly pair: (input: {
    readonly host: string;
    readonly pairingCode: string;
  }) => Promise<boolean>;
}): Promise<LinkedEnvironmentConnection> {
  if (options.forwardPairingCode !== undefined) {
    const forwarded = await connectThroughForward(options);
    if (forwarded !== null) return forwarded;
  }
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
  if (host === null) {
    const forwarded = await connectThroughForward(options);
    if (forwarded !== null) return forwarded;
  }
  if (pairing.type === "unsupported") {
    return { type: "manual", label, host: host ?? urls[0] ?? null };
  }
  if (host === null) return { type: "unreachable", label };
  return (await options.pair({ host, pairingCode: pairing.credential }))
    ? { type: "connected" }
    : { type: "manual", label, host };
}

/** Pairs at the linking environment's forward, or null when it offers none for this client. */
async function connectThroughForward(options: {
  readonly requestForwardPairing?: (
    pairingCode?: string,
  ) => Promise<PeerLinkForwardPairingResult | null>;
  readonly forwardPairingCode?: string;
  readonly viaHttpBaseUrl?: string | null;
  readonly pair: (input: {
    readonly host: string;
    readonly pairingCode: string;
  }) => Promise<boolean>;
}): Promise<LinkedEnvironmentConnection | null> {
  if (options.requestForwardPairing === undefined || !options.viaHttpBaseUrl) return null;
  const forward = await options.requestForwardPairing(options.forwardPairingCode);
  if (forward === null) return null;
  if (forward.type === "unsupported") {
    return forward.reason === "needs_code" || forward.reason === "code_refused"
      ? { type: "forward_code", label: forward.label, refused: forward.reason === "code_refused" }
      : null;
  }
  const host = linkedEnvironmentForwardUrl(options.viaHttpBaseUrl, forward.path);
  if (host === null) return null;
  return (await options.pair({ host, pairingCode: forward.credential }))
    ? { type: "connected" }
    : { type: "manual", label: forward.label, host: null };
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
  resolve: M = mFallback,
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
        detail: resolve(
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

/** Whether the thread has work under way, for the note that stands where its composer would. */
export function isLinkedThreadWorking(projection: OrchestrationV2ThreadProjection): boolean {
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

/**
 * What a view keeps once its stream shows `next`. A stream that was opened again has read nothing
 * until its snapshot arrives, so the thread read before stays, with the new stream's state beside
 * it. Its earlier turns load again only once that stream has a thread of its own to add them to.
 */
export const keepLinkedThreadView = (
  kept: LinkedThreadView | null,
  next: LinkedThreadView,
): LinkedThreadView =>
  next.thread.projection !== null || kept === null || kept.thread.projection === null
    ? next
    : {
        ...next,
        thread: { ...kept.thread, historyCursor: null },
        loadedHistory: kept.loadedHistory,
      };

/**
 * Follows a linked environment's thread for as long as something consumes the result. The thread
 * is built from the same stream items and with the same reducer as a guest page's, and older
 * turns load through the same cursor. A linked environment that stops answering is asked again
 * after a wait, with what was read kept; any other failure ends the stream.
 */
export const followLinkedThread = <E, R, E2, R2>(source: {
  readonly items: Stream.Stream<OrchestrationV2ThreadStreamItem, E, R>;
  readonly historyPage: (cursor: string) => Effect.Effect<OrchestrationV2ThreadHistoryPage, E2, R2>;
  readonly previous?: LinkedThreadView | null;
}): Stream.Stream<LinkedThreadView, E, R | R2> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const requests = yield* Queue.unbounded<LinkedHistoryRequest | null>();
      let requested = false;
      let previous = source.previous ?? null;
      let snapshotWindow: LinkedHistoryWindow | null = null;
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

      const onItem = (item: OrchestrationV2ThreadStreamItem) => {
        let thread = applyThreadStreamItem(view.thread, item);
        if (item.kind !== "snapshot") return show({ thread, error: null });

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
          loadedHistory,
          history: { loading: requested, failed: false },
          error: null,
        });
      };

      const attempt = (): Stream.Stream<
        | { readonly kind: "item"; readonly item: OrchestrationV2ThreadStreamItem }
        | { readonly kind: "unreachable"; readonly error: E },
        E,
        R
      > =>
        source.items.pipe(
          Stream.map((item) => ({ kind: "item" as const, item })),
          Stream.catch((error) =>
            isLinkedThreadUnreachable(error)
              ? Stream.make({ kind: "unreachable" as const, error }).pipe(
                  Stream.concat(
                    Stream.unwrap(Effect.sleep(LINKED_THREAD_RETRY_MS).pipe(Effect.map(attempt))),
                  ),
                )
              : Stream.fail(error),
          ),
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
          if (update.kind === "item") return Result.succeed(onItem(update.item));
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
      );
    }),
  );
