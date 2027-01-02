import { EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import * as Operations from "@t3tools/client-runtime/operations";
import {
  AssetUrlMinter,
  ProjectFaviconUrls,
  resolveAssetUrl,
} from "@t3tools/client-runtime/state/assets";
import { EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import type { ProviderDrivers } from "@t3tools/client-runtime/state/thread-execution";
import {
  applyCommandOutputFrame,
  EMPTY_COMMAND_OUTPUT,
} from "@t3tools/client-runtime/state/command-output";
import {
  EnvironmentThreads,
  type EnvironmentThreadState,
  makeRunStopSelector,
  makeThreadStructureSelector,
  isThreadCatchingUp,
  resolveThreadSyncPhase,
  selectThreadShell,
  ThreadCommandQueue,
  threadErrorText,
  type ThreadSyncPhase,
} from "@t3tools/client-runtime/state/threads";
import { VcsStatuses } from "@t3tools/client-runtime/state/vcs";
import {
  holdWorktreeSetupSnapshot,
  type HeldWorktreeSetup,
} from "@t3tools/client-runtime/worktree-setup";
import { sideThreadKindOf } from "@t3tools/client-runtime/side-thread";
import {
  CheckpointId,
  CheckpointScopeId,
  GuestMessageId,
  RunId,
  ThreadId,
  TurnItemId,
  type GuestShareId,
  type MessageId,
  type EnvironmentId,
  type RunAttemptId,
} from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2SearchThreadInput,
  type OrchestrationV2SearchThreadResult,
  type OrchestrationV2TurnItem,
  type OrchestrationV2Subagent,
  type OrchestrationV2ForceStopThreadResult,
  type OrchestrationV2ProviderGoal,
  type OrchestrationV2ThreadHandoff,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS, type ThreadHandoffOption } from "@t3tools/contracts/rpc";
import { type AgentFeedbackAnswerInput } from "@t3tools/contracts/agentFeedback";
import { type ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { type OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { type GitStackedAction, type VcsStatusResult } from "@t3tools/contracts/git";
import { type AssetImageDimensions, type AssetResource } from "@t3tools/contracts/assets";
import { type McpAppCallToolResult, type McpAppToolInfo } from "@t3tools/contracts/mcpApps";
import {
  type ProviderMcpSignInCompleteInput,
  type ProviderMcpSignInCompleteResult,
  type ProviderMcpSignInStartInput,
  type ProviderMcpSignInStartResult,
} from "@t3tools/contracts/provider";
import { type PeerLinkRequestAnswerInput } from "@t3tools/contracts/peerLink";
import { type SecretRequestAnswerInput } from "@t3tools/contracts/secretRequest";
import { type SecretReference } from "@t3tools/contracts/secretReference";
import type { M } from "gt-i18n";
import type { ToolCallVisibility } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { projectThreadSnapshot, type ThreadSnapshot } from "../domain/thread/timeline.ts";
import type { CommandOutput, RunStop } from "../domain/thread/threadNow.ts";
import {
  projectBackgroundWork,
  sameBackgroundWork,
  type BackgroundWork,
} from "../domain/thread/backgroundWork.ts";
import {
  followsWorktreeSetup,
  resolveWorktreeSetupState,
  type WorktreeSetupState,
} from "../domain/thread/worktreeSetup.ts";
import {
  deriveThreadRelations,
  type RemoteShell,
  lineageWithTitles,
  untitledLineage,
  type ThreadRelations,
} from "../domain/thread/detailsData.ts";
import * as ThreadDetailsData from "../domain/thread/detailsData.ts";
import {
  excludedSubagentChildIds,
  hasSettledDelegatedChild,
} from "@t3tools/client-runtime/state/thread-subagents";
import {
  deriveSubagentPane,
  deriveSubagentsPanel,
  deriveSubagentsSummary,
  descendantSubagentShells,
  type FamilyRead,
  hiddenThreadIds,
  sameSubagentsSummary,
  type SubagentPane,
  type SubagentsPanelData,
  type SubagentsSummary,
} from "../domain/thread/subagentsOverview.ts";
import { findLatestTaskList, type TaskList } from "../components/thread/details/taskList.ts";
import type { EditorId } from "@t3tools/contracts/editor";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { TaskFolder, WorkspaceFolder } from "@t3tools/contracts/workspaceFolders";
import type { VcsListRefsResult } from "@t3tools/contracts/git";
import { nextId, nextMessageId, nextThreadId } from "../lib/clientIds.ts";
import * as Environments from "./Environments.ts";
import { lazyCachedProjectFavicon } from "./ProjectFavicons.ts";
import * as ServerConfig from "./ServerConfig.ts";
import * as T3Rpc from "./T3Rpc.ts";

/** A thread's sync line, and why a thread with no messages yet could not load them. */
export interface ThreadSyncStatus {
  readonly phase: ThreadSyncPhase;
  /** The load error in the source language; `threadErrorText` translates it. */
  readonly loadError: string | null;
}

export type ThreadApiCall =
  | { readonly _tag: "forkFromRun"; readonly threadId: ThreadId; readonly runId: RunId }
  | {
      readonly _tag: "rewind";
      readonly threadId: ThreadId;
      readonly checkpointId: CheckpointId;
      readonly restoreFiles: boolean;
    }
  | { readonly _tag: "cancelQueuedRun"; readonly threadId: ThreadId; readonly runId: RunId }
  | {
      readonly _tag: "reorderQueuedRun";
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly beforeRunId: RunId | null;
    }
  | { readonly _tag: "startQueuedRun"; readonly threadId: ThreadId; readonly runId: RunId }
  | {
      readonly _tag: "editQueuedRun";
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly text: string;
      readonly edit?: QueuedRunEdit | undefined;
    }
  | { readonly _tag: "resumeQueue"; readonly threadId: ThreadId }
  | {
      readonly _tag: "resumeThread";
      readonly threadId: ThreadId;
      readonly runId: RunId | null;
      readonly queueHeld: boolean;
    }
  | { readonly _tag: "cancelWorktreeSetup"; readonly threadId: ThreadId }
  | {
      readonly _tag: "retryWorkspacePreparation";
      readonly threadId: ThreadId;
      readonly runId: RunId;
    }
  | {
      readonly _tag: "resolveGuestMessage";
      readonly threadId: ThreadId;
      readonly guestMessageId: GuestMessageId;
      readonly decision: "send" | "dismiss";
    }
  | {
      readonly _tag: "closeGuestShare";
      readonly threadId: ThreadId;
      readonly shareId: GuestShareId;
    }
  | ({ readonly _tag: "loadEarlier"; readonly threadId: ThreadId } & EarlierHistoryRange)
  | {
      readonly _tag: "loadWork";
      readonly threadId: ThreadId;
      readonly anchorIds: ReadonlyArray<string>;
    }
  | { readonly _tag: "answerSecret"; readonly input: SecretRequestAnswerInput }
  /** The key itself is never recorded. */
  | { readonly _tag: "storePastedSecret"; readonly threadId: ThreadId }
  | { readonly _tag: "answerFeedback"; readonly input: AgentFeedbackAnswerInput }
  | { readonly _tag: "answerLink"; readonly input: PeerLinkRequestAnswerInput }
  | { readonly _tag: "switchRef"; readonly cwd: string; readonly refName: string }
  | {
      readonly _tag: "handoff";
      readonly threadId: ThreadId;
      readonly action: "cancel" | "adopt";
      readonly turnItemId?: TurnItemId;
      readonly handoffId?: string;
    }
  | { readonly _tag: "startHandoff"; readonly input: ThreadHandoffStartInput };

/** Where a thread link opens a thread of this environment: see `ThreadApi.relatedThreadOpen`. */
export const RelatedThreadOpen = Schema.Literals(["side", "thread", "gone"]);
export type RelatedThreadOpen = typeof RelatedThreadOpen.Type;

// apps/web RELATED_THREAD_SHELL_WAIT_MS: a just-launched child can reach a timeline before its shell.
const RELATED_THREAD_SHELL_WAIT = "1 second";

/** apps/web threadHandoffEnvironment.start: the machine, and the project and request it answers. */
export interface ThreadHandoffStartInput {
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId;
  readonly turnItemId?: TurnItemId;
}

/**
 * Which older turns to load: the next page by default, the page around `throughEntryId` (a
 * message or item id) when it is far back, leaving a gap, or the gap before `gapSeamItemId`.
 */
export interface EarlierHistoryRange {
  readonly throughEntryId?: string;
  readonly gapSeamItemId?: string;
  /** With `throughEntryId`: the target's run, whose deferred turn opens instead of every one. */
  readonly runId?: RunId | null;
  /** Every turn back to the thread's start. */
  readonly throughStart?: boolean;
}

/**
 * A queued message's full replacement, as apps/web's queued edit saves it: its attachments (kept
 * ones and new uploads) and context records. Without one, an edit changes the text only.
 */
export interface QueuedRunEdit {
  readonly messageId: MessageId;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context: OrchestrationMessageContext;
}

/** A user message as the thread's projection holds it, for editing or rewinding to it. */
export interface UserMessageSource {
  readonly messageId: MessageId;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context: OrchestrationMessageContext | undefined;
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
  reorderQueuedRun: "Move queued message failed",
  startQueuedRun: "Send queued message failed",
  editQueuedRun: "Edit queued message failed",
  resumeQueue: "Resume queue failed",
  resumeThread: "Could not resume thread.",
  cancelWorktreeSetup: "Cancel worktree setup failed",
  retryWorkspacePreparation: "Retry failed",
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
  switchRef: "Switch checkout failed",
  cancelHandoff: "Cancel move failed",
  adoptHandoff: "Adopt thread failed",
  handoffOptions: "Load machines failed",
  startHandoff: "Move thread failed",
  stopBackgroundWork: "Failed to stop background work.",
  forceStop: "Could not force stop the agent",
  commandOutput: "Couldn't load output",
} as const;

export class ThreadApiRequestError extends Schema.TaggedError<ThreadApiRequestError>()(
  "ThreadApiRequestError",
  {
    operation: Schema.Literals([
      "forkFromRun",
      "rewind",
      "cancelQueuedRun",
      "reorderQueuedRun",
      "startQueuedRun",
      "editQueuedRun",
      "resumeQueue",
      "resumeThread",
      "cancelWorktreeSetup",
      "retryWorkspacePreparation",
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
      "switchRef",
      "cancelHandoff",
      "adoptHandoff",
      "handoffOptions",
      "startHandoff",
      "stopBackgroundWork",
      "forceStop",
      "commandOutput",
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
/** The server kept no pasted key. Its cause is dropped: it can quote the key. */
export class StorePastedSecretError extends Schema.TaggedError<StorePastedSecretError>()(
  "StorePastedSecretError",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return "Could not secure the pasted key";
  }
}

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

/** A minted asset URL, and the image's size when the server read one. */
export interface MintedAsset {
  readonly url: string;
  readonly expiresAt?: number;
  readonly fileRevision?: string;
  readonly imageDimensions?: AssetImageDimensions;
  /** What an MCP app's served document must present to get the host bridge. */
  readonly mcpAppDocumentProof?: string;
}

/** What a view's rows are projected for: its "Tool calls in chat" and the message a citation reveals. */
export interface SnapshotDisplay {
  readonly visibility?: ToolCallVisibility;
  readonly revealedMessageId?: string;
  /** Labs: brief background updates fold once a newer reply replaces them. */
  readonly foldBackgroundUpdates?: boolean;
}

export class ThreadApi extends Context.Service<
  ThreadApi,
  {
    /** Rich timeline snapshots; null means the caller falls back to `T3Server.threadStream`. */
    readonly snapshots:
      | ((threadId: ThreadId, display?: SnapshotDisplay) => Stream.Stream<ThreadSnapshot>)
      | null;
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
    /** Moves a queued run before `beforeRunId`, or to the end with null. */
    readonly reorderQueuedRun: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly beforeRunId: RunId | null;
    }) => Effect.Effect<void, RequestError>;
    /** Starts a queued run, or with `targetRunId` steers it into that active turn. */
    readonly startQueuedRun: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly targetRunId?: RunId | undefined;
      /** Consent to stop only this attempt of the active turn, for a skill it cannot steer in. */
      readonly restartForSkillAttemptId?: RunAttemptId | undefined;
    }) => Effect.Effect<void, RequestError>;
    readonly editQueuedRun: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly text: string;
      readonly edit?: QueuedRunEdit | undefined;
    }) => Effect.Effect<void, RequestError>;
    /** A user message of the open thread, by its id or by the queued run it starts. */
    readonly userMessage: (input: {
      readonly threadId: ThreadId;
      readonly messageId?: string | undefined;
      readonly runId?: RunId | undefined;
    }) => Effect.Effect<UserMessageSource | null, Environments.ClientError>;
    readonly resumeQueue: (threadId: ThreadId) => Effect.Effect<void, RequestError>;
    /**
     * apps/web's useComposerResume: continues the interrupted run `runId` (else only releases the
     * held queue), then releases a held queue.
     */
    readonly resumeThread: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId | null;
      readonly queueHeld: boolean;
      readonly runtimeMode: RuntimeMode;
    }) => Effect.Effect<void, RequestError>;
    /**
     * The thread's worktree setup as its timeline shows it, live (apps/web useWorktreeSetup);
     * null while it has none to show. Subscribes only while the thread may have one.
     */
    readonly worktreeSetup: (
      threadId: ThreadId,
    ) => Stream.Stream<WorktreeSetupState | null, Environments.ClientError>;
    /** Stops a running setup; false when it had already ended. */
    readonly cancelWorktreeSetup: (threadId: ThreadId) => Effect.Effect<boolean, RequestError>;
    /** Prepares the run's worktree again after its preparation failed or was cancelled. */
    readonly retryWorkspacePreparation: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
    }) => Effect.Effect<void, RequestError>;
    /** Sends a guest's waiting message as a turn, or dismisses it. */
    readonly resolveGuestMessage: (input: {
      readonly threadId: ThreadId;
      readonly guestMessageId: GuestMessageId;
      readonly decision: "send" | "dismiss";
    }) => Effect.Effect<void, RequestError>;
    /** Ends the guest link the owner saw; a newer one on the thread stays open. */
    readonly closeGuestShare: (
      threadId: ThreadId,
      shareId: GuestShareId,
    ) => Effect.Effect<void, RequestError>;
    /** A folder's git status, local first and then with its remote and pull request, live. */
    /** Asks the server to read the folder's git status again; `vcsStatus` streams the result. */
    readonly refreshVcsStatus: (cwd: string) => Effect.Effect<void>;
    /** Re-reads the folder's local status: the branch checked out now, or null if unknown. */
    readonly checkedOutBranch: (cwd: string) => Effect.Effect<string | null>;
    /**
     * `withFiles` asks for the working tree's file list, which statuses leave out otherwise.
     * `includeRemote: false` reads the remote and pull request only from the server's cache.
     */
    readonly vcsStatus: (
      cwd: string,
      options?: { readonly withFiles?: boolean; readonly includeRemote?: boolean },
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
    /** apps/web ChatView's subagent facts: the Subagents tab's availability, dot and offer keys. */
    readonly subagentsSummary: (
      threadId: ThreadId,
    ) => Stream.Stream<SubagentsSummary, Environments.ClientError>;
    /**
     * apps/web ThreadSubagentsPanel's rows. `family` is the server's `shellThreadFamilies`: its
     * shell leaves idle subagents out, so the thread's family is read for each shell generation.
     */
    readonly subagentsPanel: (input: {
      readonly threadId: ThreadId;
      readonly family: boolean;
      readonly m: M;
    }) => Stream.Stream<SubagentsPanelData, Environments.ClientError>;
    /**
     * apps/web SideThreadPane's subagent header, from the child's shell and its parent's record
     * of it; null for a side chat or a thread the shell does not list.
     */
    readonly subagentPane: (threadId: ThreadId) => Stream.Stream<SubagentPane | null>;
    /** A thread's title from the environment's shell, or looked up once when the shell omits it. */
    readonly threadTitle: (threadId: ThreadId) => Stream.Stream<string>;
    /**
     * How apps/web onOpenRelatedThread opens a thread of this environment, from its shell: "side"
     * for a subagent or side chat, "gone" when it was deleted or the live shell no longer lists
     * it. A thread the shell has not synced yet is waited for briefly. `shellOmitsChildren` is
     * the server's `shellThreadFamilies`: such a shell can leave idle subagents out.
     */
    readonly relatedThreadOpen: (input: {
      readonly threadId: ThreadId;
      readonly shellOmitsChildren: boolean;
    }) => Effect.Effect<RelatedThreadOpen>;
    /** The project's own icon file, shared with the sidebar's; null when it has none. */
    /** The folder's icon: `faviconPath` when the project names one, else the one the server finds. */
    readonly projectFavicon: (
      cwd: string,
      faviconPath?: string | null,
    ) => Stream.Stream<string | null>;
    /**
     * apps/web's background-work roster: commands and subagents still running after their run
     * ended, each with the turn item that started it.
     */
    readonly backgroundWork: (
      threadId: ThreadId,
    ) => Stream.Stream<BackgroundWork, Environments.ClientError>;
    /** apps/web's interrupt from the work line: stops the thread's background work. */
    readonly stopBackgroundWork: (threadId: ThreadId) => Effect.Effect<void, RequestError>;
    /**
     * apps/web's runStopAtom: a Stop the provider has not finished, and whether it stopped
     * answering. A Stop of background work counts only while that work is still pending.
     */
    readonly runStop: (
      threadId: ThreadId,
    ) => Stream.Stream<RunStop | null, Environments.ClientError>;
    /** Force stop for an agent that no longer answers Stop; `runId` is the run that ignored it. */
    readonly forceStop: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
    }) => Effect.Effect<OrchestrationV2ForceStopThreadResult, RequestError>;
    /** The thread's provider goal, from its shell. */
    readonly goal: (
      threadId: ThreadId,
    ) => Stream.Stream<OrchestrationV2ProviderGoal | null, Environments.ClientError>;
    /** A command item's output, live while it runs, then its final tail. */
    readonly commandOutput: (input: {
      readonly threadId: ThreadId;
      readonly itemId: TurnItemId;
    }) => Stream.Stream<CommandOutput, RequestError>;
    /**
     * Whether the thread's messages load, sync or failed to (apps/web resolveThreadSyncPhase), with
     * why a thread with no messages yet could not load them.
     */
    readonly syncPhase: (
      threadId: ThreadId,
    ) => Stream.Stream<ThreadSyncStatus | null, Environments.ClientError>;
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
    /** `assetUrl` with the image's size when the server read it, as apps/web's AssetUrlState. */
    readonly mintedAsset: (
      resource: AssetResource,
    ) => Effect.Effect<MintedAsset, AssetUrlError | Environments.ClientError>;
    /**
     * apps/web openFileInPreview's address: an absolute URL on the environment's own origin, so
     * the integrated browser loads it wherever the environment runs.
     */
    readonly absoluteAssetUrl: (
      resource: AssetResource,
    ) => Effect.Effect<string, AssetUrlError | Environments.ClientError>;
    readonly answerSecret: (
      input: SecretRequestAnswerInput,
    ) => Effect.Effect<void, RequestAnswerError | Environments.ClientError>;
    /** Keeps a key pasted into the composer in an owner-only file and answers with its path. */
    /** A typed key, or one read through a secret provider when the server takes references. */
    readonly storePastedSecret: (
      input:
        | { readonly threadId: ThreadId; readonly value: string }
        | { readonly threadId: ThreadId; readonly reference: SecretReference },
    ) => Effect.Effect<{ readonly file: string }, StorePastedSecretError>;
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
    /**
     * When the environment last reported `server` signed in for the thread, in epoch milliseconds,
     * until the app reloads: a sign-in notice no newer than it reads as signed in.
     */
    readonly mcpSignedInAt: (threadId: ThreadId, server: string) => Stream.Stream<number | null>;
    /** The server's find over the whole thread, loaded history or not. */
    readonly searchThread: (
      input: OrchestrationV2SearchThreadInput,
    ) => Effect.Effect<OrchestrationV2SearchThreadResult, RequestError>;
    /**
     * The server's progressive find (`threadFindProgressive`): the first match at once, then the
     * count as it grows, ending with the result marked complete.
     */
    readonly searchThreadStream: (
      input: OrchestrationV2SearchThreadInput,
    ) => Stream.Stream<OrchestrationV2SearchThreadResult, RequestError>;
    /** Checks out `refName` in `cwd`; the branch it landed on, when the server names it. */
    readonly switchRef: (input: {
      readonly cwd: string;
      readonly refName: string;
    }) => Effect.Effect<string | null, RequestError>;
    /**
     * "Keep it here": cancels a move waiting on the thread's turn. With `turnItemId` it declines
     * that agent request instead. With `handoffId` it clears that failed move, so its notice
     * closes on every client.
     */
    readonly cancelThreadHandoff: (
      threadId: ThreadId,
      turnItemId?: TurnItemId,
      handoffId?: string,
    ) => Effect.Effect<void, RequestError>;
    /** The linked machines the thread could move to, each with why it can't when it can't. */
    readonly threadHandoffOptions: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ThreadHandoffOption>, RequestError>;
    /** Starts moving the thread; the move it started, which the thread's `handoff` then follows. */
    readonly startThreadHandoff: (
      input: ThreadHandoffStartInput,
    ) => Effect.Effect<OrchestrationV2ThreadHandoff, RequestError>;
    /** Makes a thread moved here over a limited link an ordinary thread of this environment. */
    readonly adoptThreadHandoff: (threadId: ThreadId) => Effect.Effect<void, RequestError>;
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
    /** The agent's latest task list, for the details card; null while it has none. */
    readonly threadTaskList: (
      threadId: ThreadId,
    ) => Stream.Stream<TaskList | null, Environments.ClientError>;
    /** The thread's subagent rows, such as a workflow's coordinator for its opening block. */
    readonly threadSubagents: (
      threadId: ThreadId,
    ) => Stream.Stream<ReadonlyArray<OrchestrationV2Subagent>, Environments.ClientError>;
    /** Merge back, disconnect or stop, run after the thread's earlier changes. */
    readonly runLineageAction: (
      action: ThreadDetailsData.LineageAction,
    ) => Effect.Effect<void, ThreadDetailsData.DetailsActionError>;
    /** A page of a checkout's refs matching `query`, for the details card's branch picker. */
    readonly vcsRefs: (input: {
      readonly cwd: string;
      readonly query: string;
      /** Where the next page starts, from the previous page's `nextCursor`. */
      readonly cursor?: number;
    }) => Effect.Effect<VcsListRefsResult, ThreadDetailsData.DetailsActionError>;
    /** Opens a folder in any editor the server detected, or its file manager. */
    readonly openInEditor: (input: {
      readonly cwd: string;
      readonly editor: EditorId;
      /** Opens `cwd` as named, rather than reading a trailing `:12` as a line to go to. */
      readonly exactPath?: boolean;
    }) => Effect.Effect<void, ThreadDetailsData.DetailsActionError>;
    /** The task folder a thread's worktree belongs to, with each repository's worktree. */
    readonly taskFolder: (
      worktreePath: string,
    ) => Effect.Effect<TaskFolder | null, ThreadDetailsData.DetailsActionError>;
    /** A project's tracked folders with what is on disk now. */
    readonly projectFolders: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<WorkspaceFolder>, ThreadDetailsData.DetailsActionError>;
    /** Gives a thread's task folder a worktree of one more tracked repository. */
    readonly addTaskFolderRepository: (input: {
      readonly threadId: ThreadId;
      readonly repositoryPath: string;
    }) => Effect.Effect<TaskFolder, ThreadDetailsData.DetailsActionError>;
    /**
     * Points a thread at another checkout, as apps/web's branch picker does. The server refuses a
     * move that would end the agent's background work.
     */
    readonly moveThreadCheckout: (input: {
      readonly threadId: ThreadId;
      readonly branch: string | null;
      readonly worktreePath: string | null;
    }) => Effect.Effect<void, ThreadDetailsData.DetailsActionError>;
  }
>()("@t3tools/web-effect/services/ThreadApi") {}

const sameProviderDrivers = (a: ProviderDrivers | undefined, b: ProviderDrivers | undefined) =>
  a === b ||
  (a !== undefined &&
    b !== undefined &&
    a.length === b.length &&
    a.every(
      (provider, index) =>
        provider.instanceId === b[index]?.instanceId &&
        provider.driver === b[index]?.driver &&
        provider.displayName === b[index]?.displayName,
    ));

const make = Effect.gen(function* () {
  const rpc = yield* T3Rpc.T3Rpc;
  const shells = yield* EnvironmentShells.EnvironmentShells;
  const threads = yield* EnvironmentThreads.EnvironmentThreads;
  const queue = yield* ThreadCommandQueue.ThreadCommandQueue;
  const statuses = yield* VcsStatuses.VcsStatuses;
  const faviconUrls = yield* ProjectFaviconUrls.ProjectFaviconUrls;
  const minter = yield* AssetUrlMinter.AssetUrlMinter;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const hiddenTags = serverConfig.config.pipe(ServerConfig.hiddenThreadTagChanges);
  // apps/web's providersByEnvironment for a starting run's name; only a name change re-projects.
  const providerDrivers: Stream.Stream<ProviderDrivers | undefined> = Stream.concat(
    Stream.succeed(undefined),
    serverConfig.config.pipe(
      ServerConfig.selectConfig(["providers"], (config) =>
        config.providers.map(({ instanceId, driver, displayName }) => ({
          instanceId,
          driver,
          displayName,
        })),
      ),
    ),
  ).pipe(Stream.changesWith(sameProviderDrivers));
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

  // client-runtime's mcpSignedInAtom: the latest sign-in per thread and server.
  const mcpSignIns = yield* SubscriptionRef.make<ReadonlyMap<string, number>>(new Map());
  const markMcpSignedIn = (
    input: { readonly threadId: ThreadId; readonly server: string },
    signedInAt: string,
  ) =>
    SubscriptionRef.update(mcpSignIns, (all) => {
      const key = JSON.stringify([input.threadId, input.server]);
      return new Map(all).set(key, Math.max(all.get(key) ?? 0, Date.parse(signedInAt)));
    });

  // One projection per (projection, history, failures, visibility): socket ticks that change only
  // the status or sequence reuse the rows.
  const projected = new WeakMap<
    object,
    {
      readonly history: EnvironmentThreadState["history"];
      readonly failed: ReadonlySet<string> | undefined;
      readonly visibility: ToolCallVisibility;
      readonly foldBackgroundUpdates: boolean;
      readonly revealed: string | undefined;
      readonly providers: ProviderDrivers | undefined;
      readonly catchingUp: boolean;
      readonly snapshot: ThreadSnapshot;
    }
  >();
  const snapshotOf = (
    state: EnvironmentThreadState,
    failed: ReadonlySet<string> | undefined,
    { visibility = "showAll", revealedMessageId, foldBackgroundUpdates = false }: SnapshotDisplay,
    providers: ProviderDrivers | undefined,
  ): ThreadSnapshot | null => {
    if (Option.isNone(state.data)) return null;
    const projection = state.data.value;
    const catchingUp = isThreadCatchingUp(state);
    const hit = projected.get(projection);
    // A resumed thread comes back with a copy of its history, so compare what the rows read.
    if (
      hit !== undefined &&
      hit.failed === failed &&
      hit.visibility === visibility &&
      hit.foldBackgroundUpdates === foldBackgroundUpdates &&
      hit.revealed === revealedMessageId &&
      hit.providers === providers &&
      hit.catchingUp === catchingUp &&
      hit.history.hasMoreHistory === state.history.hasMoreHistory &&
      hit.history.loading === state.history.loading &&
      hit.history.error === state.history.error &&
      hit.history.gaps === state.history.gaps
    )
      return hit.snapshot;
    const snapshot = projectThreadSnapshot(
      projection,
      {
        hasEarlier: state.history.hasMoreHistory,
        loadingEarlier: state.history.loading,
        earlierError: state.history.error,
        gaps: state.history.gaps,
        catchingUp,
        ...(failed === undefined ? {} : { failedWork: failed }),
      },
      visibility,
      revealedMessageId,
      providers,
      foldBackgroundUpdates,
    );
    projected.set(projection, {
      history: state.history,
      failed,
      visibility,
      foldBackgroundUpdates,
      revealed: revealedMessageId,
      providers,
      catchingUp,
      snapshot,
    });
    return snapshot;
  };

  // The service's current state comes first, in this tick: a thread still in the shared cache
  // (kept, prefetched or resumed) paints without waiting on the socket.
  const snapshots = (
    threadId: ThreadId,
    display: SnapshotDisplay = {},
  ): Stream.Stream<ThreadSnapshot> =>
    Stream.unwrap(
      Effect.map(refOf(threadId), (ref) =>
        Stream.zipLatestAll(
          threads.changes(ref),
          SubscriptionRef.changes(failedWork).pipe(
            Stream.map((all) => all.get(threadId)),
            Stream.changes,
          ),
          providerDrivers,
        ).pipe(
          Stream.filterMap(([state, failed, providers]) =>
            Result.fromNullishOr(snapshotOf(state, failed, display, providers), () => undefined),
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
      // Hold the live subscription briefly so an immediate click attaches without re-subscribing.
      Stream.mapEffect(() => Effect.sleep("300 millis")),
      Stream.runDrain,
      Effect.timeout("30 seconds"),
      Effect.ignore,
      Effect.ensuring(Effect.sync(() => prefetching.delete(threadId))),
      // In the caller's turn: a press must reach the cache and socket before the click's render.
      Effect.forkDetach({ startImmediately: true }),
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

  // Titles of related threads neither the projection nor the shell names, looked up once each;
  // "" once a lookup answered without it, which proves the thread is gone.
  const titles = new Map<ThreadId, string>();
  const withTitles = (relations: ThreadRelations, pending: boolean) =>
    lineageWithTitles(relations, titles, pending);
  const lookUpTitles = Effect.fn("ThreadApi.lookUpTitles")(function* (
    missing: ReadonlyArray<ThreadId>,
  ) {
    const client = yield* rpc.client;
    const found = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadTitles]({
      threadIds: missing,
    }).pipe(Effect.option);
    if (Option.isNone(found)) return;
    const byId = new Map<string, string>(Object.entries(found.value));
    for (const id of missing) titles.set(id, byId.get(id) ?? "");
  });

  // A remote task's title asked of its connected environment when its shell lacks the thread;
  // "" once asked and not found, so it is asked once.
  const remoteTitles = new Map<string, string>();
  const remoteTitleKey = (environment: EnvironmentId, threadId: string) =>
    `${environment}\u0000${threadId}`;
  const lookUpRemoteTitles = (
    environments: Environments.Environments["Service"],
    environment: EnvironmentId,
    missing: ReadonlyArray<ThreadId>,
  ) =>
    environments.rpc(environment).client.pipe(
      Effect.flatMap((client) =>
        client[ORCHESTRATION_V2_WS_METHODS.getThreadTitles]({ threadIds: missing }),
      ),
      Effect.orElseSucceed(() => ({})),
      Effect.map((found) => {
        const byId = new Map<string, string>(Object.entries(found));
        for (const id of missing) {
          remoteTitles.set(remoteTitleKey(environment, id), byId.get(id) ?? "");
        }
      }),
    );
  const connectedTo = (environment: EnvironmentId) =>
    Stream.unwrap(
      Effect.map(
        Effect.serviceOption(Environments.Environments),
        Option.match({
          onNone: () => Stream.succeed(Option.none<Environments.Environments["Service"]>()),
          onSome: (environments) =>
            environments.entries.pipe(
              Stream.map((entries) =>
                entries.some(
                  (entry) => entry.environmentId === environment && entry.phase === "connected",
                ),
              ),
              Stream.changes,
              Stream.map((connected) => (connected ? Option.some(environments) : Option.none())),
            ),
        }),
      ),
    );

  // apps/web reads a remote task's thread from the shell of its environment this client keeps,
  // for its title and whether a follow-up has it at work again; only those threads count. The
  // read is quiet: opening the card never starts that environment's shell sync.
  const remoteShellsOf = (
    projection: OrchestrationV2ThreadProjection,
  ): Stream.Stream<ReadonlyMap<string, RemoteShell>> => {
    const children = new Map<EnvironmentId, Set<string>>();
    for (const { remoteChild } of projection.subagents) {
      if (remoteChild === undefined) continue;
      const ids = children.get(remoteChild.environmentId) ?? new Set<string>();
      ids.add(remoteChild.threadId);
      children.set(remoteChild.environmentId, ids);
    }
    if (children.size === 0) return Stream.succeed(new Map());
    const titlesOf = (environment: EnvironmentId, ids: ReadonlySet<string>) =>
      new Map(
        [...ids].flatMap((id) => {
          const title = remoteTitles.get(remoteTitleKey(environment, id));
          return title ? [[id, title] as const] : [];
        }),
      );
    return Stream.zipLatestAll(
      ...[...children].map(([environment, ids]) =>
        Stream.zipLatest(
          shells.quietChanges(environment).pipe(
            Stream.map((state) => ({
              live: state.status === "live",
              threads: Option.match(state.snapshot, {
                onNone: () => [],
                onSome: (snapshot) => snapshot.threads.filter((thread) => ids.has(thread.id)),
              }),
            })),
            Stream.changesWith(
              (a, b) =>
                a.live === b.live &&
                a.threads.length === b.threads.length &&
                a.threads.every((thread, index) => thread === b.threads[index]),
            ),
          ),
          connectedTo(environment),
        ).pipe(
          // apps/web asks the connected environment for a title its shell doesn't have.
          Stream.switchMap(([shell, connected]) => {
            const entry = () => ({ environment, ...shell, titles: titlesOf(environment, ids) });
            const missing = [...ids].flatMap((id) =>
              shell.threads.some((thread) => thread.id === id) ||
              remoteTitles.has(remoteTitleKey(environment, id))
                ? []
                : [ThreadId.make(id)],
            );
            const now = Stream.sync(entry);
            return Option.isNone(connected) || missing.length === 0
              ? now
              : Stream.concat(
                  now,
                  Stream.fromEffect(lookUpRemoteTitles(connected.value, environment, missing)).pipe(
                    Stream.map(entry),
                  ),
                );
          }),
        ),
      ),
    ).pipe(
      Stream.map(
        (entries) =>
          new Map(
            entries.map(({ environment, live, threads, titles }) => [
              environment,
              { live, threads, titles },
            ]),
          ),
      ),
    );
  };

  const threadRelations = (
    threadId: ThreadId,
  ): Stream.Stream<ThreadRelations, Environments.ClientError> =>
    Stream.unwrap(
      Effect.map(refOf(threadId), (ref) => {
        const exclude = excludedChildren();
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
        return structure.pipe(
          Stream.switchMap((projection) =>
            Stream.zipLatestAll(
              shellThreads,
              remoteShellsOf(projection),
              hiddenTags,
              // Only a settled family read proves a settled child missing from the shells is gone.
              hasSettledDelegatedChild(projection)
                ? familyRows(ref.environmentId, threadId, true)
                : Stream.succeed(null),
              shells.changes(ref.environmentId),
            ).pipe(
              Stream.map(([list, remote, tags, family, state]) =>
                deriveThreadRelations(
                  projection,
                  list,
                  remote,
                  hiddenThreadIds(ref.environmentId, list, tags),
                  exclude({
                    projection,
                    descendants: list,
                    read: family?.read ?? null,
                    loaded: list.length > 0,
                    removals: state.removedAt,
                  }),
                ),
              ),
            ),
          ),
          Stream.switchMap((relations) => {
            const missing = untitledLineage(relations).filter((id) => !titles.has(id));
            const now = Stream.succeed(withTitles(relations, missing.length > 0));
            return missing.length === 0
              ? now
              : Stream.concat(
                  now,
                  Stream.fromEffect(lookUpTitles(missing)).pipe(
                    Stream.map(() => withTitles(relations, false)),
                  ),
                );
          }),
        );
      }),
    );

  /**
   * apps/web's excludedSubagentIdsAtom for one subscription: it remembers what it excluded, so a
   * replaced connection's pending family read keeps archived children out. A null read: no family
   * is needed, so nothing is excluded.
   */
  const excludedChildren = () => {
    let previous: ReadonlySet<ThreadId> | null = null;
    return (input: {
      readonly projection: Pick<OrchestrationV2ThreadProjection, "subagents">;
      readonly descendants: ReadonlyArray<OrchestrationV2ThreadShell>;
      readonly read: FamilyRead | null;
      readonly loaded: boolean;
      readonly removals: ReadonlyMap<ThreadId, number>;
    }) => {
      if (input.read === null) return null;
      previous = excludedSubagentChildIds({
        subagents: input.projection.subagents,
        presentIds: new Set(input.descendants.map((shell) => shell.id)),
        familySettled: input.read === "settled" && input.loaded,
        removals: input.removals,
        previous,
      });
      return previous;
    };
  };

  // The parent's structure without its streamed tokens, as the relations read it.
  const subagentStructure = (ref: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }) =>
    threads.changes(ref).pipe(
      Stream.filterMap((state) => Result.fromOption(state.data, () => undefined)),
      Stream.changesWith(
        (a, b) =>
          a.thread === b.thread &&
          a.runs === b.runs &&
          a.subagents === b.subagents &&
          a.contextTransfers === b.contextTransfers,
      ),
    );

  const subagentsSummary = (threadId: ThreadId) =>
    Stream.unwrap(
      Effect.map(refOf(threadId), (ref) => {
        const exclude = excludedChildren();
        return subagentStructure(ref).pipe(
          Stream.switchMap((projection) =>
            Stream.zipLatestAll(
              shells.changes(ref.environmentId),
              remoteShellsOf(projection),
              // Only a settled family read proves a settled child missing from the shells is gone.
              hasSettledDelegatedChild(projection)
                ? familyRows(ref.environmentId, threadId, true)
                : Stream.succeed(null),
            ).pipe(
              Stream.map(([state, remote, family]) => {
                const list = Option.match(state.snapshot, {
                  onNone: () => [],
                  onSome: (snapshot) => snapshot.threads,
                });
                const descendants = descendantSubagentShells(list, threadId);
                return deriveSubagentsSummary({
                  projection,
                  shell: list.find((thread) => thread.id === threadId) ?? null,
                  descendants,
                  reopenedRemoteTaskIds: ThreadDetailsData.reopenedRemoteTasks(projection, remote),
                  excludedChildIds: exclude({
                    projection,
                    descendants,
                    read: family?.read ?? null,
                    loaded: Option.isSome(state.snapshot),
                    removals: state.removedAt,
                  }),
                });
              }),
            ),
          ),
          Stream.changesWith(sameSubagentsSummary),
        );
      }),
    );

  const familyRows = (
    environment: EnvironmentId,
    threadId: ThreadId,
    family: boolean,
  ): Stream.Stream<{
    readonly read: FamilyRead;
    readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly sequence: number;
  }> =>
    family
      ? shells.changes(environment).pipe(
          Stream.map((state) => state.generation),
          Stream.changes,
          // Generation 0 is the cached shell; a read for it would be thrown away.
          Stream.switchMap((generation) =>
            Stream.concat(
              Stream.succeed({ read: "pending" as const, threads: [], sequence: 0 }),
              generation === 0
                ? Stream.empty
                : Stream.fromEffect(
                    Effect.flatMap(rpc.client, (client) =>
                      client[ORCHESTRATION_V2_WS_METHODS.getThreadFamily]({ threadId }),
                    ).pipe(
                      Effect.match({
                        onFailure: () => ({ read: "failed" as const, threads: [], sequence: 0 }),
                        onSuccess: (read) => ({
                          read: "settled" as const,
                          threads: read.threads,
                          sequence: read.snapshotSequence,
                        }),
                      }),
                    ),
                  ),
            ),
          ),
        )
      : Stream.succeed({ read: "settled" as const, threads: [], sequence: 0 });

  const subagentsPanel = (input: {
    readonly threadId: ThreadId;
    readonly family: boolean;
    readonly m: M;
  }) =>
    Stream.unwrap(
      Effect.map(refOf(input.threadId), (ref) => {
        const exclude = excludedChildren();
        return subagentStructure(ref).pipe(
          Stream.switchMap((projection) =>
            Stream.zipLatestAll(
              shells.changes(ref.environmentId),
              familyRows(ref.environmentId, input.threadId, input.family),
              remoteShellsOf(projection),
              hiddenTags,
            ).pipe(
              Stream.map(([state, family, remote, tags]) => {
                const list = Option.match(state.snapshot, {
                  onNone: () => [],
                  onSome: (snapshot) => snapshot.threads,
                });
                // Shell rows win: deltas carry every change, and a family copy from before the
                // shell removed a thread is stale.
                const present = new Set(list.map((thread) => thread.id));
                const merged = [
                  ...list,
                  ...family.threads.filter(
                    (thread) =>
                      !present.has(thread.id) &&
                      (state.removedAt.get(thread.id) ?? -1) <= family.sequence,
                  ),
                ];
                const descendants = descendantSubagentShells(merged, input.threadId);
                return deriveSubagentsPanel({
                  projection,
                  shell: list.find((thread) => thread.id === input.threadId) ?? null,
                  descendants,
                  reopenedRemoteTaskIds: ThreadDetailsData.reopenedRemoteTasks(projection, remote),
                  read: family.read,
                  excludedChildIds: exclude({
                    projection,
                    descendants,
                    read: family.read,
                    loaded: Option.isSome(state.snapshot),
                    removals: state.removedAt,
                  }),
                  hidden: hiddenThreadIds(ref.environmentId, merged, tags),
                  m: input.m,
                });
              }),
            ),
          ),
        );
      }),
    );

  const subagentPane = (threadId: ThreadId): Stream.Stream<SubagentPane | null> =>
    Stream.unwrap(
      Effect.map(refOf(threadId), (ref) =>
        shells.changes(ref.environmentId).pipe(
          Stream.map((state) =>
            Option.match(state.snapshot, {
              onNone: () => null,
              onSome: (snapshot) =>
                snapshot.threads.find((thread) => thread.id === threadId) ?? null,
            }),
          ),
          Stream.changes,
          Stream.switchMap((child) => {
            if (child === null || child.lineage.sideChat === true) return Stream.succeed(null);
            const parentId = child.lineage.parentThreadId;
            const records =
              parentId === null
                ? Stream.succeed<ReadonlyArray<OrchestrationV2Subagent>>([])
                : threads.changes({ environmentId: ref.environmentId, threadId: parentId }).pipe(
                    Stream.map((state) =>
                      Option.match(state.data, {
                        onNone: () => [],
                        onSome: (projection) => projection.subagents,
                      }),
                    ),
                    Stream.changes,
                  );
            return records.pipe(Stream.map((subagents) => deriveSubagentPane(subagents, child)));
          }),
          Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
        ),
      ),
    );

  const rpcCall = <A, E, F>(
    call: (client: Effect.Success<typeof rpc.client>) => Effect.Effect<A, E>,
    wrap: (cause: E) => F,
  ) => rpc.client.pipe(Effect.flatMap((client) => call(client).pipe(Effect.mapError(wrap))));
  const request =
    (operation: ThreadApiRequestError["operation"], threadId: ThreadId) => (cause: unknown) =>
      new ThreadApiRequestError({ operation, threadId, cause });

  const shellOf = (ref: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId }) =>
    shells.changes(ref.environmentId).pipe(
      Stream.map((state) => selectThreadShell(Option.getOrNull(state.snapshot), ref)),
      Stream.changes,
    );

  const backgroundWork = (threadId: ThreadId) =>
    Stream.unwrap(
      Effect.map(refOf(threadId), (ref) =>
        Stream.zipLatest(
          threads.changes(ref).pipe(
            Stream.map((state) => Option.getOrNull(state.data)),
            Stream.changes,
          ),
          shells
            .changes(ref.environmentId)
            .pipe(Stream.map((state) => Option.getOrNull(state.snapshot))),
        ).pipe(
          Stream.map(([projection, snapshot]) =>
            projectBackgroundWork(projection, selectThreadShell(snapshot, ref), (threadId) =>
              selectThreadShell(snapshot, { environmentId: ref.environmentId, threadId }),
            ),
          ),
          Stream.changesWith(sameBackgroundWork),
        ),
      ),
    );

  const syncPhase = (threadId: ThreadId) =>
    Stream.unwrap(
      Effect.map(refOf(threadId), (ref) =>
        Stream.zipLatest(threads.changes(ref), shellOf(ref)).pipe(
          Stream.map(([state, shell]): ThreadSyncStatus | null => {
            const phase = resolveThreadSyncPhase({
              detailExists: Option.isSome(state.data),
              // apps/web falls back to a shell built from the detail when the list lacks it.
              shellExists: shell !== null || Option.isSome(state.data),
              status: state.status,
              hasError: Option.isSome(state.error),
            });
            if (phase === null) return null;
            // apps/web ChatView's threadLoadError: once any message loaded, the line says sync.
            const loadError =
              phase === "failed" && Option.isNone(state.data) && Option.isSome(state.error)
                ? threadErrorText(state.error.value)
                : null;
            return { phase, loadError };
          }),
          Stream.changesWith((a, b) => a?.phase === b?.phase && a?.loadError === b?.loadError),
        ),
      ),
    );

  const runStop = (threadId: ThreadId) =>
    Stream.unwrap(
      Effect.map(refOf(threadId), (ref) => {
        const select = makeRunStopSelector();
        // Read from the structure, which holds through streamed text, so a chunk skips the check.
        const structure = makeThreadStructureSelector();
        return Stream.zipLatest(
          threads.changes(ref).pipe(
            Stream.map((state) => {
              const projection = Option.getOrNull(state.data);
              return select(
                structure(
                  projection === null ? null : { environmentId: ref.environmentId, projection },
                )?.projection ?? null,
              );
            }),
            Stream.changes,
          ),
          backgroundWork(threadId).pipe(
            Stream.map((work) => work.length > 0),
            Stream.changes,
          ),
        ).pipe(
          // A background Stop matters only while that work is still pending.
          Stream.map(([stop, pending]): RunStop | null =>
            stop === null || (stop.background && !pending) ? null : stop,
          ),
          Stream.changes,
        );
      }),
    );

  const goal = (threadId: ThreadId) =>
    Stream.unwrap(
      Effect.map(refOf(threadId), (ref) =>
        shellOf(ref).pipe(
          Stream.map((shell) => shell?.goal ?? null),
          Stream.changesWith(
            (left, right) =>
              left === right ||
              (left !== null && right !== null && JSON.stringify(left) === JSON.stringify(right)),
          ),
        ),
      ),
    );

  const commandOutput = ({ threadId, itemId }: { threadId: ThreadId; itemId: TurnItemId }) =>
    Stream.unwrap(
      rpc.client.pipe(
        Effect.map((client) =>
          client[ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput]({ threadId, itemId }),
        ),
      ),
    ).pipe(
      Stream.mapError(request("commandOutput", threadId)),
      Stream.scan(() => EMPTY_COMMAND_OUTPUT, applyCommandOutputFrame),
      // `scan` emits its seed first; skipping it keeps the output "loading" until the first frame.
      Stream.filter((view) => view !== EMPTY_COMMAND_OUTPUT),
      Stream.map((view): CommandOutput => ({
        text: view.output.text,
        truncated: view.output.truncated,
        ...(view.savedOutputPath === undefined ? {} : { savedOutputPath: view.savedOutputPath }),
        running: view.running,
      })),
    );

  return {
    snapshots,
    backgroundWork,
    runStop,
    forceStop: ({ threadId, runId }) =>
      rpcCall(
        (client) => client[ORCHESTRATION_V2_WS_METHODS.forceStopThread]({ threadId, runId }),
        request("forceStop", threadId),
      ),
    goal,
    commandOutput,
    stopBackgroundWork: (threadId) =>
      command("stopBackgroundWork", threadId)(Operations.interruptThreadTurn({ threadId })),
    syncPhase,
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
    reorderQueuedRun: ({ threadId, runId, beforeRunId }) =>
      command(
        "reorderQueuedRun",
        threadId,
      )(Operations.reorderQueuedRun({ threadId, runId, beforeRunId })),
    startQueuedRun: ({ threadId, runId, targetRunId, restartForSkillAttemptId }) =>
      command(
        "startQueuedRun",
        threadId,
      )(
        targetRunId === undefined
          ? Operations.resumeThreadQueue({ threadId, runId })
          : Operations.promoteQueuedRun({
              threadId,
              queuedRunId: runId,
              targetRunId,
              ...(restartForSkillAttemptId === undefined ? {} : { restartForSkillAttemptId }),
            }),
      ),
    editQueuedRun: ({ threadId, runId, text, edit }) =>
      command(
        "editQueuedRun",
        threadId,
      )(
        Operations.editQueuedRun({
          threadId,
          runId,
          text,
          ...(edit === undefined ? {} : { edit }),
        }),
      ),
    userMessage: ({ threadId, messageId, runId }) =>
      Effect.flatMap(refOf(threadId), (ref) =>
        threads.changes(ref).pipe(
          Stream.filterMap((state) => Result.fromOption(state.data, () => undefined)),
          Stream.runHead,
        ),
      ).pipe(
        Effect.map((projection) => {
          if (Option.isNone(projection)) return null;
          const { messages, runs } = projection.value;
          const id = messageId ?? runs.find((run) => run.id === runId)?.userMessageId;
          const message = messages.find((candidate) => candidate.id === id);
          return message === undefined
            ? null
            : {
                messageId: message.id,
                text: message.text,
                attachments: message.attachments ?? [],
                context: message.context,
              };
        }),
      ),
    resumeQueue: (threadId) =>
      command("resumeQueue", threadId)(Operations.resumeThreadQueue({ threadId })),
    resumeThread: Effect.fn("ThreadApi.resumeThread")(function* ({
      threadId,
      runId,
      queueHeld,
      runtimeMode,
    }) {
      const resume = command("resumeThread", threadId);
      if (runId !== null) {
        const messageId = yield* nextMessageId;
        yield* resume(
          Operations.startThreadTurn({
            threadId,
            manualContinuationOfRunId: runId,
            message: { messageId, role: "user", text: "", attachments: [] },
            runtimeMode,
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            dispatchMode: "start",
          }),
        );
      }
      if (runId === null || queueHeld) {
        yield* resume(Operations.resumeThreadQueue({ threadId }));
      }
    }),
    worktreeSetup: (threadId) =>
      Stream.unwrap(
        Effect.map(refOf(threadId), (ref) => {
          const projections = threads.changes(ref).pipe(
            Stream.filterMap((state) => Result.fromOption(state.data, () => undefined)),
            Stream.changesWith(
              (a, b) =>
                a.thread === b.thread &&
                a.runs === b.runs &&
                a.turnItems === b.turnItems &&
                a.messages === b.messages,
            ),
          );
          // The server drops a finished setup; holding it keeps its result in the timeline.
          const live = rpc
            .follow((client) =>
              client[WS_METHODS.subscribeWorktreeSetup]({ threadId, includeProjectCheck: true }),
            )
            .pipe(
              Stream.scan(() => null as HeldWorktreeSetup | null, holdWorktreeSetupSnapshot),
              Stream.map((held) => held?.snapshot ?? null),
              // `follow` resubscribes on the next session; the last setup stays shown meanwhile.
              Stream.catchCause(() => Stream.never),
            );
          const setup = projections.pipe(
            Stream.map(followsWorktreeSetup),
            Stream.changes,
            Stream.switchMap((follows) => (follows ? live : Stream.succeed(null))),
          );
          return Stream.zipLatest(setup, projections).pipe(
            Stream.map(([snapshot, projection]) => resolveWorktreeSetupState(snapshot, projection)),
            Stream.changesWith(
              (a, b) =>
                a === b ||
                (a !== null &&
                  b !== null &&
                  a.snapshot === b.snapshot &&
                  a.handedOff === b.handedOff &&
                  a.blocksSend === b.blocksSend),
            ),
          );
        }),
      ),
    cancelWorktreeSetup: Effect.fn("ThreadApi.cancelWorktreeSetup")(function* (threadId) {
      const client = yield* rpc.client;
      const result = yield* client[WS_METHODS.worktreeSetupCancel]({ threadId }).pipe(
        Effect.mapError(request("cancelWorktreeSetup", threadId)),
      );
      return result.cancelled;
    }),
    retryWorkspacePreparation: ({ threadId, runId }) =>
      command(
        "retryWorkspacePreparation",
        threadId,
      )(Operations.retryWorkspacePreparation({ threadId, runId })),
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
    closeGuestShare: (threadId, shareId) =>
      command("closeGuestShare", threadId)(Operations.closeGuestShare({ threadId, shareId })),
    loadEarlier: (threadId, range) => loadHistory(threadId, range),
    loadWork,
    // One subscription per checkout, shared with every other reader, as apps/web reads it.
    vcsStatus: (cwd, options) =>
      Stream.unwrap(
        Effect.map(environmentId, (environment) =>
          statuses
            .changes({
              environmentId: environment,
              cwd,
              ...(options?.withFiles === true ? { omitWorkingTreeFiles: false } : {}),
              ...(options?.includeRemote === false ? { includeRemote: false } : {}),
            })
            // The service resubscribes on a new session; the last status stays shown meanwhile.
            .pipe(Stream.catchCause(() => Stream.never)),
        ),
      ),
    refreshVcsStatus: (cwd) =>
      rpc.client.pipe(
        Effect.flatMap((client) => client[WS_METHODS.vcsRefreshStatus]({ cwd, omitResult: true })),
        Effect.ignore,
      ),
    checkedOutBranch: (cwd) =>
      rpc.client.pipe(
        Effect.flatMap((client) => client[WS_METHODS.vcsRefreshStatus]({ cwd, localOnly: true })),
        Effect.map((status) => ("omitted" in status ? null : status.refName)),
        Effect.orElseSucceed(() => null),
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
    subagentsSummary,
    subagentsPanel,
    subagentPane,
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
    relatedThreadOpen: Effect.fn("ThreadApi.relatedThreadOpen")(function* ({
      threadId,
      shellOmitsChildren,
    }) {
      const ref = yield* refOf(threadId);
      const reads = shells.changes(ref.environmentId).pipe(
        Stream.map((state) => ({
          live: state.status === "live",
          shell: selectThreadShell(Option.getOrNull(state.snapshot), ref),
        })),
      );
      const read = Stream.runHead(reads);
      let seen = yield* read;
      if (
        !shellOmitsChildren &&
        Option.isSome(seen) &&
        seen.value.live &&
        seen.value.shell === null
      ) {
        const synced = yield* reads.pipe(
          Stream.filter((next) => next.shell !== null),
          Stream.runHead,
          Effect.timeoutOption(RELATED_THREAD_SHELL_WAIT),
          Effect.map(Option.flatten),
        );
        seen = Option.isSome(synced) ? synced : yield* read;
      }
      const live = Option.isSome(seen) && seen.value.live;
      const shell = Option.isSome(seen) ? seen.value.shell : null;
      if (shell === null ? !shellOmitsChildren && live : shell.deletedAt !== null) return "gone";
      return sideThreadKindOf(shell) === null ? "thread" : "side";
    }),
    projectFavicon: (cwd, faviconPath) =>
      Stream.unwrap(
        Effect.map(environmentId, (environment) => {
          const target = { environmentId: environment, cwd, faviconPath: faviconPath ?? null };
          return lazyCachedProjectFavicon(target, faviconUrls.changes(target));
        }),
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
    mintedAsset: (resource) =>
      rpc.run(minter.mint({ resource })).pipe(
        Effect.map((result): MintedAsset => ({
          url: result.relativeUrl,
          expiresAt: result.expiresAt,
          ...(result.fileRevision === undefined ? {} : { fileRevision: result.fileRevision }),
          ...(result.imageDimensions === undefined
            ? {}
            : { imageDimensions: result.imageDimensions }),
          ...(result.mcpAppDocumentProof === undefined
            ? {}
            : { mcpAppDocumentProof: result.mcpAppDocumentProof }),
        })),
        Effect.mapError((cause) => new AssetUrlError({ resource: resource._tag, cause })),
      ),
    absoluteAssetUrl: (resource) =>
      rpc
        .run(
          Effect.gen(function* () {
            const result = yield* minter.mint({ resource });
            const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
            const prepared = yield* SubscriptionRef.get(supervisor.prepared);
            const url = Option.flatMapNullishOr(prepared, (connection) =>
              resolveAssetUrl(connection.httpBaseUrl, result.relativeUrl),
            );
            return yield* Effect.fromOption(url);
          }),
        )
        .pipe(Effect.mapError((cause) => new AssetUrlError({ resource: resource._tag, cause }))),
    answerSecret: (input) =>
      rpcCall(
        (client) => client[WS_METHODS.secretsAnswerRequest](input),
        (cause) =>
          new RequestAnswerError({ request: "secret", turnItemId: input.turnItemId, cause }),
      ),
    storePastedSecret: (input) =>
      rpc.client.pipe(
        Effect.flatMap((client) => client[WS_METHODS.secretsStorePasted](input)),
        // A typed key's failure can quote it; a provider read's says what to fix, like a locked vault.
        Effect.mapError((cause) =>
          "reference" in input
            ? new StorePastedSecretError({ cause })
            : new StorePastedSecretError(),
        ),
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
      ).pipe(
        Effect.tap((result) =>
          result.signedInAt === null ? Effect.void : markMcpSignedIn(input, result.signedInAt),
        ),
      ),
    mcpSignInComplete: (input) =>
      rpcCall(
        (client) => client[WS_METHODS.providerMcpSignInComplete](input),
        request("mcpSignIn", input.threadId),
      ).pipe(Effect.tap((result) => markMcpSignedIn(input, result.signedInAt))),
    mcpSignedInAt: (threadId, server) =>
      SubscriptionRef.changes(mcpSignIns).pipe(
        Stream.map((all) => all.get(JSON.stringify([threadId, server])) ?? null),
        Stream.changes,
      ),
    searchThread: (input) =>
      rpcCall(
        (client) => client[ORCHESTRATION_V2_WS_METHODS.searchThread](input),
        request("searchThread", input.threadId),
      ),
    searchThreadStream: (input) =>
      Stream.unwrap(
        Effect.map(rpc.client, (client) =>
          client[ORCHESTRATION_V2_WS_METHODS.searchThreadStream](input),
        ),
      ).pipe(
        // apps/web's threadFindProgressive ends once a result is complete.
        Stream.takeUntil((result) => result.complete !== false),
        Stream.mapError(request("searchThread", input.threadId)),
      ),
    switchRef: ({ cwd, refName }) =>
      rpcCall(
        (client) => client[WS_METHODS.vcsSwitchRef]({ cwd, refName }),
        (cause) => new ThreadApiRequestError({ operation: "switchRef", cause }),
      ).pipe(Effect.map((result) => result.refName)),
    cancelThreadHandoff: (threadId, turnItemId, handoffId) =>
      rpcCall(
        (client) =>
          client[WS_METHODS.threadHandoffCancel]({
            threadId,
            ...(turnItemId === undefined ? {} : { turnItemId }),
            ...(handoffId === undefined ? {} : { handoffId }),
          }),
        request("cancelHandoff", threadId),
      ).pipe(Effect.asVoid),
    threadHandoffOptions: (threadId) =>
      rpcCall(
        (client) => client[WS_METHODS.threadHandoffOptions]({ threadId }),
        request("handoffOptions", threadId),
      ).pipe(Effect.map((result) => result.options)),
    startThreadHandoff: (input) =>
      rpcCall(
        (client) => client[WS_METHODS.threadHandoffStart](input),
        request("startHandoff", input.threadId),
      ),
    adoptThreadHandoff: (threadId) =>
      rpcCall(
        (client) => client[WS_METHODS.threadHandoffAdopt]({ threadId }),
        request("adoptHandoff", threadId),
      ).pipe(Effect.asVoid),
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
    threadTaskList: (threadId) =>
      Stream.unwrap(
        Effect.map(refOf(threadId), (ref) =>
          threads.changes(ref).pipe(
            Stream.filterMap((state) => Result.fromOption(state.data, () => undefined)),
            Stream.changesWith((a, b) => a.plans === b.plans && a.runs === b.runs),
            Stream.map(findLatestTaskList),
          ),
        ),
      ),
    threadSubagents: (threadId) =>
      Stream.unwrap(
        Effect.map(refOf(threadId), (ref) =>
          threads.changes(ref).pipe(
            Stream.filterMap((state) => Result.fromOption(state.data, () => undefined)),
            Stream.map((projection) => projection.subagents),
            Stream.changes,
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
                    Operations.interruptThreadTurn(
                      action.subagentId === null
                        ? { threadId: action.threadId }
                        : { threadId: action.threadId, subagentId: action.subagentId },
                    ),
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
    vcsRefs: ({ cwd, query, cursor }) =>
      Effect.flatMap(rpc.client, (client) =>
        client[WS_METHODS.vcsListRefs]({
          cwd,
          limit: 100,
          ...(cursor === undefined ? {} : { cursor }),
          ...(query.length === 0 ? {} : { query, includeMatchingRemoteRefs: true }),
        }),
      ).pipe(
        Effect.mapError(
          (cause) => new ThreadDetailsData.DetailsActionError({ action: "listRefs", cause }),
        ),
      ),
    openInEditor: ({ cwd, editor, exactPath }) =>
      Effect.flatMap(rpc.client, (client) =>
        client[WS_METHODS.shellOpenInEditor]({
          cwd,
          editor,
          ...(exactPath === true ? { position: {} } : {}),
        }),
      ).pipe(
        Effect.mapError(
          (cause) => new ThreadDetailsData.DetailsActionError({ action: "openInEditor", cause }),
        ),
        Effect.asVoid,
      ),
    taskFolder: (worktreePath) =>
      Effect.flatMap(rpc.client, (client) =>
        client[WS_METHODS.workspaceTaskFolder]({ worktreePath }),
      ).pipe(
        Effect.map((result) => result.taskFolder),
        Effect.mapError(
          (cause) => new ThreadDetailsData.DetailsActionError({ action: "taskFolder", cause }),
        ),
      ),
    projectFolders: (projectId) =>
      Effect.flatMap(rpc.client, (client) =>
        client[WS_METHODS.workspaceListFolders]({ projectId }),
      ).pipe(
        Effect.map((result) => result.folders),
        Effect.mapError(
          (cause) => new ThreadDetailsData.DetailsActionError({ action: "listFolders", cause }),
        ),
      ),
    addTaskFolderRepository: (input) =>
      Effect.flatMap(rpc.client, (client) =>
        client[WS_METHODS.workspaceAddTaskFolderRepository](input),
      ).pipe(
        Effect.mapError(
          (cause) =>
            new ThreadDetailsData.DetailsActionError({ action: "addTaskFolderRepository", cause }),
        ),
      ),
    moveThreadCheckout: ({ threadId, branch, worktreePath }) =>
      Effect.flatMap(refOf(threadId), (ref) =>
        queue.serial(
          ref,
          rpc.run(Operations.updateThreadMetadata({ threadId, branch, worktreePath })),
        ),
      ).pipe(
        Effect.mapError(
          (cause) => new ThreadDetailsData.DetailsActionError({ action: "moveThread", cause }),
        ),
        Effect.asVoid,
      ),
  } satisfies ThreadApi["Service"];
});

export const layer = Layer.effect(ThreadApi, make);
