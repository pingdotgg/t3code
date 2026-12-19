import {
  ThreadId,
  type OrchestrationV2SearchThreadResult,
  type ThreadHandoffOption,
  type VcsStatusResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { type ThreadSnapshot } from "../domain/thread/timeline.ts";
import { type ThreadRelations } from "../domain/thread/detailsData.ts";
import {
  EMPTY_SUBAGENTS_SUMMARY,
  type SubagentPane,
  type SubagentsPanelData,
  type SubagentsSummary,
} from "../domain/thread/subagentsOverview.ts";
import { type WorktreeSetupState } from "../domain/thread/worktreeSetup.ts";
import { type BackgroundWork } from "../domain/thread/backgroundWork.ts";
import * as Environments from "./Environments.ts";
import {
  type MintedAsset,
  type ThreadApiCall,
  ThreadApi,
  ThreadApiRequestError,
  type UserMessageSource,
} from "./ThreadApi.ts";

/** Records every call; `snapshots` seeds a fixed timeline per thread for play tests. */
export const makeMemory = (options?: {
  readonly snapshots?: Readonly<Record<string, ThreadSnapshot>>;
  readonly calls?: Ref.Ref<ReadonlyArray<ThreadApiCall>>;
  /** A folder's git status; without it git is unavailable. */
  readonly vcs?: { readonly status: VcsStatusResult };
  readonly relations?: Readonly<Record<string, ThreadRelations>>;
  readonly subagentsSummary?: Readonly<Record<string, SubagentsSummary>>;
  readonly subagentPanes?: Readonly<Record<string, SubagentPane>>;
  /** The Subagents tab's rows, by thread; each family read answers the next one. */
  readonly subagentsPanel?: Readonly<Record<string, ReadonlyArray<SubagentsPanelData>>>;
  /** What the server's find answers; without it the search fails. */
  readonly search?: OrchestrationV2SearchThreadResult;
  /** What the server's progressive find streams; without it the search fails. */
  readonly searchStream?: ReadonlyArray<OrchestrationV2SearchThreadResult>;
  /** Why checking out a branch fails; without it the checkout lands on the branch asked for. */
  readonly switchRefFailure?: string;
  /** Each thread's worktree setup; without one a thread has none. */
  readonly worktreeSetup?: Readonly<Record<string, WorktreeSetupState>>;
  /** User messages the projection holds, found by message id or by the run they start. */
  readonly userMessages?: ReadonlyArray<UserMessageSource & { readonly runId?: string }>;
  /** Asset URLs by attachment id; others are unavailable. */
  readonly assetUrls?: Readonly<Record<string, string>>;
  /** The proof an attachment's MCP app document carries; without it the server is too old. */
  readonly mcpAppDocumentProof?: string;
  /** Minted host media by path, with the image size the server read; others are unavailable. */
  readonly mediaFiles?: Readonly<Record<string, MintedAsset>>;
  /** Host media whose successive mints answer in turn, the last one repeating. */
  readonly mediaFileMints?: Readonly<Record<string, ReadonlyArray<MintedAsset>>>;
  /** The machines a thread could move to; without them it has none. */
  readonly handoffOptions?: ReadonlyArray<ThreadHandoffOption>;
  /** Threads that open beside the thread (subagents, side chats) or are gone; others open in place. */
  readonly relatedThreads?: Readonly<Record<string, "side" | "gone">>;
  /** Each thread's pending background work; without it a thread has none. */
  readonly backgroundWork?: Readonly<Record<string, BackgroundWork>>;
}) =>
  Layer.effect(
    ThreadApi,
    Effect.gen(function* () {
      const calls = options?.calls ?? (yield* Ref.make<ReadonlyArray<ThreadApiCall>>([]));
      const mintCounts = new Map<string, number>();
      const panelReads = new Map<string, number>();
      const nextMint = (path: string) => {
        const mints = options?.mediaFileMints?.[path];
        if (mints === undefined) return undefined;
        const count = mintCounts.get(path) ?? 0;
        mintCounts.set(path, count + 1);
        return mints[Math.min(count, mints.length - 1)];
      };
      const record = Effect.fn("ThreadApiMemory.record")(function* (call: ThreadApiCall) {
        yield* Ref.update(calls, (all) => [...all, call]);
      });
      const seeded = options?.snapshots;
      let storedSecrets = 0;
      return {
        snapshots: seeded
          ? (threadId: ThreadId) => {
              const snapshot = seeded[threadId];
              // A thread not seeded never loads, as one whose load has not answered.
              return snapshot ? Stream.succeed(snapshot) : Stream.never;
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
        reorderQueuedRun: ({ threadId, runId, beforeRunId }) =>
          record({ _tag: "reorderQueuedRun", threadId, runId, beforeRunId }),
        startQueuedRun: ({ threadId, runId }) =>
          record({ _tag: "startQueuedRun", threadId, runId }),
        editQueuedRun: ({ threadId, runId, text, edit }) =>
          record({ _tag: "editQueuedRun", threadId, runId, text, ...(edit ? { edit } : {}) }),
        userMessage: ({ messageId, runId }) =>
          Effect.succeed(
            options?.userMessages?.find((message) =>
              messageId === undefined ? message.runId === runId : message.messageId === messageId,
            ) ?? null,
          ),
        resumeQueue: (threadId) => record({ _tag: "resumeQueue", threadId }),
        resumeThread: ({ threadId, runId, queueHeld }) =>
          record({ _tag: "resumeThread", threadId, runId, queueHeld }),
        worktreeSetup: (threadId) => Stream.succeed(options?.worktreeSetup?.[threadId] ?? null),
        cancelWorktreeSetup: (threadId) =>
          record({ _tag: "cancelWorktreeSetup", threadId }).pipe(Effect.as(true)),
        retryWorkspacePreparation: ({ threadId, runId }) =>
          record({ _tag: "retryWorkspacePreparation", threadId, runId }),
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
        checkedOutBranch: () => Effect.succeed(options?.vcs?.status.refName ?? null),
        stopWatchingPullRequest: () => Effect.void,
        threadRelations: (threadId) => {
          const relations = options?.relations?.[threadId];
          // A live query entry: a thread with no relations yet waits rather than ending.
          return relations ? Stream.succeed(relations) : Stream.never;
        },
        subagentsSummary: (threadId) =>
          Stream.succeed(options?.subagentsSummary?.[threadId] ?? EMPTY_SUBAGENTS_SUMMARY),
        subagentPane: (threadId) => Stream.succeed(options?.subagentPanes?.[threadId] ?? null),
        subagentsPanel: ({ threadId }) =>
          Stream.suspend(() => {
            const reads = options?.subagentsPanel?.[threadId] ?? [];
            const count = panelReads.get(threadId) ?? 0;
            panelReads.set(threadId, count + 1);
            const read = reads[Math.min(count, reads.length - 1)];
            return read === undefined ? Stream.never : Stream.succeed(read);
          }),
        vcsBranches: () => Effect.succeed([]),
        prefetch: () => Effect.void,
        projectFavicon: () => Stream.succeed(null),
        threadTitle: () => Stream.empty,
        relatedThreadOpen: ({ threadId }) =>
          Effect.succeed(options?.relatedThreads?.[threadId] ?? "thread"),
        assetUrl: (resource) => {
          const url =
            resource._tag === "attachment"
              ? options?.assetUrls?.[resource.attachmentId]
              : undefined;
          return url === undefined
            ? Effect.fail(new Environments.RpcUnavailableError())
            : Effect.succeed(url);
        },
        mintedAsset: Effect.fn("ThreadApiMemory.mintedAsset")(function* (resource) {
          const mint = resource._tag === "media-file" ? nextMint(resource.path) : undefined;
          const url =
            mint !== undefined
              ? mint.url
              : resource._tag === "attachment"
                ? options?.assetUrls?.[resource.attachmentId]
                : resource._tag === "media-file"
                  ? options?.mediaFiles?.[resource.path]?.url
                  : undefined;
          const imageDimensions =
            resource._tag === "media-file"
              ? options?.mediaFiles?.[resource.path]?.imageDimensions
              : undefined;
          const proof = resource._tag === "attachment" ? options?.mcpAppDocumentProof : undefined;
          if (url === undefined) return yield* new Environments.RpcUnavailableError();
          return (
            mint ??
            (proof !== undefined
              ? { url, mcpAppDocumentProof: proof }
              : imageDimensions === undefined
                ? { url }
                : { url, imageDimensions })
          );
        }),
        absoluteAssetUrl: () => Effect.fail(new Environments.RpcUnavailableError()),
        answerSecret: (input) => record({ _tag: "answerSecret", input }),
        storePastedSecret: ({ threadId }) =>
          record({ _tag: "storePastedSecret", threadId }).pipe(
            Effect.map(() => ({
              file: `/state/secrets/files/${(++storedSecrets).toString(16).padStart(32, "0")}`,
            })),
          ),
        answerFeedback: (input) => record({ _tag: "answerFeedback", input }),
        answerLink: (input) => record({ _tag: "answerLink", input }),
        turnItem: () => Effect.succeed(null),
        mcpToolInfo: () => Effect.fail(new Environments.RpcUnavailableError()),
        mcpCallTool: () => Effect.fail(new Environments.RpcUnavailableError()),
        mcpReadResource: () => Effect.fail(new Environments.RpcUnavailableError()),
        mcpUpdateModelContext: () => Effect.fail(new Environments.RpcUnavailableError()),
        mcpSignInStart: () => Effect.fail(new Environments.RpcUnavailableError()),
        mcpSignInComplete: () => Effect.fail(new Environments.RpcUnavailableError()),
        mcpSignedInAt: () => Stream.make(null),
        searchThread: () =>
          options?.search
            ? Effect.succeed(options.search)
            : Effect.fail(new Environments.RpcUnavailableError()),
        searchThreadStream: () =>
          options?.searchStream
            ? Stream.fromIterable(options.searchStream)
            : Stream.fail(new Environments.RpcUnavailableError()),
        switchRef: ({ cwd, refName }) =>
          record({ _tag: "switchRef", cwd, refName }).pipe(
            Effect.andThen(
              options?.switchRefFailure === undefined
                ? Effect.succeed(refName)
                : Effect.fail(
                    new ThreadApiRequestError({
                      operation: "switchRef",
                      cause: new Error(options.switchRefFailure),
                    }),
                  ),
            ),
          ),
        cancelThreadHandoff: (threadId, turnItemId, handoffId) =>
          record({
            _tag: "handoff",
            threadId,
            action: "cancel",
            ...(turnItemId === undefined ? {} : { turnItemId }),
            ...(handoffId === undefined ? {} : { handoffId }),
          }),
        threadHandoffOptions: () => Effect.succeed(options?.handoffOptions ?? []),
        startThreadHandoff: (input) =>
          record({ _tag: "startHandoff", input }).pipe(
            Effect.as({
              state: "departing" as const,
              handoffId: "handoff-1",
              environmentId: input.environmentId,
              label: "",
            }),
          ),
        adoptThreadHandoff: (threadId) => record({ _tag: "handoff", threadId, action: "adopt" }),
        writeProjectFile: () => Effect.void,
        threadFacts: () => Stream.never,
        threadTaskList: () => Stream.never,
        threadSubagents: () => Stream.never,
        backgroundWork: (threadId) => {
          const work = options?.backgroundWork?.[threadId];
          return work === undefined
            ? Stream.never
            : Stream.concat(Stream.succeed(work), Stream.never);
        },
        stopBackgroundWork: () => Effect.void,
        runStop: () => Stream.never,
        forceStop: () => Effect.succeed({ outcome: "killed" as const, sharedWithThreadIds: [] }),
        goal: () => Stream.never,
        commandOutput: () => Stream.never,
        syncPhase: () => Stream.never,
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
        taskFolder: () => Effect.succeed(null),
        projectFolders: () => Effect.succeed([]),
        addTaskFolderRepository: () => Effect.never,
        moveThreadCheckout: () => Effect.void,
      } satisfies ThreadApi["Service"];
    }),
  );

export const layerMemory = makeMemory();
