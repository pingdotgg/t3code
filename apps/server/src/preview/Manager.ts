import {
  type PreviewCloseInput,
  type PreviewEvent,
  type PreviewError,
  type PreviewListInput,
  type PreviewListResult,
  type PreviewOpenInput,
  type PreviewReportOffscreenInput,
  type PreviewReportStatusInput,
  type PreviewResizeInput,
  type PreviewAdjustInput,
  type PreviewSessionSnapshot,
  PreviewInvalidUrlError,
  FILL_PREVIEW_VIEWPORT,
  PreviewSessionLookupError,
  PreviewControlRequiredError,
} from "@t3tools/contracts/preview";
import {
  isPreviewUrlNormalizationError,
  newPreviewTabId,
  normalizePreviewUrl,
} from "@t3tools/shared/preview";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";

export class PreviewManager extends Context.Service<
  PreviewManager,
  {
    readonly open: (
      input: PreviewOpenInput & {
        readonly automationOwner?: string;
        readonly openerTabId?: string;
        /** Runs before the `opened` event publishes, so subscribers find state keyed by the tab. */
        readonly beforePublish?: (snapshot: PreviewSessionSnapshot) => void;
      },
    ) => Effect.Effect<PreviewSessionSnapshot, PreviewError>;
    readonly reportStatus: (
      input:
        | (PreviewReportStatusInput & { readonly serverControlled?: boolean })
        | PreviewReportOffscreenInput,
    ) => Effect.Effect<void, PreviewError>;
    /** Records that a server tab runs headless. It stays headless until it closes. */
    readonly markHeadless: (
      input: PreviewCloseInput & { readonly tabId: string },
    ) => Effect.Effect<void, PreviewError>;
    /** Updates or clears the owning agent session on an existing server tab snapshot. */
    readonly setAutomationOwner: (
      input: PreviewCloseInput & {
        readonly tabId: string;
        readonly automationOwner: string | undefined;
      },
    ) => Effect.Effect<void, PreviewError>;
    /** Publishes the tab's unchanged snapshot again, for clients that dropped the tab. */
    readonly announce: (
      input: PreviewCloseInput & { readonly tabId: string },
    ) => Effect.Effect<void, PreviewError>;
    readonly requestReveal: (
      input: PreviewCloseInput & { readonly tabId: string; readonly force: boolean },
    ) => Effect.Effect<{ readonly offscreen: Effect.Effect<void> }, PreviewError>;
    readonly resize: (
      input: PreviewResizeInput,
    ) => Effect.Effect<PreviewSessionSnapshot, PreviewError>;
    readonly adjust: (
      input: PreviewAdjustInput,
    ) => Effect.Effect<PreviewSessionSnapshot, PreviewError>;
    readonly close: (input: PreviewCloseInput) => Effect.Effect<void, PreviewError>;
    /** Runs before closed events publish, while clients still own their page surfaces. */
    readonly registerBeforeClose: (
      handler: (snapshots: ReadonlyArray<PreviewSessionSnapshot>) => Effect.Effect<void>,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly list: (input: PreviewListInput) => Effect.Effect<PreviewListResult>;
    /** Lists every open preview session across all threads. */
    readonly listAll: Effect.Effect<PreviewListResult>;
    readonly events: Stream.Stream<PreviewEvent>;
    readonly subscribeEvents: Effect.Effect<PubSub.Subscription<PreviewEvent>, never, Scope.Scope>;
  }
>()("t3/preview/Manager/PreviewManager") {}

interface ManagerState {
  readonly sessions: ReadonlyMap<string, PreviewSessionSnapshot>;
  readonly revision: number;
}

const initialState: ManagerState = { sessions: new Map(), revision: 0 };

type PreviewEventDraft = PreviewEvent extends infer Event
  ? Event extends { readonly revision: number }
    ? Omit<Event, "revision" | "serverEpoch">
    : never
  : never;

const compositeKey = (threadId: string, tabId: string): string => `${threadId}\u0000${tabId}`;

const sessionsForThread = (
  state: ManagerState,
  threadId: string,
): ReadonlyArray<PreviewSessionSnapshot> => {
  const out: PreviewSessionSnapshot[] = [];
  for (const session of state.sessions.values()) {
    if (session.threadId === threadId) out.push(session);
  }
  return out;
};

const normalizeUrl = (rawUrl: string): Effect.Effect<string, PreviewInvalidUrlError> =>
  Effect.try({
    try: () => normalizePreviewUrl(rawUrl),
    catch: (cause) => {
      if (isPreviewUrlNormalizationError(cause)) {
        return new PreviewInvalidUrlError({
          inputLength: cause.inputLength,
          reason: cause.reason,
          protocol: cause.protocol,
          cause,
        });
      }

      return new PreviewInvalidUrlError({
        inputLength: rawUrl.length,
        reason: "unexpected",
        cause,
      });
    },
  });

const currentIsoTimestamp = DateTime.now.pipe(Effect.map(DateTime.formatIso));

/** @public */
export const make = Effect.gen(function* PreviewManagerMake() {
  const random = yield* SecureRandom.SecureRandom;
  const serverEpoch = yield* random.uuidV4();
  const stateRef = yield* SynchronizedRef.make<ManagerState>(initialState);
  const eventsPubSub = yield* PubSub.unbounded<PreviewEvent>();
  // One desktop cannot answer for another client that may be opening a stream.
  let previewClients = 0;
  const events = Stream.unwrap(
    Effect.acquireRelease(
      Effect.sync(() => {
        previewClients++;
      }),
      () =>
        Effect.sync(() => {
          previewClients--;
        }),
    ).pipe(Effect.as(Stream.fromPubSub(eventsPubSub))),
  );
  const offscreenReplies = new WeakMap<
    NonNullable<PreviewSessionSnapshot["revealRequest"]>,
    Deferred.Deferred<void>
  >();
  const beforeClose = new Set<
    (snapshots: ReadonlyArray<PreviewSessionSnapshot>) => Effect.Effect<void>
  >();
  const registerBeforeClose: PreviewManager["Service"]["registerBeforeClose"] = (handler) =>
    Effect.acquireRelease(
      Effect.sync(() => beforeClose.add(handler)),
      () => Effect.sync(() => beforeClose.delete(handler)),
    ).pipe(Effect.asVoid);

  /** Publish inside the lock to preserve state-transition order. */
  const mutateExistingSession = <R, E>(
    threadId: string,
    tabId: string,
    mutator: (
      session: PreviewSessionSnapshot,
    ) => Effect.Effect<
      { next: PreviewSessionSnapshot; emit: PreviewEventDraft | null; result: R },
      E
    >,
  ): Effect.Effect<R, E | PreviewSessionLookupError> =>
    SynchronizedRef.modifyEffect(stateRef, (state) => {
      const session = state.sessions.get(compositeKey(threadId, tabId));
      if (!session) {
        return Effect.fail<E | PreviewSessionLookupError>(
          new PreviewSessionLookupError({ threadId, tabId }),
        );
      }
      return mutator(session).pipe(
        Effect.flatMap(
          Effect.fn("PreviewManager.commitMutation")(function* ({ next, emit, result }) {
            const revision = emit ? state.revision + 1 : state.revision;
            if (emit) {
              yield* PubSub.publish(eventsPubSub, {
                ...emit,
                revision,
                serverEpoch,
              } as PreviewEvent);
            }
            const sessions = new Map(state.sessions);
            sessions.set(compositeKey(threadId, tabId), next);
            return [result, { sessions, revision }] as const;
          }),
        ),
      );
    });

  const open: PreviewManager["Service"]["open"] = Effect.fn("PreviewManager.open")(
    function* (input) {
      const runtime = input.runtime;
      // Persisted client surfaces must not bind to a different tab after a server restart.
      const tabId = `${newPreviewTabId()}${runtime === "server" ? `_${serverEpoch}` : ""}`;
      const updatedAt = yield* currentIsoTimestamp;
      const snapshot: PreviewSessionSnapshot = {
        threadId: input.threadId,
        tabId,
        navStatus: input.url
          ? { _tag: "Loading", url: yield* normalizeUrl(input.url), title: "" }
          : { _tag: "Idle" },
        canGoBack: false,
        canGoForward: false,
        viewport: input.viewport ?? FILL_PREVIEW_VIEWPORT,
        ...(input.profileId === undefined ? {} : { profileId: input.profileId }),
        ...(runtime === undefined ? {} : { runtime }),
        ...(input.colorScheme === undefined ? {} : { colorScheme: input.colorScheme }),
        ...(input.zoomFactor === undefined ? {} : { zoomFactor: input.zoomFactor }),
        ...(runtime === "server" && input.automationOwner !== undefined
          ? { automationOwner: input.automationOwner }
          : {}),
        ...(input.reveal === undefined ? {} : { reveal: input.reveal }),
        ...(input.openerTabId === undefined ? {} : { openerTabId: input.openerTabId }),
        updatedAt,
      };
      yield* SynchronizedRef.modifyEffect(stateRef, (state) =>
        Effect.gen(function* () {
          const revision = state.revision + 1;
          const sessions = new Map(state.sessions);
          sessions.set(compositeKey(input.threadId, tabId), snapshot);
          input.beforePublish?.(snapshot);
          yield* PubSub.publish(eventsPubSub, {
            type: "opened",
            threadId: input.threadId,
            tabId,
            createdAt: snapshot.updatedAt,
            serverEpoch,
            revision,
            snapshot,
          });
          return [snapshot, { sessions, revision }] as const;
        }),
      );
      return snapshot;
    },
  );

  const reportStatus: PreviewManager["Service"]["reportStatus"] = Effect.fn(
    "PreviewManager.reportStatus",
  )(function* (input) {
    yield* mutateExistingSession(
      input.threadId,
      input.tabId,
      Effect.fn("PreviewManager.reportSessionStatus")(function* (session) {
        if ("offscreenRevealId" in input) {
          const request = session.revealRequest;
          if (request?.id === input.offscreenRevealId && previewClients === 1) {
            const reply = offscreenReplies.get(request);
            if (reply) yield* Deferred.succeed(reply, undefined);
          }
          return { next: session, emit: null, result: undefined };
        }
        if (session.runtime === "server" && !input.serverControlled)
          return yield* new PreviewControlRequiredError({ tabId: input.tabId });
        const updatedAt = yield* currentIsoTimestamp;
        const snapshot: PreviewSessionSnapshot = {
          ...session,
          navStatus: input.navStatus,
          canGoBack: input.canGoBack,
          canGoForward: input.canGoForward,
          viewport: session.viewport ?? FILL_PREVIEW_VIEWPORT,
          updatedAt,
        };
        const emit: PreviewEventDraft =
          input.navStatus._tag === "LoadFailed"
            ? {
                type: "failed",
                threadId: session.threadId,
                tabId: session.tabId,
                createdAt: snapshot.updatedAt,
                url: input.navStatus.url,
                title: input.navStatus.title,
                code: input.navStatus.code,
                description: input.navStatus.description,
                ...(input.navStatus.download === undefined
                  ? {}
                  : { download: input.navStatus.download }),
                canGoBack: input.canGoBack,
                canGoForward: input.canGoForward,
              }
            : {
                type: "navigated",
                threadId: session.threadId,
                tabId: session.tabId,
                createdAt: snapshot.updatedAt,
                snapshot,
              };
        return {
          next: snapshot,
          emit,
          result: undefined as void,
        };
      }),
    );
  });

  const markHeadless: PreviewManager["Service"]["markHeadless"] = Effect.fn(
    "PreviewManager.markHeadless",
  )(function* (input) {
    return yield* mutateExistingSession(
      input.threadId,
      input.tabId,
      Effect.fn("PreviewManager.markSessionHeadless")(function* (session) {
        if (session.headless) return { next: session, emit: null, result: undefined };
        const snapshot: PreviewSessionSnapshot = {
          ...session,
          headless: true,
          updatedAt: yield* currentIsoTimestamp,
        };
        return {
          next: snapshot,
          emit: {
            type: "resized",
            threadId: session.threadId,
            tabId: session.tabId,
            createdAt: snapshot.updatedAt,
            snapshot,
          },
          result: undefined,
        };
      }),
    );
  });

  const setAutomationOwner: PreviewManager["Service"]["setAutomationOwner"] = Effect.fn(
    "PreviewManager.setAutomationOwner",
  )(function* (input) {
    return yield* mutateExistingSession(input.threadId, input.tabId, (session) => {
      if (session.runtime !== "server" || session.automationOwner === input.automationOwner) {
        return Effect.succeed({ next: session, emit: null, result: undefined });
      }
      const { automationOwner: _previous, ...rest } = session;
      const next: PreviewSessionSnapshot =
        input.automationOwner === undefined
          ? rest
          : { ...rest, automationOwner: input.automationOwner };
      return Effect.succeed({ next, emit: null, result: undefined });
    });
  });

  const announce: PreviewManager["Service"]["announce"] = Effect.fn("PreviewManager.announce")(
    function* (input) {
      return yield* mutateExistingSession(
        input.threadId,
        input.tabId,
        Effect.fn("PreviewManager.announceSession")(function* (session) {
          return {
            next: session,
            emit: {
              type: "resized",
              threadId: session.threadId,
              tabId: session.tabId,
              createdAt: yield* currentIsoTimestamp,
              snapshot: session,
            },
            result: undefined,
          };
        }),
      );
    },
  );

  const resize: PreviewManager["Service"]["resize"] = Effect.fn("PreviewManager.resize")(
    function* (input) {
      return yield* mutateExistingSession(
        input.threadId,
        input.tabId,
        Effect.fn("PreviewManager.resizeSession")(function* (session) {
          const updatedAt = yield* currentIsoTimestamp;
          const snapshot: PreviewSessionSnapshot = {
            ...session,
            viewport: input.viewport,
            updatedAt,
          };
          return {
            next: snapshot,
            emit: {
              type: "resized",
              threadId: session.threadId,
              tabId: session.tabId,
              createdAt: snapshot.updatedAt,
              snapshot,
            },
            result: snapshot,
          };
        }),
      );
    },
  );

  const adjust: PreviewManager["Service"]["adjust"] = Effect.fn("PreviewManager.adjust")(
    function* (input) {
      return yield* mutateExistingSession(
        input.threadId,
        input.tabId,
        Effect.fn("PreviewManager.adjustSession")(function* (session) {
          const updatedAt = yield* currentIsoTimestamp;
          const snapshot: PreviewSessionSnapshot = {
            ...session,
            ...(input.colorScheme === undefined ? {} : { colorScheme: input.colorScheme }),
            ...(input.zoomFactor === undefined ? {} : { zoomFactor: input.zoomFactor }),
            updatedAt,
          };
          const request =
            input.hardReload || input.clear
              ? {
                  request: {
                    ...(input.hardReload ? { hardReload: true } : {}),
                    ...(input.clear ? { clear: input.clear } : {}),
                  },
                }
              : {};
          return {
            next: snapshot,
            emit: {
              ...request,
              type: "resized",
              threadId: session.threadId,
              tabId: session.tabId,
              createdAt: snapshot.updatedAt,
              snapshot,
            },
            result: snapshot,
          };
        }),
      );
    },
  );

  const close: PreviewManager["Service"]["close"] = Effect.fn("PreviewManager.close")(
    function* (input) {
      // Unload runs outside the state lock; tabs opened meanwhile belong to a later close.
      const current = yield* SynchronizedRef.get(stateRef);
      const targets = input.tabId
        ? [current.sessions.get(compositeKey(input.threadId, input.tabId))].filter(
            (entry): entry is PreviewSessionSnapshot => entry !== undefined,
          )
        : sessionsForThread(current, input.threadId);
      yield* Effect.forEach([...beforeClose], (handler) => handler(targets), { discard: true });
      const createdAt = yield* currentIsoTimestamp;
      yield* SynchronizedRef.modifyEffect(stateRef, (state) => {
        const eventsToEmit: PreviewEvent[] = [];
        const sessions = new Map(state.sessions);
        let revision = state.revision;
        for (const target of targets) {
          if (!sessions.delete(compositeKey(target.threadId, target.tabId))) continue;
          revision += 1;
          eventsToEmit.push({
            type: "closed",
            threadId: target.threadId,
            tabId: target.tabId,
            createdAt,
            serverEpoch,
            revision,
          });
        }
        if (eventsToEmit.length === 0) {
          return Effect.succeed([undefined, state] as const);
        }
        return Effect.as(
          Effect.forEach(eventsToEmit, (event) => PubSub.publish(eventsPubSub, event), {
            discard: true,
          }),
          [undefined, { sessions, revision }] as const,
        );
      });
    },
  );

  const list: PreviewManager["Service"]["list"] = Effect.fn("PreviewManager.list")(
    function* (input) {
      return yield* SynchronizedRef.get(stateRef).pipe(
        Effect.map((state): PreviewListResult => ({
          sessions: sessionsForThread(state, input.threadId).toSorted((a, b) =>
            a.updatedAt.localeCompare(b.updatedAt),
          ),
          serverEpoch,
          revision: state.revision,
        })),
      );
    },
  );

  const listAll: PreviewManager["Service"]["listAll"] = SynchronizedRef.get(stateRef).pipe(
    Effect.map((state): PreviewListResult => ({
      sessions: [...state.sessions.values()].toSorted((a, b) =>
        a.updatedAt.localeCompare(b.updatedAt),
      ),
      serverEpoch,
      revision: state.revision,
    })),
  );

  const requestReveal: PreviewManager["Service"]["requestReveal"] = Effect.fn(
    "PreviewManager.requestReveal",
  )(function* (input) {
    return yield* mutateExistingSession(
      input.threadId,
      input.tabId,
      Effect.fn("PreviewManager.revealSession")(function* (session) {
        const snapshot = {
          ...session,
          reveal: true,
          revealRequest: {
            id: yield* random.uuidV4(),
            force: input.force,
          },
          updatedAt: yield* currentIsoTimestamp,
        };
        const reply = input.force && previewClients === 1 ? yield* Deferred.make<void>() : null;
        if (reply) offscreenReplies.set(snapshot.revealRequest, reply);
        return {
          next: snapshot,
          emit: {
            type: "navigated" as const,
            threadId: session.threadId,
            tabId: session.tabId,
            createdAt: snapshot.updatedAt,
            snapshot,
          },
          result: { offscreen: reply ? Deferred.await(reply) : Effect.never },
        };
      }),
    );
  });

  return PreviewManager.of({
    open,
    requestReveal,
    reportStatus,
    markHeadless,
    setAutomationOwner,
    announce,
    resize,
    adjust,
    close,
    registerBeforeClose,
    list,
    listAll,
    events,
    subscribeEvents: PubSub.subscribe(eventsPubSub),
  });
}).pipe(Effect.withSpan("PreviewManager.make"));

export const layer = Layer.effect(PreviewManager, make);
