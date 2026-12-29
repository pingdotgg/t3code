import { setBackgroundUse } from "@t3tools/client-runtime/connection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { currentThreadGroup } from "@t3tools/client-runtime/state/thread-groups";
import { asLaunchingThread } from "@t3tools/client-runtime/state/thread-inbox";
import {
  awaitAtomResult,
  isAtomCommandInterrupted,
  provideAtomRuntime,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import {
  outboxStageCommandId,
  pendingThreadCreationShell,
  rebindOutboxContextAttachments,
  resolveThreadOutboxDeliveryAction,
  shouldRetryThreadOutboxDelivery,
  threadOutboxRetryDelayMs,
} from "@t3tools/client-runtime/state/thread-outbox";
import { threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { restoreAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { OutboxPairings } from "../connection/storage.ts";
import { globalVoiceSession } from "../features/voice/voiceSession.ts";
import { m as mNow } from "../i18n/messages.ts";
import { readDocumentFileMovedFromCache } from "../platform/documentFile.ts";
import { randomUUID, t3Platform } from "../platform/native.ts";
import { discardAttachmentFiles, SavedDraftAttachment } from "./attachmentCache.ts";
import { clearComposerDraft, queuedEditDraftKey, setComposerDraftText } from "./composerDrafts.ts";
import { unsentAttachmentsAtom, uploadAttachmentsForSend } from "./composerAttachments.ts";
import { environmentShell } from "./environments.ts";
import { alert } from "../ui/uikit.ts";
import { orchestrationEnvironment } from "./orchestration.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession, serverEnvironment, sessionHasScope } from "./server.ts";
import { workspaceConnections } from "./threadList.ts";
import {
  createExistingThreadOutboxController,
  isQueuedExistingMessage,
  QueuedExistingMessage,
} from "./threadOutboxExisting.ts";
import {
  environmentThreadShells,
  releaseSavedModelPick,
  threadEnvironment,
  threadFamilies,
  undeliveredThreadKeysAtom,
} from "./threads.ts";
import { gitEnvironment } from "./vcs.ts";
import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";

/**
 * apps/mobile's thread outbox, for new threads only: a new thread is saved here first and sent
 * once its environment is connected, its thread list live and this session may operate it, so a
 * task typed offline starts when the machine is back. apps/mobile keeps one file per message with
 * Expo's file system; the trial keeps one documents file, which the OS never purges.
 */
const OUTBOX_FILE = "thread-outbox.json";

const QueuedNewChat = Schema.Struct({
  environmentId: EnvironmentId,
  pairingId: Schema.optional(Schema.String),
  threadId: ThreadId,
  messageId: MessageId,
  commandId: CommandId,
  text: Schema.String,
  attachments: Schema.Array(SavedDraftAttachment),
  title: Schema.String,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  projectId: ProjectId,
  projectTitle: Schema.String,
  projectCwd: Schema.String,
  workspaceMode: Schema.Literals(["local", "worktree"]),
  /** The checkout's branch, or a new worktree's base; null takes HEAD. */
  branch: Schema.NullOr(Schema.String),
  startFromOrigin: Schema.Boolean,
  /** Tracked repositories a new worktree takes, by path; absent leaves the choice to the server. */
  repositories: Schema.optional(Schema.Array(Schema.String)),
  /** A pull request whose worktree the thread runs in, checked out at its head first. */
  pullRequestReference: Schema.optional(Schema.String),
  /** The group the thread starts in, under the group's name when it is sent. */
  group: Schema.optional(ThreadGroup),
  /** Context chips the first message carries, such as the pull request it is about. */
  context: Schema.optional(OrchestrationMessageContext),
  createdAt: Schema.String,
  /** Why the server refused it; it then waits for Retry or Delete. */
  failure: Schema.optional(Schema.String),
});
export type QueuedNewChat = typeof QueuedNewChat.Type;

const OutboxFile = Schema.Struct({
  chats: Schema.Array(Schema.Unknown),
  messages: Schema.optional(Schema.Array(Schema.Unknown)),
});
const decodeFile = Schema.decodeUnknownOption(Schema.fromJsonString(OutboxFile));
const isQueuedNewChat = Schema.is(QueuedNewChat);
const encodeFile = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      chats: Schema.Array(QueuedNewChat),
      messages: Schema.optional(Schema.Array(QueuedExistingMessage)),
    }),
  ),
);

export const threadOutboxAtom = Atom.make<ReadonlyArray<QueuedNewChat>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:thread-outbox"),
);

/** Chats waiting out a retry backoff after a transient failure, or held while a delete is confirmed. */
type MessageIdSet = Readonly<Partial<Record<MessageId, true>>>;
const retryingAtom = Atom.make<MessageIdSet>({}).pipe(Atom.keepAlive);
const heldAtom = Atom.make<MessageIdSet>({}).pipe(Atom.keepAlive);

function toggle(atom: typeof retryingAtom, messageId: MessageId, on: boolean) {
  const { [messageId]: _current, ...rest } = appAtomRegistry.get(atom);
  appAtomRegistry.set(atom, on ? { ...rest, [messageId]: true } : rest);
}

const environmentReadyAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const connected = get(workspaceConnections.environmentsAtom).some(
      (environment) =>
        environment.environmentId === environmentId && environment.connectionState === "connected",
    );
    return (
      resolveThreadOutboxDeliveryAction({
        isCreation: true,
        threadExists: false,
        shellStatus: get(environmentShell.statusAtom(environmentId)),
        environmentConnected: connected,
      }) === "send" &&
      sessionHasScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthOrchestrationOperateScope,
      )
    );
  }),
);

/** Whether the outbox would send a chat on `environmentId` now. */
export function readEnvironmentReady(environmentId: EnvironmentId): boolean {
  return appAtomRegistry.get(environmentReadyAtom(environmentId));
}

/** The chats whose message and uploads may go out: neither refused nor held. */
const sendableChatsAtom = Atom.make((get) => {
  const held = get(heldAtom);
  return get(threadOutboxAtom).filter(
    (chat) => chat.failure === undefined && held[chat.messageId] !== true,
  );
});

/** The chats the outbox is sending now; the list shows them as launching threads. */
export const launchingChatsAtom = Atom.make((get) => {
  const retrying = get(retryingAtom);
  return get(sendableChatsAtom).filter(
    (chat) => retrying[chat.messageId] !== true && get(environmentReadyAtom(chat.environmentId)),
  );
}).pipe(Atom.withLabel("nitro:thread-outbox:sending"));

export type PendingTask = QueuedNewChat & { readonly key: string };

/** apps/mobile's "Unsent" rows: queued chats not being sent, newest first. */
export const pendingTasksAtom = Atom.make((get): ReadonlyArray<PendingTask> => {
  const sending = new Set(get(launchingChatsAtom).map((chat) => chat.messageId));
  return get(threadOutboxAtom)
    .filter((chat) => !sending.has(chat.messageId))
    .map((chat) => ({ ...chat, key: `pending-task:${chat.messageId}` }))
    .toSorted((left, right) => right.createdAt.localeCompare(left.createdAt));
}).pipe(Atom.withLabel("nitro:thread-outbox:pending-tasks"));

/** The list's threads, with chats the outbox is sending placed as working, as apps/mobile does. */
export function withLaunchingThreads(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  sending: ReadonlyArray<QueuedNewChat>,
): ReadonlyArray<EnvironmentThreadShell> {
  if (sending.length === 0) return threads;
  const launches = new Map(sending.map((chat) => [`${chat.environmentId}:${chat.threadId}`, chat]));
  const listed = threads.map((thread) => {
    const key = `${thread.environmentId}:${thread.id}`;
    if (!launches.delete(key)) return thread;
    return asLaunchingThread(thread);
  });
  for (const chat of launches.values()) {
    listed.push(
      asLaunchingThread(
        pendingThreadCreationShell(
          {
            ...chat,
            creation: {
              projectId: chat.projectId,
              branch: chat.branch,
              workspaceMode: chat.workspaceMode,
              worktreePath: null,
            },
          },
          chat.title,
        ),
      ),
    );
  }
  return listed;
}

let mutations: Promise<void> = Promise.resolve();
const removalControllers = new Map<EnvironmentId, AbortController>();
let pendingDiskCleanup: Array<QueuedNewChat["attachments"][number]> | undefined;

// Removal invalidates work immediately, even while cleanup waits for a pending write.
function removalSignal(environmentId: EnvironmentId) {
  let controller = removalControllers.get(environmentId);
  if (!controller) {
    controller = new AbortController();
    removalControllers.set(environmentId, controller);
  }
  return controller.signal;
}

function runSerialized<T>(fn: () => Promise<T>): Promise<T> {
  const result = mutations.then(fn);
  mutations = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

/** A chat's thread key; passing the chat itself would key by its project. */
const chatThreadKey = (chat: Pick<QueuedNewChat, "environmentId" | "threadId">) =>
  scopedThreadKey({ environmentId: chat.environmentId, threadId: chat.threadId });

function publishOutbox(chats: ReadonlyArray<QueuedNewChat>) {
  // Keys first: setting the outbox can drain and deliver synchronously, publishing a newer list.
  appAtomRegistry.set(undeliveredThreadKeysAtom, new Set(chats.map(chatThreadKey)));
  appAtomRegistry.set(threadOutboxAtom, chats);
}

async function writeOutbox(
  chats: ReadonlyArray<QueuedNewChat>,
  messages: ReadonlyArray<QueuedExistingMessage> = existingOutbox.readMessages(),
  discardAfterWrite?: ReadonlyArray<QueuedExistingMessage["attachments"][number]>,
): Promise<void> {
  await t3Platform().writeDocumentFile(
    OUTBOX_FILE,
    encodeFile(messages.length > 0 ? { chats, messages } : { chats }),
  );
  const toDiscard = [...(pendingDiskCleanup ?? []), ...(discardAfterWrite ?? [])];
  pendingDiskCleanup = undefined;
  if (toDiscard.length > 0) {
    const referencedPaths = new Set<string>();
    for (const chat of chats) {
      for (const att of chat.attachments) referencedPaths.add(att.path);
    }
    for (const message of messages) {
      for (const att of message.attachments) referencedPaths.add(att.path);
    }
    const safeToDiscard = toDiscard.filter((att) => !referencedPaths.has(att.path));
    if (safeToDiscard.length > 0) discardAttachmentFiles(safeToDiscard);
  }
}

const readOutbox = () => appAtomRegistry.get(threadOutboxAtom);

// Delivery and machine removal are final even if saving fails. The next successful
// write persists the whole list, so only then can we discard the old file's attachments.
function settleChats(matches: (chat: QueuedNewChat) => boolean, failure?: string) {
  return runSerialized(async () => {
    const current = readOutbox();
    if (!pendingDiskCleanup && !current.some(matches)) return;
    const chats = current.flatMap((chat) => {
      if (!matches(chat)) return [chat];
      attempts.delete(chat.messageId);
      if (failure !== undefined) return [{ ...chat, failure }];
      (pendingDiskCleanup ??= []).push(...chat.attachments);
      return [];
    });
    publishOutbox(chats);
    await writeOutbox(chats).catch(() => undefined);
  });
}

const attempts = new Map<MessageId, number>();
const inFlight = new Set<MessageId>();

/**
 * A delivered chat's first message, shown on its thread until the server's projection lists it,
 * as apps/mobile keeps acknowledged messages: worktree setup runs before the message lands.
 */
type DeliveredChat = Pick<
  QueuedNewChat,
  "environmentId" | "threadId" | "messageId" | "text" | "createdAt" | "failure"
> & {
  readonly attachments: QueuedNewChat["attachments"] | ReadonlyArray<ChatAttachment>;
};
const deliveredChatsAtom = Atom.make<ReadonlyArray<DeliveredChat>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:thread-outbox:delivered"),
);

export type PendingThreadMessage = DeliveredChat;

/**
 * The first message of a new thread whose thread shows nothing yet: still in the outbox, or
 * delivered while the server prepares its worktree before listing the message.
 */
export const threadPendingMessageAtom = Atom.family((key: string) =>
  Atom.make((get): PendingThreadMessage | null => {
    const matches = (chat: DeliveredChat) => chatThreadKey(chat) === key;
    const queued = get(threadOutboxAtom).find(matches);
    if (queued !== undefined) return queued;
    return get(deliveredChatsAtom).find(matches) ?? null;
  }),
);

let stopPruningDelivered: (() => void) | null = null;

/** Retires delivered stand-ins once their thread lists anything, so a rollback can't revive one. */
function pruneDelivered() {
  const shells = appAtomRegistry.get(environmentThreadShells.threadShellsAtom);
  const listed = new Set(
    shells.flatMap((shell) =>
      shell.visibleItemCount > 0
        ? [scopedThreadKey({ environmentId: shell.environmentId, threadId: shell.id })]
        : [],
    ),
  );
  const delivered = appAtomRegistry.get(deliveredChatsAtom);
  const pending = delivered.filter((chat) => !listed.has(chatThreadKey(chat)));
  if (pending.length !== delivered.length) appAtomRegistry.set(deliveredChatsAtom, pending);
  if (pending.length === 0) {
    stopPruningDelivered?.();
    stopPruningDelivered = null;
  }
}

function finish(chat: QueuedNewChat, attachments: DeliveredChat["attachments"] = chat.attachments) {
  releaseSavedModelPick(chat, chat.modelSelection);
  const { environmentId, threadId, messageId, text, createdAt } = chat;
  appAtomRegistry.set(deliveredChatsAtom, [
    ...appAtomRegistry.get(deliveredChatsAtom),
    { environmentId, threadId, messageId, text, createdAt, attachments },
  ]);
  stopPruningDelivered ??= appAtomRegistry.subscribe(
    environmentThreadShells.threadShellsAtom,
    pruneDelivered,
  );
  pruneDelivered();
  return settleChats((current) => current.messageId === chat.messageId);
}

function scheduleRetry(chat: QueuedNewChat) {
  const attempt = (attempts.get(chat.messageId) ?? 0) + 1;
  attempts.set(chat.messageId, attempt);
  toggle(retryingAtom, chat.messageId, true);
  setTimeout(() => toggle(retryingAtom, chat.messageId, false), threadOutboxRetryDelayMs(attempt));
}

/** A refused chat stays listed as Unsent for Retry or Delete; the alert says why it stopped. */
function fail(chat: QueuedNewChat, message: string) {
  alert(mNow(msg("Could not start thread")), message);
  return settleChats((current) => current.messageId === chat.messageId, message);
}

/**
 * One `startTurn` whose bootstrap creates the thread and, for a new worktree, prepares it first,
 * as apps/mobile's outbox delivers a new task. A thread the server already has was delivered.
 */
async function deliver(chat: QueuedNewChat) {
  const signal = removalSignal(chat.environmentId);
  inFlight.add(chat.messageId);
  try {
    const delivered = appAtomRegistry
      .get(environmentThreadShells.threadShellsAtom)
      .some((shell) => shell.environmentId === chat.environmentId && shell.id === chat.threadId);
    if (delivered) {
      await finish(chat);
      return;
    }
    const uploaded = await uploadAttachmentsForSend(chat.environmentId, chat.attachments, signal);
    if (signal.aborted) return;
    if (uploaded._tag === "Failed") {
      if (uploaded.temporary || !readEnvironmentReady(chat.environmentId)) scheduleRetry(chat);
      else await fail(chat, uploaded.message);
      return;
    }
    const workspace = await pullRequestWorkspace(chat, signal);
    if (workspace === null || signal.aborted) return;
    const isWorktree = workspace.workspaceMode === "worktree";
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.startTurn,
      {
        environmentId: chat.environmentId,
        input: {
          commandId: chat.commandId,
          creationSource: "mobile",
          threadId: chat.threadId,
          message: {
            messageId: chat.messageId,
            role: "user",
            text: restoreAttachmentOnlyBootstrapPrompt(chat.text, uploaded.references.length > 0),
            attachments: uploaded.references,
            ...(chat.context ? { context: chat.context } : {}),
          },
          modelSelection: chat.modelSelection,
          titleSeed: chat.title,
          runtimeMode: chat.runtimeMode,
          interactionMode: chat.interactionMode,
          bootstrap: {
            createThread: {
              projectId: chat.projectId,
              title: chat.title,
              modelSelection: chat.modelSelection,
              runtimeMode: chat.runtimeMode,
              interactionMode: chat.interactionMode,
              branch: workspace.branch,
              worktreePath: workspace.worktreePath,
              createdAt: chat.createdAt,
              ...(chat.group &&
              appAtomRegistry.get(serverEnvironment.threadGroupsEnabledAtom(chat.environmentId))
                ? {
                    group: currentThreadGroup(
                      chat.group,
                      appAtomRegistry.get(environmentThreadShells.threadShellsAtom),
                    ),
                  }
                : {}),
            },
            ...(isWorktree
              ? {
                  prepareWorktree: {
                    projectCwd: chat.projectCwd,
                    baseBranch: chat.branch ?? "HEAD",
                    ...(chat.startFromOrigin ? { startFromOrigin: true } : {}),
                    ...(chat.repositories === undefined
                      ? {}
                      : { repositories: chat.repositories.map((path) => ({ path })) }),
                  },
                  runSetupScript: true,
                }
              : {}),
          },
          createdAt: chat.createdAt,
        },
      },
      { reportFailure: false, signal },
    );
    if (signal.aborted) return;
    if (result._tag === "Success") {
      await finish(chat, uploaded.references);
      return;
    }
    await retryOrFail(chat, result.cause, mNow(msg("The thread could not be started.")));
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    inFlight.delete(chat.messageId);
  }
}

function retryOrFail(chat: QueuedNewChat, cause: Cause.Cause<unknown>, fallback: string) {
  const error = Cause.squash(cause);
  if (Cause.hasInterrupts(cause) || shouldRetryThreadOutboxDelivery(error)) {
    scheduleRetry(chat);
    return Promise.resolve();
  }
  return fail(
    chat,
    error instanceof Error ? (errorDisplayMessage(error, mNow) ?? error.message) : fallback,
  );
}

/**
 * Where the thread runs. A thread started from a pull request first gets the PR's worktree at its
 * head, as apps/mobile's outbox prepares it; null when that failed and the chat was settled.
 */
async function pullRequestWorkspace(chat: QueuedNewChat, signal: AbortSignal) {
  // Older builds saved the pull request even for a Current checkout chat.
  if (chat.pullRequestReference === undefined || chat.workspaceMode !== "worktree")
    return { workspaceMode: chat.workspaceMode, branch: chat.branch, worktreePath: null };
  const checkout = await runAtomCommand(
    appAtomRegistry,
    gitEnvironment.preparePullRequestThread,
    {
      environmentId: chat.environmentId,
      input: { cwd: chat.projectCwd, reference: chat.pullRequestReference, mode: "worktree" },
    },
    { reportFailure: false, signal },
  );
  if (signal.aborted) return null;
  if (checkout._tag !== "Success") {
    await retryOrFail(
      chat,
      checkout.cause,
      mNow(msg("The pull request could not be checked out.")),
    );
    return null;
  }
  if (!checkout.value.worktreePath || !checkout.value.isOnPullRequestHead) {
    await fail(
      chat,
      mNow(
        msg(
          "The PR worktree has local changes and could not update to the PR head. Resolve them before trying again.",
        ),
      ),
    );
    return null;
  }
  return {
    workspaceMode: "local" as const,
    branch: checkout.value.branch,
    worktreePath: checkout.value.worktreePath,
  };
}

function drain(sending: ReadonlyArray<QueuedNewChat>) {
  for (const chat of sending) {
    if (!inFlight.has(chat.messageId)) void deliver(chat);
  }
}

let started: Promise<boolean> | undefined;
let outboxLoaded = false;

export const isThreadOutboxStarted = () => outboxLoaded;

function readPairings() {
  return OutboxPairings.pipe(
    Effect.flatten,
    provideAtomRuntime(appAtomRegistry, connectionAtomRuntime),
    Effect.runPromise,
  ).catch(() => null);
}

const existingOutbox = createExistingThreadOutboxController({
  registry: appAtomRegistry,
  randomUUID,
  runSerialized,
  async persistAll(messages, options) {
    if (options?.discardIrrevocable && options.discardIrrevocable.length > 0) {
      (pendingDiskCleanup ??= []).push(...options.discardIrrevocable);
    }
    await writeOutbox(readOutbox(), messages, options?.discardAfterWrite);
  },
  isEnvironmentConnected: (get, environmentId) =>
    get(workspaceConnections.environmentsAtom).some(
      (environment) =>
        environment.environmentId === environmentId && environment.connectionState === "connected",
    ),
  canOperateEnvironment: (get, environmentId) =>
    sessionHasScope(
      get(environmentSession.sessionStateAtom(environmentId)),
      AuthOrchestrationOperateScope,
    ),
  readShellStatus: (get, environmentId) => get(environmentShell.statusAtom(environmentId)),
  readThreadExists: (get, environmentId, threadId) =>
    get(environmentThreadShells.threadShellAtom({ environmentId, threadId })) !== null,
  readShellStatusNow: (environmentId) =>
    appAtomRegistry.get(environmentShell.statusAtom(environmentId)),
  readThreadExistsNow: (environmentId, threadId) =>
    appAtomRegistry.get(environmentThreadShells.threadShellAtom({ environmentId, threadId })) !==
    null,
  isEnvironmentConnectedNow: (environmentId) =>
    appAtomRegistry
      .get(workspaceConnections.environmentsAtom)
      .some(
        (environment) =>
          environment.environmentId === environmentId &&
          environment.connectionState === "connected",
      ),
  removalSignal,
  mountThreadFamily: (environmentId, threadId, onUpdate) => {
    const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
    if (config === null) return null;
    if (config.shellThreadFamilies !== true) {
      return { read: () => undefined, refresh: () => undefined, release: () => undefined };
    }
    const releaseMount = threadFamilies.mount(appAtomRegistry, environmentId, threadId);
    const familyAtom = threadFamilies.familyAtom(environmentId, threadId);
    const unsub = appAtomRegistry.subscribe(familyAtom, onUpdate);
    return {
      read: () => threadFamilyRead(appAtomRegistry.get(familyAtom)),
      refresh: () => threadFamilies.refresh(appAtomRegistry, environmentId, threadId),
      release: () => {
        unsub();
        releaseMount();
      },
    };
  },
  async checkMissingThread(environmentId, threadId, signal) {
    if (signal.aborted) return "retry";
    const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
    if (config === null) return "retry";
    if (config.threadLinkMetadata !== true) return "unavailable";
    try {
      const metadata = await Effect.runPromise(
        awaitAtomResult(
          appAtomRegistry,
          orchestrationEnvironment.threadLinkMetadata({
            environmentId,
            input: { threadIds: [threadId] },
          }),
          { refresh: true },
        ),
        { signal },
      );
      return metadata[threadId] !== undefined ? "archived" : "deleted";
    } catch {
      return "retry";
    }
  },
  async dispatchMessage(message, signal, onCompacted, onBeforeDispatch) {
    const uploaded = await uploadAttachmentsForSend(
      message.environmentId,
      message.attachments,
      signal,
    );
    if (signal.aborted) return;
    if (uploaded._tag === "Failed") {
      if (uploaded.temporary || !readEnvironmentReady(message.environmentId)) {
        throw new ConnectionTransientError({ reason: "transport", detail: uploaded.message });
      }
      throw new Error(uploaded.message);
    }
    const idMap = new Map<string, string>();
    message.attachments.forEach((attachment, index) => {
      const ref = uploaded.references[index];
      if (ref) idMap.set(attachment.id, ref.id);
    });
    const reboundContext = rebindOutboxContextAttachments(message.context, idMap);
    const threadShell = appAtomRegistry.get(
      environmentThreadShells.threadShellAtom({
        environmentId: message.environmentId,
        threadId: message.threadId,
      }),
    );
    const effectiveRuntimeMode = message.runtimeMode ?? threadShell?.runtimeMode ?? "full-access";
    const interactionMode = message.interactionMode ?? threadShell?.interactionMode ?? "default";
    await onBeforeDispatch();
    if (signal.aborted) return;
    if (
      message.runtimeMode !== undefined &&
      threadShell &&
      message.runtimeMode !== threadShell.runtimeMode
    ) {
      const runtimeResult = await runAtomCommand(
        appAtomRegistry,
        threadEnvironment.setRuntimeMode,
        {
          environmentId: message.environmentId,
          input: {
            commandId: outboxStageCommandId(message.commandId, "runtime-mode"),
            threadId: message.threadId,
            runtimeMode: message.runtimeMode,
            createdAt: message.createdAt,
          },
        },
        { reportFailure: false, signal },
      );
      if (signal.aborted) return;
      if (runtimeResult._tag === "Failure") {
        if (isAtomCommandInterrupted(runtimeResult)) {
          throw new ConnectionTransientError({ reason: "transport", detail: "Interrupted" });
        }
        throw Cause.squash(runtimeResult.cause);
      }
    }
    if (
      message.interactionMode !== undefined &&
      threadShell &&
      interactionMode !== threadShell.interactionMode
    ) {
      const interactionResult = await runAtomCommand(
        appAtomRegistry,
        threadEnvironment.setInteractionMode,
        {
          environmentId: message.environmentId,
          input: {
            commandId: outboxStageCommandId(message.commandId, "interaction-mode"),
            threadId: message.threadId,
            interactionMode,
            createdAt: message.createdAt,
          },
        },
        { reportFailure: false, signal },
      );
      if (signal.aborted) return;
      if (interactionResult._tag === "Failure") {
        if (isAtomCommandInterrupted(interactionResult)) {
          throw new ConnectionTransientError({ reason: "transport", detail: "Interrupted" });
        }
        throw Cause.squash(interactionResult.cause);
      }
    }
    if (message.compactBeforeSend) {
      const compactResult = await runAtomCommand(
        appAtomRegistry,
        threadEnvironment.startTurn,
        {
          environmentId: message.environmentId,
          input: {
            commandId:
              message.compactCommandId ?? outboxStageCommandId(message.commandId, "compact"),
            creationSource: "mobile",
            threadId: message.threadId,
            message: {
              messageId: message.compactMessageId ?? MessageId.make(randomUUID()),
              role: "user",
              text: "/compact",
              attachments: [],
              idleCompaction: "onReturn",
            },
            modelSelection: message.modelSelection,
            runtimeMode: effectiveRuntimeMode,
            interactionMode,
            dispatchMode: "queue",
            resendAfterSocketLoss: false,
          },
        },
        { reportFailure: false, signal },
      );
      if (signal.aborted) return;
      if (compactResult._tag === "Failure") {
        if (isAtomCommandInterrupted(compactResult)) {
          throw new ConnectionTransientError({ reason: "transport", detail: "Interrupted" });
        }
        throw Cause.squash(compactResult.cause);
      }
      await onCompacted();
    }
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.startTurn,
      {
        environmentId: message.environmentId,
        input: {
          commandId: message.commandId,
          creationSource: "mobile",
          threadId: message.threadId,
          message: {
            messageId: message.messageId,
            role: "user",
            text: restoreAttachmentOnlyBootstrapPrompt(
              message.text,
              uploaded.references.length > 0,
            ),
            attachments: uploaded.references,
            ...(reboundContext ? { context: reboundContext } : {}),
          },
          modelSelection: message.modelSelection,
          runtimeMode: effectiveRuntimeMode,
          interactionMode,
          dispatchMode: message.dispatchMode,
          ...(message.freshContext ? { freshContext: true } : {}),
          createdAt: message.createdAt,
          resendAfterSocketLoss: false,
        },
      },
      { reportFailure: false, signal },
    );
    if (signal.aborted) return;
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) {
        throw new ConnectionTransientError({ reason: "transport", detail: "Interrupted" });
      }
      throw Cause.squash(result.cause);
    }
  },
  onDelivered: (message) => {
    releaseSavedModelPick(
      { environmentId: message.environmentId, threadId: message.threadId },
      message.modelSelection,
    );
  },
  onRemoved: (message) => {
    releaseSavedModelPick(
      { environmentId: message.environmentId, threadId: message.threadId },
      message.modelSelection,
    );
  },
  formatFailure: (error) =>
    error instanceof Error
      ? (errorDisplayMessage(error, mNow) ?? error.message)
      : mNow(msg("Failed to send queued message.")),
  archivedThreadFailure: () =>
    mNow(msg("Archived threads can't receive messages. Unarchive the thread, then retry.")),
  unavailableThreadFailure: () =>
    mNow(msg("This thread could not be verified on the server. Retry or remove this message.")),
  persistFailureAlert: () => {
    alert(
      mNow(msg("Could not queue message")),
      mNow(msg("The message could not be saved to the outbox.")),
    );
  },
});

export interface NitroOfflineEditSession {
  readonly messageId: MessageId;
  readonly threadKey: string;
  readonly originalText: string;
}

const offlineEditsAtom = Atom.make<Readonly<Partial<Record<string, NitroOfflineEditSession>>>>(
  {},
).pipe(Atom.keepAlive, Atom.withLabel("nitro:thread-outbox:offline-edits"));
const offlineEditSavingAtom = Atom.make<Readonly<Partial<Record<string, true>>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:thread-outbox:offline-edit-saving"),
);
const offlineEditHolds = new Map<string, () => void>();

export const offlineEditForThreadAtom = Atom.family((threadKey: string) =>
  Atom.make((get): NitroOfflineEditSession | null => get(offlineEditsAtom)[threadKey] ?? null),
);

export const offlineEditSavingForThreadAtom = Atom.family((threadKey: string) =>
  Atom.make((get): boolean => get(offlineEditSavingAtom)[threadKey] === true),
);

export function readOfflineEdit(threadKey: string): NitroOfflineEditSession | null {
  return appAtomRegistry.get(offlineEditsAtom)[threadKey] ?? null;
}

export function isOfflineEditSaving(threadKey: string): boolean {
  return appAtomRegistry.get(offlineEditSavingAtom)[threadKey] === true;
}

export function setOfflineEditSaving(threadKey: string, saving: boolean): void {
  const current = appAtomRegistry.get(offlineEditSavingAtom);
  if (saving) {
    if (current[threadKey] === true) return;
    appAtomRegistry.set(offlineEditSavingAtom, { ...current, [threadKey]: true });
    return;
  }
  if (!(threadKey in current)) return;
  const { [threadKey]: _removed, ...rest } = current;
  appAtomRegistry.set(offlineEditSavingAtom, rest);
}

export function beginOfflineMessageEdit(
  threadKey: string,
  entry: Pick<QueuedExistingMessage, "messageId" | "text">,
): void {
  const prevSession = appAtomRegistry.get(offlineEditsAtom)[threadKey];
  if (prevSession?.messageId === entry.messageId) return;
  globalVoiceSession.cancel(threadKey);
  const prevHold = offlineEditHolds.get(threadKey);
  // Acquire the new hold before releasing the previous hold so synchronous subscribers never slip through.
  const nextHold = existingOutbox.holdMessage(entry.messageId);
  offlineEditHolds.set(threadKey, nextHold);
  setComposerDraftText(queuedEditDraftKey(threadKey, entry.messageId), entry.text);
  appAtomRegistry.set(offlineEditsAtom, {
    ...appAtomRegistry.get(offlineEditsAtom),
    [threadKey]: {
      messageId: entry.messageId,
      threadKey,
      originalText: entry.text,
    },
  });
  if (prevSession) {
    clearComposerDraft(queuedEditDraftKey(threadKey, prevSession.messageId));
  }
  prevHold?.();
}

export function endOfflineMessageEdit(threadKey: string): void {
  setOfflineEditSaving(threadKey, false);
  const prev = offlineEditHolds.get(threadKey);
  if (prev) {
    offlineEditHolds.delete(threadKey);
    prev();
  }
  const current = appAtomRegistry.get(offlineEditsAtom);
  const existing = current[threadKey];
  if (!existing) return;
  clearComposerDraft(queuedEditDraftKey(threadKey, existing.messageId));
  const { [threadKey]: _removed, ...rest } = current;
  appAtomRegistry.set(offlineEditsAtom, rest);
}

export const existingMessagesForThreadAtom = existingOutbox.messagesForThreadAtom;
export const existingCountForThreadAtom = existingOutbox.countForThreadAtom;
export const isExistingMessageInFlightAtom = existingOutbox.isInFlightAtom;
export const hasQueuedExistingMessages = existingOutbox.hasQueuedMessages;
export const retryQueuedExistingMessage = existingOutbox.retryMessage;
export const editQueuedExistingMessage = existingOutbox.editMessage;
export const removeQueuedExistingMessage = existingOutbox.removeMessage;
export type { QueuedExistingMessage };

export async function enqueueExistingThreadMessage(
  message: Omit<QueuedExistingMessage, "order" | "failure">,
): Promise<boolean> {
  if (!(await startThreadOutbox())) return false;
  return existingOutbox.enqueue(message, async () => {
    const pairings = await readPairings();
    if (pairings === null) return undefined;
    return pairings.get(message.environmentId);
  });
}

const sendableEntriesAtom = Atom.make((get) => [
  ...get(sendableChatsAtom),
  ...get(existingOutbox.sendableAtom),
]);

/**
 * Reads the saved outbox and sends whatever can go. Call once at app start. A failed read
 * resolves false and is retried by the next send, so the saved file is never overwritten unread.
 */
export function startThreadOutbox(): Promise<boolean> {
  started ??= readDocumentFileMovedFromCache(t3Platform(), OUTBOX_FILE).then(
    async (raw) => {
      const saved = raw === undefined ? Option.none() : decodeFile(raw);
      // One unreadable entry drops only itself.
      const chats = Option.isSome(saved) ? saved.value.chats.filter(isQueuedNewChat) : [];
      const messages = Option.isSome(saved)
        ? (saved.value.messages ?? []).filter(isQueuedExistingMessage)
        : [];
      if (chats.length > 0 || messages.length > 0) {
        const pairings = await readPairings();
        if (pairings === null) {
          started = undefined;
          return false;
        }
        const outbox = readOutbox();
        const ids = new Set(outbox.map((chat) => chat.messageId));
        const restoredChats = [...outbox];
        for (const chat of chats) {
          if (pairings.get(chat.environmentId) !== (chat.pairingId ?? null)) {
            (pendingDiskCleanup ??= []).push(...chat.attachments);
          } else if (!ids.has(chat.messageId)) restoredChats.push(chat);
        }
        const restoredMessages: Array<QueuedExistingMessage> = [];
        for (const message of messages) {
          if (pairings.get(message.environmentId) !== (message.pairingId ?? null)) {
            (pendingDiskCleanup ??= []).push(...message.attachments);
          } else {
            restoredMessages.push(message);
          }
        }
        if (restoredMessages.length > 0) existingOutbox.restoreLoadedMessages(restoredMessages);
        if (pendingDiskCleanup) {
          await writeOutbox(restoredChats, existingOutbox.readMessages()).catch(() => undefined);
        }
        if (restoredChats.length > outbox.length) publishOutbox(restoredChats);
      }
      outboxLoaded = true;
      appAtomRegistry.subscribe(
        sendableEntriesAtom,
        (entries) => {
          appAtomRegistry.set(unsentAttachmentsAtom, entries);
          setBackgroundUse(
            "messages",
            entries.map(({ environmentId }) => environmentId),
          );
        },
        { immediate: true },
      );
      appAtomRegistry.subscribe(launchingChatsAtom, drain, { immediate: true });
      existingOutbox.start();
      return true;
    },
    () => {
      started = undefined;
      return false;
    },
  );
  return started;
}

/**
 * Saves the chat and resolves once it is on disk, as apps/mobile's outbox does: the outbox sends
 * it from there, so the caller never waits on the server. `queued` when its environment is not
 * ready, so it lists as Unsent rather than starting now. A failed read or write returns null so
 * the caller keeps the draft. Removing the environment discards the draft too.
 */
export async function enqueueNewChat(
  chat: QueuedNewChat,
): Promise<{ readonly queued: boolean } | "removed" | null> {
  const signal = removalSignal(chat.environmentId);
  if (!(await startThreadOutbox())) return signal.aborted ? "removed" : null;
  return runSerialized(async () => {
    const pairings = await readPairings();
    if (signal.aborted) return "removed";
    if (pairings === null) return null;
    const pairingId = pairings.get(chat.environmentId);
    if (pairingId === undefined) return "removed";
    const next = [...readOutbox(), { ...chat, pairingId: pairingId ?? undefined }];
    try {
      await writeOutbox(next);
    } catch {
      return signal.aborted ? "removed" : null;
    }
    if (signal.aborted) {
      // Draft cleanup owns the attachments. The queued removal retries a failed rollback.
      pendingDiskCleanup = [];
      await writeOutbox(readOutbox()).catch(() => undefined);
      return "removed";
    }
    const queued = !readEnvironmentReady(chat.environmentId);
    publishOutbox(next);
    return { queued };
  });
}

/** Sends a refused chat again. */
export function retryQueuedChat(messageId: MessageId): Promise<boolean> {
  return runSerialized(async () => {
    const chats = readOutbox().map((chat) => {
      if (chat.messageId !== messageId) return chat;
      const { failure: _failure, ...retry } = chat;
      return retry;
    });
    try {
      await writeOutbox(chats);
    } catch {
      alert(
        mNow(msg("Could not start thread")),
        mNow(msg("The task could not be saved to the outbox.")),
      );
      return false;
    }
    publishOutbox(chats);
    return true;
  });
}

/** Keeps an unsent chat from sending, e.g. while its delete is confirmed; returns the release. */
export function holdQueuedChat(messageId: MessageId): () => void {
  toggle(heldAtom, messageId, true);
  return () => toggle(heldAtom, messageId, false);
}

/** Drops an unsent chat and its attachment files; false when it is being sent. */
export async function removeQueuedChat(messageId: MessageId): Promise<boolean> {
  const removed = await runSerialized(async () => {
    if (inFlight.has(messageId)) return false;
    const current = readOutbox();
    const chat = current.find((entry) => entry.messageId === messageId);
    if (chat === undefined) return true;
    const next = current.filter((entry) => entry.messageId !== messageId);
    await writeOutbox(next);
    attempts.delete(messageId);
    publishOutbox(next);
    return chat;
  });
  if (typeof removed === "boolean") return removed;
  discardAttachmentFiles(removed.attachments);
  return true;
}

// A removed environment's chats and queued messages are never sent, even if paired again.
clearWhenEnvironmentRemoved(async (environmentId) => {
  removalControllers.get(environmentId)?.abort();
  removalControllers.delete(environmentId);
  // An outbox that could not be read is never written, so its file is not overwritten unread.
  if (!(await startThreadOutbox())) return;
  for (const [key, session] of Object.entries(appAtomRegistry.get(offlineEditsAtom))) {
    if (session && key.startsWith(`${environmentId}:`)) endOfflineMessageEdit(key);
  }
  await runSerialized(async () => {
    const currentChats = readOutbox();
    const {
      next: nextMessages,
      discarded: discardedMsgAttachments,
      changed: existingChanged,
    } = existingOutbox.clearEnvironmentInMemory(environmentId);
    const hasMatchingChats = currentChats.some((chat) => chat.environmentId === environmentId);
    if (!pendingDiskCleanup && !hasMatchingChats && !existingChanged) return;
    const nextChats = currentChats.flatMap((chat) => {
      if (chat.environmentId !== environmentId) return [chat];
      attempts.delete(chat.messageId);
      (pendingDiskCleanup ??= []).push(...chat.attachments);
      return [];
    });
    if (discardedMsgAttachments.length > 0) {
      (pendingDiskCleanup ??= []).push(...discardedMsgAttachments);
    }
    if (hasMatchingChats) publishOutbox(nextChats);
    await writeOutbox(nextChats, nextMessages).catch(() => undefined);
  });
});
