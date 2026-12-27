import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { currentThreadGroup } from "@t3tools/client-runtime/state/thread-groups";
import { asLaunchingThread } from "@t3tools/client-runtime/state/thread-inbox";
import { provideAtomRuntime, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  canDeletePendingThreadCreationLocally,
  pendingThreadCreationShell,
  resolveThreadOutboxDeliveryAction,
  shouldRetryThreadOutboxDelivery,
  threadOutboxRetryDelayMs,
} from "@t3tools/client-runtime/state/thread-outbox";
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
import { m as mNow } from "../i18n/messages.ts";
import { t3Platform } from "../platform/native.ts";
import { discardAttachmentFiles, SavedDraftAttachment } from "./attachmentCache.ts";
import { unsentAttachmentsAtom, uploadAttachmentsForSend } from "./composerAttachments.ts";
import { environmentShell } from "./environments.ts";
import { alert } from "../ui/uikit.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession, serverEnvironment, sessionHasScope } from "./server.ts";
import { workspaceConnections } from "./threadList.ts";
import {
  environmentThreadShells,
  releaseSavedModelPick,
  threadEnvironment,
  undeliveredThreadKeysAtom,
} from "./threads.ts";
import { gitEnvironment } from "./vcs.ts";
import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";

/**
 * apps/mobile's thread outbox, for new threads only: a new thread is saved here first and sent
 * once its environment is connected, its thread list live and this session may operate it, so a
 * task typed offline starts when the machine is back. apps/mobile keeps one file per message with
 * Expo's file system; the trial keeps one file beside its caches, as it does its preferences.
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

const OutboxFile = Schema.Struct({ chats: Schema.Array(Schema.Unknown) });
const decodeFile = Schema.decodeUnknownOption(Schema.fromJsonString(OutboxFile));
const isQueuedNewChat = Schema.is(QueuedNewChat);
const encodeFile = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ chats: Schema.Array(QueuedNewChat) })),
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
  const liveMessageIds = new Set(chats.map((chat) => chat.messageId));
  for (const messageId of dispatchedToServer) {
    if (!liveMessageIds.has(messageId)) dispatchedToServer.delete(messageId);
  }
  // Keys first: setting the outbox can drain and deliver synchronously, publishing a newer list.
  appAtomRegistry.set(undeliveredThreadKeysAtom, new Set(chats.map(chatThreadKey)));
  appAtomRegistry.set(threadOutboxAtom, chats);
}

async function writeOutbox(chats: ReadonlyArray<QueuedNewChat>): Promise<void> {
  await t3Platform().writeCacheFile(OUTBOX_FILE, encodeFile({ chats }));
  if (pendingDiskCleanup) {
    discardAttachmentFiles(pendingDiskCleanup);
    pendingDiskCleanup = undefined;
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
const deliveryControllers = new Map<MessageId, AbortController>();
const deliveryPromises = new Map<MessageId, Promise<void>>();
/** Chats whose `startTurn` was sent and not refused, so the server may have the thread. */
const dispatchedToServer = new Set<MessageId>();
/** Local deletions under way; a second delete of the same chat joins the first. */
const cancelling = new Map<MessageId, Promise<"removed" | "not-local">>();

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
  const envSignal = removalSignal(chat.environmentId);
  const controller = new AbortController();
  const onEnvAbort = () => controller.abort();
  if (envSignal.aborted) {
    controller.abort();
  } else {
    envSignal.addEventListener("abort", onEnvAbort, { once: true });
  }
  const { signal } = controller;
  deliveryControllers.set(chat.messageId, controller);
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
    const dispatchedBefore = dispatchedToServer.has(chat.messageId);
    dispatchedToServer.add(chat.messageId);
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
    // Only a refusal of the first send proves the server has no thread; a lost reply does not.
    if (!dispatchedBefore && !canRetry(result.cause)) dispatchedToServer.delete(chat.messageId);
    await retryOrFail(chat, result.cause, mNow(msg("The thread could not be started.")));
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    envSignal.removeEventListener("abort", onEnvAbort);
    if (deliveryControllers.get(chat.messageId) === controller) {
      deliveryControllers.delete(chat.messageId);
    }
    inFlight.delete(chat.messageId);
  }
}

function canRetry(cause: Cause.Cause<unknown>): boolean {
  return Cause.hasInterrupts(cause) || shouldRetryThreadOutboxDelivery(Cause.squash(cause));
}

function retryOrFail(chat: QueuedNewChat, cause: Cause.Cause<unknown>, fallback: string) {
  if (canRetry(cause)) {
    scheduleRetry(chat);
    return Promise.resolve();
  }
  const error = Cause.squash(cause);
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
    if (!inFlight.has(chat.messageId) && !cancelling.has(chat.messageId)) {
      const promise = deliver(chat).finally(() => {
        if (deliveryPromises.get(chat.messageId) === promise) {
          deliveryPromises.delete(chat.messageId);
        }
      });
      deliveryPromises.set(chat.messageId, promise);
    }
  }
}

let started: Promise<boolean> | undefined;

function readPairings() {
  return OutboxPairings.pipe(
    Effect.flatten,
    provideAtomRuntime(appAtomRegistry, connectionAtomRuntime),
    Effect.runPromise,
  ).catch(() => null);
}

/**
 * Reads the saved outbox and sends whatever can go. Call once at app start. A failed read
 * resolves false and is retried by the next send, so the saved file is never overwritten unread.
 */
export function startThreadOutbox(): Promise<boolean> {
  started ??= t3Platform()
    .readCacheFile(OUTBOX_FILE)
    .then(
      async (raw) => {
        const saved = raw === undefined ? Option.none() : decodeFile(raw);
        // One unreadable chat drops only itself.
        const chats = Option.isSome(saved) ? saved.value.chats.filter(isQueuedNewChat) : [];
        if (chats.length > 0) {
          const pairings = await readPairings();
          if (pairings === null) {
            started = undefined;
            return false;
          }
          const outbox = readOutbox();
          const ids = new Set(outbox.map((chat) => chat.messageId));
          const restored = [...outbox];
          for (const chat of chats) {
            if (pairings.get(chat.environmentId) !== (chat.pairingId ?? null)) {
              (pendingDiskCleanup ??= []).push(...chat.attachments);
            } else if (!ids.has(chat.messageId)) restored.push(chat);
          }
          if (pendingDiskCleanup) await writeOutbox(restored).catch(() => undefined);
          if (restored.length > outbox.length) publishOutbox(restored);
        }
        appAtomRegistry.subscribe(
          sendableChatsAtom,
          (chats) => appAtomRegistry.set(unsentAttachmentsAtom, chats),
          { immediate: true },
        );
        appAtomRegistry.subscribe(launchingChatsAtom, drain, { immediate: true });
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

function findLocalLaunchingChat(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): QueuedNewChat | null {
  const key = scopedThreadKey({ environmentId, threadId });
  const chat = readOutbox().find(
    (entry) => entry.environmentId === environmentId && entry.threadId === threadId,
  );
  const canDeleteLocally = canDeletePendingThreadCreationLocally({
    serverShellExists: appAtomRegistry
      .get(environmentThreadShells.threadShellsAtom)
      .some((shell) => shell.environmentId === environmentId && shell.id === threadId),
    creationDelivered: appAtomRegistry
      .get(deliveredChatsAtom)
      .some((delivered) => chatThreadKey(delivered) === key),
    hasQueuedCreation: chat !== undefined,
    creationDispatchedToServer: chat !== undefined && dispatchedToServer.has(chat.messageId),
  });
  return canDeleteLocally && chat !== undefined ? chat : null;
}

/** Whether `(environmentId, threadId)` is a local outbox launch not yet dispatched to the server. */
export function hasLocalLaunchingChat(environmentId: EnvironmentId, threadId: ThreadId): boolean {
  return findLocalLaunchingChat(environmentId, threadId) !== null;
}

/**
 * Cancels and removes a local outbox launch that has not yet been dispatched to the server,
 * aborting any in-flight attachment upload or PR checkout. Returns `"not-local"` once dispatched
 * or present on the server so callers fall through to server deletion.
 */
export function cancelLaunchingChat(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): Promise<"removed" | "not-local"> {
  const target = findLocalLaunchingChat(environmentId, threadId);
  if (target === null) return Promise.resolve("not-local");
  const running = cancelling.get(target.messageId);
  if (running !== undefined) return running;
  const cancellation = removeLaunchingChat(target);
  cancelling.set(target.messageId, cancellation);
  return cancellation;
}

async function removeLaunchingChat(target: QueuedNewChat): Promise<"removed" | "not-local"> {
  deliveryControllers.get(target.messageId)?.abort();
  let removedFromOutbox = false;
  try {
    const removed = await runSerialized(async () => {
      const live = findLocalLaunchingChat(target.environmentId, target.threadId);
      if (live === null) return null;
      const next = readOutbox().filter((entry) => entry.messageId !== live.messageId);
      await writeOutbox(next);
      attempts.delete(live.messageId);
      toggle(retryingAtom, live.messageId, false);
      publishOutbox(next);
      return live;
    });
    if (removed === null) return "not-local";
    removedFromOutbox = true;
    releaseSavedModelPick(removed, removed.modelSelection);
    discardAttachmentFiles(removed.attachments);
    return "removed";
  } finally {
    cancelling.delete(target.messageId);
    if (!removedFromOutbox && readOutbox().some((entry) => entry.messageId === target.messageId)) {
      const settling = deliveryPromises.get(target.messageId) ?? Promise.resolve();
      void settling.finally(() => {
        if (!cancelling.has(target.messageId)) {
          drain(appAtomRegistry.get(launchingChatsAtom));
        }
      });
    }
  }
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

// A removed environment's chats are never sent, even if that machine is paired again.
clearWhenEnvironmentRemoved(async (environmentId) => {
  removalControllers.get(environmentId)?.abort();
  removalControllers.delete(environmentId);
  // An outbox that could not be read is never written, so its file is not overwritten unread.
  if (!(await startThreadOutbox())) return;
  await settleChats((chat) => chat.environmentId === environmentId);
});
