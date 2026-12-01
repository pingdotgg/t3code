import type { EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import * as Operations from "@t3tools/client-runtime/operations";
import { AssetUrlMinter, ProjectFaviconUrls } from "@t3tools/client-runtime/state/assets";
import { EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentThreads,
  type EnvironmentThreadState,
  ThreadCommandQueue,
} from "@t3tools/client-runtime/state/threads";
import { VcsStatuses } from "@t3tools/client-runtime/state/vcs";
import { isProjectFaviconFallbackUrl } from "@t3tools/shared/projectFavicon";
import {
  CheckpointId,
  CheckpointScopeId,
  GuestMessageId,
  ORCHESTRATION_V2_WS_METHODS,
  RunId,
  ThreadId,
  TurnItemId,
  WS_METHODS,
  type AgentFeedbackAnswerInput,
  type GitStackedAction,
  type AssetResource,
  type McpAppCallToolResult,
  type McpAppToolInfo,
  type OrchestrationV2SearchThreadInput,
  type OrchestrationV2SearchThreadResult,
  type ProviderMcpSignInCompleteInput,
  type ProviderMcpSignInCompleteResult,
  type ProviderMcpSignInStartInput,
  type ProviderMcpSignInStartResult,
  type OrchestrationV2TurnItem,
  type PeerLinkRequestAnswerInput,
  type SecretRequestAnswerInput,
  type VcsStatusResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { projectThreadSnapshot, type ThreadSnapshot } from "../components/thread/timeline.ts";
import {
  deriveThreadRelations,
  untitledLineage,
  type ThreadRelations,
} from "../components/thread/detailsData.ts";
import * as ThreadDetailsData from "../components/thread/detailsData.ts";
import type { EditorId, VcsListRefsResult } from "@t3tools/contracts";
import { nextId, nextThreadId } from "../lib/clientIds.ts";
import * as Environments from "./Environments.ts";
import * as T3Rpc from "./T3Rpc.ts";

export type ThreadApiCall =
  | { readonly _tag: "forkFromRun"; readonly threadId: ThreadId; readonly runId: RunId }
  | {
      readonly _tag: "rewind";
      readonly threadId: ThreadId;
      readonly checkpointId: CheckpointId;
      readonly restoreFiles: boolean;
    }
  | { readonly _tag: "cancelQueuedRun"; readonly threadId: ThreadId; readonly runId: RunId }
  | { readonly _tag: "startQueuedRun"; readonly threadId: ThreadId; readonly runId: RunId }
  | {
      readonly _tag: "editQueuedRun";
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly text: string;
    }
  | { readonly _tag: "resumeQueue"; readonly threadId: ThreadId }
  | {
      readonly _tag: "resolveGuestMessage";
      readonly threadId: ThreadId;
      readonly guestMessageId: GuestMessageId;
      readonly decision: "send" | "dismiss";
    }
  | { readonly _tag: "closeGuestShare"; readonly threadId: ThreadId }
  | ({ readonly _tag: "loadEarlier"; readonly threadId: ThreadId } & EarlierHistoryRange)
  | {
      readonly _tag: "loadWork";
      readonly threadId: ThreadId;
      readonly anchorIds: ReadonlyArray<string>;
    }
  | { readonly _tag: "answerSecret"; readonly input: SecretRequestAnswerInput }
  | { readonly _tag: "answerFeedback"; readonly input: AgentFeedbackAnswerInput }
  | { readonly _tag: "answerLink"; readonly input: PeerLinkRequestAnswerInput };

/**
 * Which older turns to load: the next page by default, the page around `throughEntryId` (a
 * message or item id) when it is far back, leaving a gap, or the gap before `gapSeamItemId`.
 */
export interface EarlierHistoryRange {
  readonly throughEntryId?: string;
  readonly gapSeamItemId?: string;
}

/** Which MCP app a call is for: the tool item that produced it. */
export interface McpAppTarget {
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
}

const THREAD_API_FAILURES = {
  forkFromRun: "Fork from response failed",
  rewind: "Rewind failed",
  cancelQueuedRun: "Remove queued message failed",
  startQueuedRun: "Send queued message failed",
  editQueuedRun: "Edit queued message failed",
  resumeQueue: "Resume queue failed",
  resolveGuest: "Guest message failed",
  closeGuestShare: "Stop sharing failed",
  stopWatchingPullRequest: "Stop watching failed",
  gitInit: "Git initialization failed",
  pull: "Pull failed",
  gitAction: "Git action failed",
  vcsBranches: "List branches failed",
  turnItem: "Load tool call failed",
  mcpToolInfo: "App tool info failed",
  mcpCallTool: "App tool call failed",
  mcpReadResource: "App resource failed",
  mcpUpdateModelContext: "App context failed",
  mcpSignIn: "Sign-in failed",
  searchThread: "Search failed",
  writeProjectFile: "Save failed",
} as const;

class ThreadApiRequestError extends Schema.TaggedError<ThreadApiRequestError>()(
  "ThreadApiRequestError",
  {
    operation: Schema.Literals([
      "forkFromRun",
      "rewind",
      "cancelQueuedRun",
      "startQueuedRun",
      "editQueuedRun",
      "resumeQueue",
      "resolveGuest",
      "closeGuestShare",
      "stopWatchingPullRequest",
      "gitInit",
      "pull",
      "gitAction",
      "vcsBranches",
      "turnItem",
      "mcpToolInfo",
      "mcpCallTool",
      "mcpReadResource",
      "mcpUpdateModelContext",
      "mcpSignIn",
      "searchThread",
      "writeProjectFile",
    ]),
    threadId: Schema.optional(ThreadId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return THREAD_API_FAILURES[this.operation];
  }
}

const isThreadApiRequestError = Schema.is(ThreadApiRequestError);

class AssetUrlError extends Schema.TaggedError<AssetUrlError>()("AssetUrlError", {
  resource: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "File unavailable";
  }
}

/** The server refused an answer to an agent's request; client-runtime words it per request. */
class RequestAnswerError extends Schema.TaggedError<RequestAnswerError>()("RequestAnswerError", {
  request: Schema.Literals(["secret", "feedback", "link"]),
  turnItemId: TurnItemId,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Answering the ${this.request} request failed`;
  }
}

/** client-runtime's history controller declined the page, with its own user-facing wording. */
class EarlierMessagesRejectedError extends Schema.TaggedError<EarlierMessagesRejectedError>()(
  "EarlierMessagesRejectedError",
  { threadId: ThreadId, reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

type RequestError = ThreadApiRequestError | Environments.ClientError;

/** What the UI shows for a failure: the operation, then the server's error as it stringifies. */
export const threadApiErrorText = (error: { readonly _tag: string; readonly message: string }) =>
  isThreadApiRequestError(error) ? `${error.message}: ${String(error.cause)}` : error.message;

export class ThreadApi extends Context.Service<
  ThreadApi,
  {
    /** Rich timeline snapshots; null means the caller falls back to `T3Server.threadStream`. */
    readonly snapshots: ((threadId: ThreadId) => Stream.Stream<ThreadSnapshot>) | null;
    /** Forks the thread at a run and returns the new thread's id. */
    readonly forkFromRun: (input: {
      readonly sourceThreadId: ThreadId;
      readonly runId: RunId;
      readonly title?: string | undefined;
    }) => Effect.Effect<ThreadId, RequestError>;
    readonly rewind: (input: {
      readonly threadId: ThreadId;
      readonly checkpointId: CheckpointId;
      readonly scopeId: CheckpointScopeId;
      readonly restoreFiles: boolean;
    }) => Effect.Effect<void, RequestError>;
    readonly cancelQueuedRun: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
    }) => Effect.Effect<void, RequestError>;
    /** Starts a queued run, or with `targetRunId` steers it into that active turn. */
    readonly startQueuedRun: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly targetRunId?: RunId | undefined;
    }) => Effect.Effect<void, RequestError>;
    readonly editQueuedRun: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly text: string;
    }) => Effect.Effect<void, RequestError>;
    readonly resumeQueue: (threadId: ThreadId) => Effect.Effect<void, RequestError>;
    /** Sends a guest's waiting message as a turn, or dismisses it. */
    readonly resolveGuestMessage: (input: {
      readonly threadId: ThreadId;
      readonly guestMessageId: GuestMessageId;
      readonly decision: "send" | "dismiss";
    }) => Effect.Effect<void, RequestError>;
    /** Ends the thread's guest link; the guest's page stops working. */
    readonly closeGuestShare: (threadId: ThreadId) => Effect.Effect<void, RequestError>;
    /** A folder's git status, local first and then with its remote and pull request, live. */
    /** Asks the server to read the folder's git status again; `vcsStatus` streams the result. */
    readonly refreshVcsStatus: (cwd: string) => Effect.Effect<void>;
    readonly vcsStatus: (
      cwd: string,
    ) => Stream.Stream<VcsStatusResult, Environments.RpcUnavailableError>;
    /** `threadId` null for a new-thread draft's folder, which no thread owns yet. */
    readonly runGitAction: (input: {
      readonly cwd: string;
      readonly threadId: ThreadId | null;
      readonly action: GitStackedAction | "pull" | "init";
    }) => Effect.Effect<void, RequestError>;
    readonly stopWatchingPullRequest: (input: {
      readonly threadId: ThreadId;
      readonly host: string;
      readonly repository: string;
      readonly number: number;
    }) => Effect.Effect<void, RequestError>;
    /** The open thread's pull request links and lineage, from the projection its stream builds. */
    readonly threadRelations: (
      threadId: ThreadId,
    ) => Stream.Stream<ThreadRelations, Environments.ClientError>;
    /** A thread's title from the environment's shell, or looked up once when the shell omits it. */
    readonly threadTitle: (threadId: ThreadId) => Stream.Stream<string>;
    /** The project's own icon file, shared with the sidebar's; null when it has none. */
    /** The folder's icon: `faviconPath` when the project names one, else the one the server finds. */
    readonly projectFavicon: (
      cwd: string,
      faviconPath?: string | null,
    ) => Stream.Stream<string | null>;
    /** Starts syncing a thread the user is about to open; the shared cache keeps it a while. */
    readonly prefetch: (threadId: ThreadId) => Effect.Effect<void>;
    /** Local branch names, current first as git lists them. */
    readonly vcsBranches: (cwd: string) => Effect.Effect<ReadonlyArray<string>, RequestError>;
    /** Fetches older turns, the next page unless `range` says, into the `snapshots` stream. */
    readonly loadEarlier: (
      threadId: ThreadId,
      range?: EarlierHistoryRange,
    ) => Effect.Effect<void, EarlierMessagesRejectedError>;
    /**
     * Fetches the work a fold's anchors stand in for into the `snapshots` stream; a failure is
     * recorded there, as the fold's `workFailed`.
     */
    readonly loadWork: (input: {
      readonly threadId: ThreadId;
      readonly anchorIds: ReadonlyArray<string>;
    }) => Effect.Effect<void>;
    /** A short-lived, same-origin URL for an attachment or workspace file. */
    readonly assetUrl: (
      resource: AssetResource,
    ) => Effect.Effect<string, AssetUrlError | Environments.ClientError>;
    readonly answerSecret: (
      input: SecretRequestAnswerInput,
    ) => Effect.Effect<void, RequestAnswerError | Environments.ClientError>;
    readonly answerFeedback: (
      input: AgentFeedbackAnswerInput,
    ) => Effect.Effect<void, RequestAnswerError | Environments.ClientError>;
    readonly answerLink: (
      input: PeerLinkRequestAnswerInput,
    ) => Effect.Effect<void, RequestAnswerError | Environments.ClientError>;
    readonly turnItem: (input: {
      readonly threadId: ThreadId;
      readonly itemId: TurnItemId;
      readonly revision: string;
    }) => Effect.Effect<OrchestrationV2TurnItem | null, RequestError>;
    readonly mcpToolInfo: (
      input: McpAppTarget & { readonly name: string },
    ) => Effect.Effect<McpAppToolInfo, RequestError>;
    readonly mcpCallTool: (
      input: McpAppTarget & {
        readonly name: string;
        readonly arguments: Record<string, unknown>;
      },
    ) => Effect.Effect<McpAppCallToolResult, RequestError>;
    readonly mcpReadResource: (
      input: McpAppTarget & { readonly uri: string },
    ) => Effect.Effect<{ readonly contents: ReadonlyArray<unknown> }, RequestError>;
    readonly mcpUpdateModelContext: (
      input: McpAppTarget & {
        readonly conversationThreadId: ThreadId;
        readonly content?: ReadonlyArray<unknown> | undefined;
        readonly structuredContent?: Record<string, unknown> | undefined;
      },
    ) => Effect.Effect<void, RequestError>;
    /** Starts an MCP server's sign-in from the notice that asked for one. */
    readonly mcpSignInStart: (
      input: ProviderMcpSignInStartInput,
    ) => Effect.Effect<ProviderMcpSignInStartResult, RequestError>;
    /** Finishes it with the address the browser landed on after approving. */
    readonly mcpSignInComplete: (
      input: ProviderMcpSignInCompleteInput,
    ) => Effect.Effect<ProviderMcpSignInCompleteResult, RequestError>;
    /** The server's find over the whole thread, loaded history or not. */
    readonly searchThread: (
      input: OrchestrationV2SearchThreadInput,
    ) => Effect.Effect<OrchestrationV2SearchThreadResult, RequestError>;
    readonly writeProjectFile: (input: {
      readonly threadId: ThreadId;
      readonly cwd: string;
      readonly relativePath: string;
      readonly contents: string;
    }) => Effect.Effect<void, RequestError>;
    /** The details card's usage inputs, merge back, session and changed repositories, by value. */
    readonly threadFacts: (
      threadId: ThreadId,
    ) => Stream.Stream<ThreadDetailsData.ThreadFacts, Environments.ClientError>;
    /** Merge back, disconnect or stop, run after the thread's earlier changes. */
    readonly runLineageAction: (
      action: ThreadDetailsData.LineageAction,
    ) => Effect.Effect<void, ThreadDetailsData.DetailsActionError>;
    /** A page of a checkout's refs matching `query`, for the details card's branch picker. */
    readonly vcsRefs: (input: {
      readonly cwd: string;
      readonly query: string;
    }) => Effect.Effect<VcsListRefsResult, ThreadDetailsData.DetailsActionError>;
    /** Opens a folder in any editor the server detected, or its file manager. */
    readonly openInEditor: (input: {
      readonly cwd: string;
      readonly editor: EditorId;
    }) => Effect.Effect<void, ThreadDetailsData.DetailsActionError>;
  }
>()("@t3tools/web-effect/services/ThreadApi") {}

const make = Effect.gen(function* () {
  const rpc = yield* T3Rpc.T3Rpc;
  const shells = yield* EnvironmentShells.EnvironmentShells;
  const threads = yield* EnvironmentThreads.EnvironmentThreads;
  const queue = yield* ThreadCommandQueue.ThreadCommandQueue;
  const statuses = yield* VcsStatuses.VcsStatuses;
  const faviconUrls = yield* ProjectFaviconUrls.ProjectFaviconUrls;
  const minter = yield* AssetUrlMinter.AssetUrlMinter;
  const environmentId = yield* Effect.cached(rpc.environmentId);
  const refOf = (threadId: ThreadId) =>
    Effect.map(environmentId, (environment) => ({ environmentId: environment, threadId }));

  // Thread commands are client-runtime's operations, run in this environment as apps/web sends
  // them; the operation mints the command id.
  const command =
    (operation: ThreadApiRequestError["operation"], threadId: ThreadId) =>
    <A, E>(
      effect: Effect.Effect<
        A,
        E,
        EnvironmentSupervisor.EnvironmentSupervisor | SecureRandom.SecureRandom
      >,
    ) =>
      // After the thread's earlier changes, as apps/web's thread commands run.
      Effect.flatMap(rpc.environmentId, (environmentId) =>
        queue.serial({ environmentId, threadId }, rpc.run(effect)),
      ).pipe(
        Effect.mapError((cause) => new ThreadApiRequestError({ operation, threadId, cause })),
        Effect.asVoid,
      );

  // Everything about a thread's timeline is client-runtime's EnvironmentThreads, as apps/web
  // reads it: the bounded HTTP snapshot, the socket from its sequence, the resume cache that
  // outlives a reader, and history and deferred-work pages. This service only projects it.

  // Folds whose deferred work failed to load, per thread; apps/web keeps this in the fold row.
  const failedWork = yield* SubscriptionRef.make<ReadonlyMap<string, ReadonlySet<string>>>(
    new Map(),
  );
  const markWork = (threadId: ThreadId, anchorId: string, failed: boolean) =>
    SubscriptionRef.update(failedWork, (all) => {
      const current = all.get(threadId);
      if ((current?.has(anchorId) ?? false) === failed) return all;
      const next = new Set(current);
      if (failed) next.add(anchorId);
      else next.delete(anchorId);
      return new Map(all).set(threadId, next);
    });

  // One projection per (projection, history, failures): socket ticks that change only the
  // status or sequence reuse the rows.
  const projected = new WeakMap<
    object,
    {
      readonly history: EnvironmentThreadState["history"];
      readonly failed: ReadonlySet<string> | undefined;
      readonly snapshot: ThreadSnapshot;
    }
  >();
  const snapshotOf = (
    state: EnvironmentThreadState,
    failed: ReadonlySet<string> | undefined,
  ): ThreadSnapshot | null => {
    if (Option.isNone(state.data)) return null;
    const projection = state.data.value;
    const hit = projected.get(projection);
    // A resumed thread comes back with a copy of its history, so compare what the rows read.
    if (
      hit !== undefined &&
      hit.failed === failed &&
      hit.history.hasMoreHistory === state.history.hasMoreHistory &&
      hit.history.loading === state.history.loading &&
      hit.history.error === state.history.error &&
      hit.history.gaps === state.history.gaps
    )
      return hit.snapshot;
    const snapshot = projectThreadSnapshot(projection, {
      hasEarlier: state.history.hasMoreHistory,
      loadingEarlier: state.history.loading,
      earlierError: state.history.error,
      gaps: state.history.gaps,
      ...(failed === undefined ? {} : { failedWork: failed }),
    });
    projected.set(projection, { history: state.history, failed, snapshot });
    return snapshot;
  };

  // The service's current state comes first, in this tick: a thread still in the shared cache
  // (kept, prefetched or resumed) paints without waiting on the socket.
  const snapshots = (threadId: ThreadId): Stream.Stream<ThreadSnapshot> =>
    Stream.unwrap(
      Effect.map(refOf(threadId), (ref) =>
        Stream.zipLatest(
          threads.changes(ref),
          SubscriptionRef.changes(failedWork).pipe(
            Stream.map((all) => all.get(threadId)),
            Stream.changes,
          ),
        ).pipe(
          Stream.filterMap(([state, failed]) =>
            Result.fromNullishOr(snapshotOf(state, failed), () => undefined),
          ),
          Stream.changes,
        ),
      ),
    );

  // Opening a thread soon (a hovered sidebar row): sync it now, then let the shared resume
  // cache hold it for its idle TTL once nothing reads it.
  const prefetching = new Set<string>();
  const prefetch = Effect.fn("ThreadApi.prefetch")(function* (threadId: ThreadId) {
    if (prefetching.has(threadId)) return;
    prefetching.add(threadId);
    yield* threads.changes(yield* refOf(threadId)).pipe(
      Stream.filter((state) => Option.isSome(state.data)),
      Stream.take(1),
      Stream.runDrain,
      Effect.timeout("30 seconds"),
      Effect.ignore,
      Effect.ensuring(Effect.sync(() => prefetching.delete(threadId))),
      Effect.forkDetach,
    );
  });

  const loadHistory = (
    threadId: ThreadId,
    options?: EarlierHistoryRange & { readonly workAnchorId?: string },
  ) =>
    Effect.flatMap(refOf(threadId), (ref) =>
      threads
        .loadEarlier(ref, {
          ...options,
          // ThreadTimeline draws gaps, so a target far back loads as the page around it.
          ...(options?.throughEntryId === undefined ? {} : { detach: true }),
        })
        .pipe(
          Effect.flatMap((result) =>
            result._tag === "error"
              ? Effect.fail(new EarlierMessagesRejectedError({ threadId, reason: result.message }))
              : Effect.void,
          ),
        ),
    );

  const loadWork = Effect.fn("ThreadApi.loadWork")(function* ({
    threadId,
    anchorIds,
  }: {
    readonly threadId: ThreadId;
    readonly anchorIds: ReadonlyArray<string>;
  }) {
    yield* Effect.forEach(
      anchorIds,
      (anchorId) =>
        markWork(threadId, anchorId, false).pipe(
          Effect.andThen(loadHistory(threadId, { workAnchorId: anchorId })),
          Effect.catch(() => markWork(threadId, anchorId, true)),
        ),
      { concurrency: "unbounded", discard: true },
    );
  });

  const shellThreads = Stream.unwrap(
    Effect.map(environmentId, (environment) =>
      shells.changes(environment).pipe(
        Stream.map((state) =>
          Option.match(state.snapshot, { onNone: () => [], onSome: (value) => value.threads }),
        ),
        Stream.changes,
      ),
    ),
  );

  // Titles of related threads neither the projection nor the shell names, looked up once each.
  const titles = new Map<ThreadId, string>();
  const withTitles = (relations: ThreadRelations) =>
    relations.lineage.every((row) => row.title !== null)
      ? relations
      : {
          ...relations,
          lineage: relations.lineage.map((row) =>
            row.title === null ? { ...row, title: titles.get(row.threadId) || null } : row,
          ),
        };
  const lookUpTitles = Effect.fn("ThreadApi.lookUpTitles")(function* (
    missing: ReadonlyArray<ThreadId>,
  ) {
    const client = yield* rpc.client;
    const found = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadTitles]({
      threadIds: missing,
    }).pipe(Effect.orElseSucceed(() => ({})));
    const byId = new Map<string, string>(Object.entries(found));
    for (const id of missing) titles.set(id, byId.get(id) ?? "");
  });

  const threadRelations = (
    threadId: ThreadId,
  ): Stream.Stream<ThreadRelations, Environments.ClientError> =>
    Stream.unwrap(
      Effect.map(refOf(threadId), (ref) => {
        // Streamed tokens leave the thread, its subagents and transfers as they were, so the
        // relations are derived again only when one of those, or the shell list, changes.
        const structure = threads.changes(ref).pipe(
          Stream.filterMap((state) => Result.fromOption(state.data, () => undefined)),
          Stream.changesWith(
            (a, b) =>
              a.thread === b.thread &&
              a.subagents === b.subagents &&
              a.contextTransfers === b.contextTransfers,
          ),
        );
        return Stream.zipLatest(structure, shellThreads).pipe(
          Stream.map(([projection, list]) => deriveThreadRelations(projection, list)),
          Stream.switchMap((relations) => {
            const missing = untitledLineage(relations).filter((id) => !titles.has(id));
            const now = Stream.succeed(withTitles(relations));
            return missing.length === 0
              ? now
              : Stream.concat(
                  now,
                  Stream.fromEffect(lookUpTitles(missing)).pipe(
                    Stream.map(() => withTitles(relations)),
                  ),
                );
          }),
        );
      }),
    );

  const rpcCall = <A, E, F>(
    call: (client: Effect.Success<typeof rpc.client>) => Effect.Effect<A, E>,
    wrap: (cause: E) => F,
  ) => rpc.client.pipe(Effect.flatMap((client) => call(client).pipe(Effect.mapError(wrap))));
  const request =
    (operation: ThreadApiRequestError["operation"], threadId: ThreadId) => (cause: unknown) =>
      new ThreadApiRequestError({ operation, threadId, cause });

  return {
    snapshots,
    forkFromRun: Effect.fn("ThreadApi.forkFromRun")(function* ({ sourceThreadId, runId, title }) {
      const targetThreadId = yield* nextThreadId;
      yield* command(
        "forkFromRun",
        sourceThreadId,
      )(
        Operations.forkThreadFromRun({
          sourceThreadId,
          targetThreadId,
          runId,
          ...(title ? { title } : {}),
        }),
      );
      return targetThreadId;
    }),
    rewind: ({ threadId, checkpointId, scopeId, restoreFiles }) =>
      command(
        "rewind",
        threadId,
      )(Operations.revertThreadCheckpoint({ threadId, checkpointId, scopeId, restoreFiles })),
    cancelQueuedRun: ({ threadId, runId }) =>
      command("cancelQueuedRun", threadId)(Operations.cancelQueuedRun({ threadId, runId })),
    startQueuedRun: ({ threadId, runId, targetRunId }) =>
      command(
        "startQueuedRun",
        threadId,
      )(
        targetRunId === undefined
          ? Operations.resumeThreadQueue({ threadId, runId })
          : Operations.promoteQueuedRun({ threadId, queuedRunId: runId, targetRunId }),
      ),
    editQueuedRun: ({ threadId, runId, text }) =>
      command("editQueuedRun", threadId)(Operations.editQueuedRun({ threadId, runId, text })),
    resumeQueue: (threadId) =>
      command("resumeQueue", threadId)(Operations.resumeThreadQueue({ threadId })),
    resolveGuestMessage: ({ threadId, guestMessageId, decision }) =>
      command(
        "resolveGuest",
        threadId,
      )(
        Operations.resolveGuestMessage({
          threadId,
          guestMessageId,
          decision,
          creationSource: "web",
        }),
      ),
    closeGuestShare: (threadId) =>
      command("closeGuestShare", threadId)(Operations.closeGuestShare({ threadId })),
    loadEarlier: (threadId, range) => loadHistory(threadId, range),
    loadWork,
    // One subscription per checkout, shared with every other reader, as apps/web reads it.
    vcsStatus: (cwd) =>
      Stream.unwrap(
        Effect.map(environmentId, (environment) =>
          statuses
            .changes({ environmentId: environment, cwd })
            // The service resubscribes on a new session; the last status stays shown meanwhile.
            .pipe(Stream.catchCause(() => Stream.never)),
        ),
      ),
    refreshVcsStatus: (cwd) =>
      rpc.client.pipe(
        Effect.flatMap((client) => client[WS_METHODS.vcsRefreshStatus]({ cwd })),
        Effect.ignore,
      ),
    runGitAction: Effect.fn("ThreadApi.runGitAction")(function* ({ cwd, threadId, action }) {
      const client = yield* rpc.client;
      if (action === "init") {
        yield* client[WS_METHODS.vcsInit]({ cwd }).pipe(
          Effect.mapError(
            (cause) =>
              new ThreadApiRequestError({
                operation: "gitInit",
                threadId: threadId ?? undefined,
                cause,
              }),
          ),
        );
        return;
      }
      if (action === "pull") {
        yield* client[WS_METHODS.vcsPull]({ cwd }).pipe(
          Effect.mapError(
            (cause) =>
              new ThreadApiRequestError({
                operation: "pull",
                threadId: threadId ?? undefined,
                cause,
              }),
          ),
        );
        return;
      }
      yield* client[WS_METHODS.gitRunStackedAction]({
        actionId: yield* nextId("git-action"),
        cwd,
        action,
        ...(threadId === null ? {} : { threadId }),
      }).pipe(
        Stream.runDrain,
        Effect.mapError(
          (cause) =>
            new ThreadApiRequestError({
              operation: "gitAction",
              threadId: threadId ?? undefined,
              cause,
            }),
        ),
      );
    }),
    stopWatchingPullRequest: ({ threadId, host, repository, number }) =>
      command(
        "stopWatchingPullRequest",
        threadId,
      )(Operations.watchThreadPullRequest({ threadId, host, repository, number, watching: false })),
    threadRelations,
    prefetch,
    threadTitle: (threadId) =>
      shellThreads.pipe(
        Stream.map((list) => list.find((thread) => thread.id === threadId)?.title),
        Stream.changes,
        Stream.mapEffect((title) =>
          title !== undefined
            ? Effect.succeed(title)
            : titles.has(threadId)
              ? Effect.succeed(titles.get(threadId) ?? "")
              : lookUpTitles([threadId]).pipe(
                  Effect.map(() => titles.get(threadId) ?? ""),
                  Effect.orElseSucceed(() => ""),
                ),
        ),
        Stream.filter((title) => title.length > 0),
        Stream.changes,
      ),
    projectFavicon: (cwd, faviconPath) =>
      Stream.unwrap(
        Effect.map(environmentId, (environment) =>
          faviconUrls
            .changes({ environmentId: environment, cwd, faviconPath: faviconPath ?? null })
            // The server's "no icon file" placeholder 404s; apps/web shows the monogram instead.
            .pipe(
              Stream.map((url) => (url !== null && isProjectFaviconFallbackUrl(url) ? null : url)),
            ),
        ),
      ),
    vcsBranches: Effect.fn("ThreadApi.vcsBranches")(function* (cwd: string) {
      const client = yield* rpc.client;
      const result = yield* client[WS_METHODS.vcsListRefs]({ cwd }).pipe(
        Effect.mapError((cause) => new ThreadApiRequestError({ operation: "vcsBranches", cause })),
      );
      return result.refs.filter((ref) => ref.isRemote !== true).map((ref) => ref.name as string);
    }),
    // A few at a time per environment, so a thread of many images does not stall the socket.
    assetUrl: (resource) =>
      rpc.run(minter.mint({ resource })).pipe(
        Effect.map((result) => result.relativeUrl),
        Effect.mapError((cause) => new AssetUrlError({ resource: resource._tag, cause })),
      ),
    answerSecret: (input) =>
      rpcCall(
        (client) => client[WS_METHODS.secretsAnswerRequest](input),
        (cause) =>
          new RequestAnswerError({ request: "secret", turnItemId: input.turnItemId, cause }),
      ),
    answerFeedback: (input) =>
      rpcCall(
        (client) => client[WS_METHODS.agentFeedbackAnswerRequest](input),
        (cause) =>
          new RequestAnswerError({ request: "feedback", turnItemId: input.turnItemId, cause }),
      ),
    answerLink: (input) =>
      rpcCall(
        (client) => client[WS_METHODS.peerLinksAnswerRequest](input),
        (cause) => new RequestAnswerError({ request: "link", turnItemId: input.turnItemId, cause }),
      ).pipe(Effect.asVoid),
    turnItem: ({ threadId, itemId, revision }) =>
      rpcCall(
        (client) =>
          client[ORCHESTRATION_V2_WS_METHODS.getTurnItem]({
            threadId: threadId,
            itemId: itemId,
            revision,
          }),
        request("turnItem", threadId),
      ).pipe(Effect.map((result) => result.item as OrchestrationV2TurnItem | null)),
    mcpToolInfo: ({ threadId, itemId, name }) =>
      rpcCall(
        (client) => client[WS_METHODS.mcpAppsToolInfo]({ threadId, itemId, name }),
        request("mcpToolInfo", threadId),
      ),
    mcpSignInStart: (input) =>
      rpcCall(
        (client) => client[WS_METHODS.providerMcpSignInStart](input),
        request("mcpSignIn", input.threadId),
      ),
    mcpSignInComplete: (input) =>
      rpcCall(
        (client) => client[WS_METHODS.providerMcpSignInComplete](input),
        request("mcpSignIn", input.threadId),
      ),
    searchThread: (input) =>
      rpcCall(
        (client) => client[ORCHESTRATION_V2_WS_METHODS.searchThread](input),
        request("searchThread", input.threadId),
      ),
    writeProjectFile: ({ threadId, cwd, relativePath, contents }) =>
      rpcCall(
        (client) => client[WS_METHODS.projectsWriteFile]({ cwd, relativePath, contents }),
        request("writeProjectFile", threadId),
      ).pipe(Effect.asVoid),
    mcpCallTool: ({ threadId, itemId, name, arguments: args }) =>
      rpcCall(
        (client) => client[WS_METHODS.mcpAppsCallTool]({ threadId, itemId, name, arguments: args }),
        request("mcpCallTool", threadId),
      ),
    mcpReadResource: ({ threadId, itemId, uri }) =>
      rpcCall(
        (client) => client[WS_METHODS.mcpAppsReadResource]({ threadId, itemId, uri }),
        request("mcpReadResource", threadId),
      ),
    mcpUpdateModelContext: ({
      threadId,
      itemId,
      conversationThreadId,
      content,
      structuredContent,
    }) =>
      rpcCall(
        (client) =>
          client[WS_METHODS.mcpAppsUpdateModelContext]({
            threadId,
            itemId,
            conversationThreadId,
            ...(content === undefined ? {} : { content }),
            ...(structuredContent === undefined ? {} : { structuredContent }),
          }),
        request("mcpUpdateModelContext", threadId),
      ).pipe(Effect.asVoid),
    threadFacts: (threadId) =>
      Stream.unwrap(
        Effect.map(refOf(threadId), (ref) =>
          threads.changes(ref).pipe(
            Stream.filterMap((state) => Result.fromOption(state.data, () => undefined)),
            Stream.changesWith(
              (a, b) =>
                a.thread === b.thread &&
                a.runs === b.runs &&
                a.providerSessions === b.providerSessions &&
                a.providerThreads === b.providerThreads &&
                a.providerTurns === b.providerTurns &&
                a.visibleTurnItems === b.visibleTurnItems &&
                a.checkpoints === b.checkpoints &&
                a.checkpointScopes === b.checkpointScopes,
            ),
            Stream.map(ThreadDetailsData.deriveThreadFacts),
            Stream.changesWith(ThreadDetailsData.sameThreadFacts),
          ),
        ),
      ),
    runLineageAction: (action) => {
      const settle = <A, E>(effect: Effect.Effect<A, E>) =>
        effect.pipe(
          Effect.mapError(
            (cause) => new ThreadDetailsData.DetailsActionError({ action: action._tag, cause }),
          ),
          Effect.asVoid,
        );
      const operation =
        action._tag === "mergeBack"
          ? settle(
              rpc.run(
                Operations.mergeThreadBack({
                  sourceThreadId: action.threadId,
                  targetThreadId: action.targetThreadId,
                  runId: action.runId,
                }),
              ),
            )
          : action._tag === "stopSession"
            ? settle(rpc.run(Operations.stopThreadSession({ threadId: action.threadId })))
            : action._tag === "stopSubagent"
              ? settle(
                  rpc.run(
                    Operations.interruptThreadTurn({
                      threadId: action.threadId,
                      subagentId: action.subagentId,
                    }),
                  ),
                )
              : settle(
                  Effect.flatMap(rpc.client, (client) =>
                    client[ORCHESTRATION_V2_WS_METHODS.stopWorkflow]({
                      threadId: action.threadId,
                      subagentId: action.subagentId,
                    }),
                  ),
                );
      // After the thread's earlier changes, as apps/web's thread commands run.
      return Effect.flatMap(refOf(action.threadId), (ref) => queue.serial(ref, operation));
    },
    vcsRefs: ({ cwd, query }) =>
      Effect.flatMap(rpc.client, (client) =>
        client[WS_METHODS.vcsListRefs]({
          cwd,
          limit: 100,
          ...(query.length === 0 ? {} : { query, includeMatchingRemoteRefs: true }),
        }),
      ).pipe(
        Effect.mapError(
          (cause) => new ThreadDetailsData.DetailsActionError({ action: "listRefs", cause }),
        ),
      ),
    openInEditor: ({ cwd, editor }) =>
      Effect.flatMap(rpc.client, (client) =>
        client[WS_METHODS.shellOpenInEditor]({ cwd, editor }),
      ).pipe(
        Effect.mapError(
          (cause) => new ThreadDetailsData.DetailsActionError({ action: "openInEditor", cause }),
        ),
        Effect.asVoid,
      ),
  } satisfies ThreadApi["Service"];
});

export const layer = Layer.effect(ThreadApi, make);

/** Records every call; `snapshots` seeds a fixed timeline per thread for play tests. */
export const makeMemory = (options?: {
  readonly snapshots?: Readonly<Record<string, ThreadSnapshot>>;
  readonly calls?: Ref.Ref<ReadonlyArray<ThreadApiCall>>;
  /** A folder's git status; without it git is unavailable. */
  readonly vcs?: { readonly status: VcsStatusResult };
  readonly relations?: Readonly<Record<string, ThreadRelations>>;
  /** What the server's find answers; without it the search fails. */
  readonly search?: OrchestrationV2SearchThreadResult;
}) =>
  Layer.effect(
    ThreadApi,
    Effect.gen(function* () {
      const calls = options?.calls ?? (yield* Ref.make<ReadonlyArray<ThreadApiCall>>([]));
      const record = Effect.fn("ThreadApiMemory.record")(function* (call: ThreadApiCall) {
        yield* Ref.update(calls, (all) => [...all, call]);
      });
      const seeded = options?.snapshots;
      return {
        snapshots: seeded
          ? (threadId: ThreadId) => {
              const snapshot = seeded[threadId];
              return snapshot ? Stream.succeed(snapshot) : Stream.empty;
            }
          : null,
        forkFromRun: Effect.fn("ThreadApiMemory.forkFromRun")(function* ({
          sourceThreadId,
          runId,
        }) {
          yield* record({ _tag: "forkFromRun", threadId: sourceThreadId, runId });
          // The memory server mints the fork's id.
          return ThreadId.make(`fork-of-${sourceThreadId}`);
        }),
        rewind: ({ threadId, checkpointId, restoreFiles }) =>
          record({ _tag: "rewind", threadId, checkpointId, restoreFiles }),
        cancelQueuedRun: ({ threadId, runId }) =>
          record({ _tag: "cancelQueuedRun", threadId, runId }),
        startQueuedRun: ({ threadId, runId }) =>
          record({ _tag: "startQueuedRun", threadId, runId }),
        editQueuedRun: ({ threadId, runId, text }) =>
          record({ _tag: "editQueuedRun", threadId, runId, text }),
        resumeQueue: (threadId) => record({ _tag: "resumeQueue", threadId }),
        resolveGuestMessage: ({ threadId, guestMessageId, decision }) =>
          record({ _tag: "resolveGuestMessage", threadId, guestMessageId, decision }),
        closeGuestShare: (threadId) => record({ _tag: "closeGuestShare", threadId }),
        loadEarlier: (threadId, range) => record({ _tag: "loadEarlier", threadId, ...range }),
        loadWork: ({ threadId, anchorIds }) => record({ _tag: "loadWork", threadId, anchorIds }),
        vcsStatus: () =>
          options?.vcs
            ? Stream.succeed(options.vcs.status)
            : Stream.fail(new Environments.RpcUnavailableError()),
        runGitAction: () => Effect.void,
        refreshVcsStatus: () => Effect.void,
        stopWatchingPullRequest: () => Effect.void,
        threadRelations: (threadId) => {
          const relations = options?.relations?.[threadId];
          return relations ? Stream.succeed(relations) : Stream.empty;
        },
        vcsBranches: () => Effect.succeed([]),
        prefetch: () => Effect.void,
        projectFavicon: () => Stream.succeed(null),
        threadTitle: () => Stream.empty,
        assetUrl: () => Effect.fail(new Environments.RpcUnavailableError()),
        answerSecret: (input) => record({ _tag: "answerSecret", input }),
        answerFeedback: (input) => record({ _tag: "answerFeedback", input }),
        answerLink: (input) => record({ _tag: "answerLink", input }),
        turnItem: () => Effect.succeed(null),
        mcpToolInfo: () => Effect.fail(new Environments.RpcUnavailableError()),
        mcpCallTool: () => Effect.fail(new Environments.RpcUnavailableError()),
        mcpReadResource: () => Effect.fail(new Environments.RpcUnavailableError()),
        mcpUpdateModelContext: () => Effect.fail(new Environments.RpcUnavailableError()),
        mcpSignInStart: () => Effect.fail(new Environments.RpcUnavailableError()),
        mcpSignInComplete: () => Effect.fail(new Environments.RpcUnavailableError()),
        searchThread: () =>
          options?.search
            ? Effect.succeed(options.search)
            : Effect.fail(new Environments.RpcUnavailableError()),
        writeProjectFile: () => Effect.void,
        threadFacts: () => Stream.empty,
        runLineageAction: () => Effect.void,
        vcsRefs: () =>
          Effect.succeed({
            refs: [],
            isRepo: true,
            hasPrimaryRemote: false,
            nextCursor: null,
            totalCount: 0,
          }),
        openInEditor: () => Effect.void,
      } satisfies ThreadApi["Service"];
    }),
  );

export const layerMemory = makeMemory();
