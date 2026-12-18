import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { asLaunchingThread } from "@t3tools/client-runtime/state/thread-inbox";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  pendingThreadCreationShell,
  resolveThreadOutboxDeliveryAction,
  shouldRetryThreadOutboxDelivery,
  threadOutboxRetryDelayMs,
} from "@t3tools/client-runtime/state/thread-outbox";
import { threadFamilyRead, type ThreadFamilyRead } from "@t3tools/client-runtime/state/threads";
import {
  AuthOrchestrationOperateScope,
  type ChatAttachment,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  EnvironmentId,
  MessageId,
  ModelSelection,
  OrchestrationMessageContext,
  ProjectId,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import { restoreAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";

import { m as mNow } from "../i18n/messages.ts";
import { randomUUID, t3Platform } from "../platform/native.ts";
import { discardAttachmentFiles, SavedDraftAttachment } from "./attachmentCache.ts";
import { uploadAttachmentsForSend } from "./composerAttachments.ts";
import { environmentShell } from "./environments.ts";
import { alert } from "../ui/uikit.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession, serverEnvironment, sessionHasScope } from "./server.ts";
import { workspaceConnections } from "./threadList.ts";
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
 * Expo's file system; the trial keeps one file beside its caches, as it does its preferences.
 */
const OUTBOX_FILE = "thread-outbox.json";

const QueuedNewChat = Schema.Struct({
  environmentId: EnvironmentId,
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
  /** Context chips the first message carries, such as the pull request it is about. */
  context: Schema.optional(OrchestrationMessageContext),
  createdAt: Schema.String,
  /** Why the server refused it; it then waits for Retry or Delete. */
  failure: Schema.optional(Schema.String),
});
export type QueuedNewChat = typeof QueuedNewChat.Type;

const QueuedThreadMessage = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  messageId: MessageId,
  commandId: CommandId,
  text: Schema.String,
  attachments: Schema.Array(SavedDraftAttachment),
  context: Schema.optional(OrchestrationMessageContext),
  modelSelection: ModelSelection,
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  dispatchMode: Schema.optional(Schema.Literals(["auto", "queue", "steer", "restart"])),
  freshContext: Schema.optional(Schema.Boolean),
  compactBeforeSend: Schema.optional(Schema.Boolean),
  compactCommandId: Schema.optional(CommandId),
  compactMessageId: Schema.optional(MessageId),
  createdAt: Schema.String,
  failure: Schema.optional(Schema.String),
});
export type QueuedThreadMessage = typeof QueuedThreadMessage.Type;

const OutboxFile = Schema.Struct({
  chats: Schema.Array(Schema.Unknown),
  messages: Schema.optional(Schema.Array(Schema.Unknown)),
});
const decodeFile = Schema.decodeUnknownOption(Schema.fromJsonString(OutboxFile));
const isQueuedNewChat = Schema.is(QueuedNewChat);
const isQueuedThreadMessage = Schema.is(QueuedThreadMessage);
const encodeFile = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      chats: Schema.Array(QueuedNewChat),
      messages: Schema.Array(QueuedThreadMessage),
    }),
  ),
);

export const threadOutboxAtom = Atom.make<ReadonlyArray<QueuedNewChat>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:thread-outbox"),
);

export const existingThreadOutboxAtom = Atom.make<ReadonlyArray<QueuedThreadMessage>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:thread-outbox:messages"),
);

export const existingMessagesForThreadAtom = Atom.family((threadKey: string) =>
  Atom.make((get): ReadonlyArray<QueuedThreadMessage> =>
    get(existingThreadOutboxAtom).filter((entry) => chatThreadKey(entry) === threadKey),
  ).pipe(Atom.withLabel(`nitro:thread-outbox:messages:${threadKey}`)),
);

export const inFlightMessageIdsAtom = Atom.make<MessageIdSet>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:thread-outbox:messages-in-flight"),
);

const pendingMessageEnqueuesByThread = new Map<string, number>();

export function hasQueuedExistingMessages(target: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): boolean {
  const key = scopedThreadKey(target);
  if ((pendingMessageEnqueuesByThread.get(key) ?? 0) > 0) return true;
  return appAtomRegistry.get(existingMessagesForThreadAtom(key)).length > 0;
}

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

/** The chats the outbox is sending now; the list shows them as launching threads. */
export const launchingChatsAtom = Atom.make((get) => {
  const retrying = get(retryingAtom);
  const held = get(heldAtom);
  return get(threadOutboxAtom).filter(
    (chat) =>
      chat.failure === undefined &&
      retrying[chat.messageId] !== true &&
      held[chat.messageId] !== true &&
      get(environmentReadyAtom(chat.environmentId)),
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

let writes: Promise<void> = Promise.resolve();

/** A chat's thread key; passing the chat itself would key by its project. */
const chatThreadKey = (chat: Pick<QueuedNewChat, "environmentId" | "threadId">) =>
  scopedThreadKey({ environmentId: chat.environmentId, threadId: chat.threadId });

function publishOutbox(chats: ReadonlyArray<QueuedNewChat>) {
  // Keys first: setting the outbox can drain and deliver synchronously, publishing a newer list.
  appAtomRegistry.set(undeliveredThreadKeysAtom, new Set(chats.map(chatThreadKey)));
  appAtomRegistry.set(threadOutboxAtom, chats);
}

const readExistingOutbox = () => appAtomRegistry.get(existingThreadOutboxAtom);

function setOutbox(chats: ReadonlyArray<QueuedNewChat>): Promise<void> {
  publishOutbox(chats);
  writes = writes
    .catch(() => undefined)
    .then(() =>
      t3Platform().writeCacheFile(
        OUTBOX_FILE,
        encodeFile({ chats, messages: readExistingOutbox() }),
      ),
    );
  return writes;
}

/** Disk-first serialized mutation for existing-thread messages: write resolves before atom publication. */
function mutateExistingOutbox(
  mutate: (current: ReadonlyArray<QueuedThreadMessage>) => ReadonlyArray<QueuedThreadMessage>,
): Promise<boolean> {
  const next = writes
    .catch(() => undefined)
    .then(async () => {
      const updated = mutate(readExistingOutbox());
      await t3Platform().writeCacheFile(
        OUTBOX_FILE,
        encodeFile({ chats: readOutbox(), messages: updated }),
      );
      appAtomRegistry.set(existingThreadOutboxAtom, updated);
      return true;
    });
  writes = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

const readOutbox = () => appAtomRegistry.get(threadOutboxAtom);

function replaceChat(messageId: MessageId, change: (chat: QueuedNewChat) => QueuedNewChat | null) {
  const chats = readOutbox().flatMap((chat) => {
    if (chat.messageId !== messageId) return [chat];
    const next = change(chat);
    return next === null ? [] : [next];
  });
  return setOutbox(chats);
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
  attempts.delete(chat.messageId);
  discardAttachmentFiles(chat.attachments);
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
  return replaceChat(chat.messageId, () => null);
}

function scheduleRetry(chat: QueuedNewChat) {
  const attempt = (attempts.get(chat.messageId) ?? 0) + 1;
  attempts.set(chat.messageId, attempt);
  toggle(retryingAtom, chat.messageId, true);
  setTimeout(() => toggle(retryingAtom, chat.messageId, false), threadOutboxRetryDelayMs(attempt));
}

/** A refused chat stays listed as Unsent for Retry or Delete; the alert says why it stopped. */
function fail(chat: QueuedNewChat, message: string) {
  attempts.delete(chat.messageId);
  alert(mNow(msg("Could not start thread")), message);
  return replaceChat(chat.messageId, (current) => ({ ...current, failure: message }));
}

/**
 * One `startTurn` whose bootstrap creates the thread and, for a new worktree, prepares it first,
 * as apps/mobile's outbox delivers a new task. A thread the server already has was delivered.
 */
async function deliver(chat: QueuedNewChat) {
  inFlight.add(chat.messageId);
  try {
    const delivered = appAtomRegistry
      .get(environmentThreadShells.threadShellsAtom)
      .some((shell) => shell.environmentId === chat.environmentId && shell.id === chat.threadId);
    if (delivered) {
      await finish(chat);
      return;
    }
    const uploaded = await uploadAttachmentsForSend(chat.environmentId, chat.attachments);
    if (uploaded._tag === "Failed") {
      if (uploaded.temporary || !readEnvironmentReady(chat.environmentId)) scheduleRetry(chat);
      else await fail(chat, uploaded.message);
      return;
    }
    const workspace = await pullRequestWorkspace(chat);
    if (workspace === null) return;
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
      { reportFailure: false },
    );
    if (result._tag === "Success") {
      await finish(chat, uploaded.references);
      return;
    }
    await retryOrFail(chat, result.cause, mNow(msg("The thread could not be started.")));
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
async function pullRequestWorkspace(chat: QueuedNewChat) {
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
    { reportFailure: false },
  );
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

const existingReadyAtom = Atom.make((get) => {
  const retrying = get(retryingAtom);
  const firstByThread = new Map<string, QueuedThreadMessage>();
  for (const message of get(existingThreadOutboxAtom)) {
    const key = chatThreadKey(message);
    if (!firstByThread.has(key)) firstByThread.set(key, message);
  }
  const heads: Array<QueuedThreadMessage> = [];
  for (const head of firstByThread.values()) {
    if (head.failure !== undefined || retrying[head.messageId] === true) continue;
    const connected = get(workspaceConnections.environmentsAtom).some(
      (environment) =>
        environment.environmentId === head.environmentId &&
        environment.connectionState === "connected",
    );
    const operate = sessionHasScope(
      get(environmentSession.sessionStateAtom(head.environmentId)),
      AuthOrchestrationOperateScope,
    );
    if (connected && operate) heads.push(head);
  }
  return heads;
}).pipe(Atom.withLabel("nitro:thread-outbox:messages-ready"));

const inFlightMessageThreads = new Set<string>();
const acceptedExistingPendingCleanup = new Set<MessageId>();
const existingFamilyReleases = new Map<MessageId, () => void>();

function releaseExistingFamily(messageId: MessageId) {
  const release = existingFamilyReleases.get(messageId);
  if (release) {
    existingFamilyReleases.delete(messageId);
    release();
  }
}

async function deliverExistingMessage(message: QueuedThreadMessage) {
  const threadKey = chatThreadKey(message);
  if (inFlightMessageThreads.has(threadKey)) return;
  inFlightMessageThreads.add(threadKey);
  toggle(inFlightMessageIdsAtom, message.messageId, true);
  let shouldRedrain = false;
  try {
    // If dispatch already succeeded earlier and only local removal failed, finish cleanup
    // without re-sending or rotating commandId.
    if (acceptedExistingPendingCleanup.has(message.messageId)) {
      try {
        await mutateExistingOutbox((list) =>
          list.filter((entry) => entry.messageId !== message.messageId),
        );
        acceptedExistingPendingCleanup.delete(message.messageId);
        attempts.delete(message.messageId);
        releaseExistingFamily(message.messageId);
        discardAttachmentFiles(message.attachments);
        releaseSavedModelPick(message, message.modelSelection);
        shouldRedrain = true;
      } catch {
        scheduleMessageRetry(message);
      }
      return;
    }

    const shellStatus = appAtomRegistry.get(environmentShell.statusAtom(message.environmentId));
    let threadExists = appAtomRegistry
      .get(environmentThreadShells.threadShellsAtom)
      .some(
        (shell) => shell.environmentId === message.environmentId && shell.id === message.threadId,
      );
    let familyRead: ThreadFamilyRead | undefined;
    if (!threadExists) {
      const serverConfig = appAtomRegistry.get(
        serverEnvironment.configValueAtom(message.environmentId),
      );
      if (serverConfig?.shellThreadFamilies === true) {
        if (!existingFamilyReleases.has(message.messageId)) {
          const releaseMount = threadFamilies.mount(
            appAtomRegistry,
            message.environmentId,
            message.threadId,
          );
          const unsub = appAtomRegistry.subscribe(
            threadFamilies.familyAtom(message.environmentId, message.threadId),
            () => drainExisting(appAtomRegistry.get(existingReadyAtom)),
          );
          existingFamilyReleases.set(message.messageId, () => {
            unsub();
            releaseMount();
          });
        }
        familyRead = threadFamilyRead(
          appAtomRegistry.get(threadFamilies.familyAtom(message.environmentId, message.threadId)),
        );
        if (familyRead === "settled") {
          threadExists = appAtomRegistry
            .get(environmentThreadShells.threadShellsAtom)
            .some(
              (shell) =>
                shell.environmentId === message.environmentId && shell.id === message.threadId,
            );
        } else if (familyRead === "failed") {
          threadFamilies.refresh(appAtomRegistry, message.environmentId, message.threadId);
        }
      }
    }
    const action = resolveThreadOutboxDeliveryAction({
      isCreation: false,
      threadExists,
      shellStatus,
      environmentConnected: true,
      ...(familyRead !== undefined ? { familyRead } : {}),
    });
    if (action === "wait") return;
    if (action === "remove") {
      attempts.delete(message.messageId);
      releaseExistingFamily(message.messageId);
      try {
        await mutateExistingOutbox((list) =>
          list.filter((entry) => entry.messageId !== message.messageId),
        );
        discardAttachmentFiles(message.attachments);
        releaseSavedModelPick(message, message.modelSelection);
        shouldRedrain = true;
      } catch {
        scheduleMessageRetry(message);
      }
      return;
    }

    const uploaded = await uploadAttachmentsForSend(message.environmentId, message.attachments);
    if (uploaded._tag === "Failed") {
      if (uploaded.temporary || !readEnvironmentReady(message.environmentId)) {
        scheduleMessageRetry(message);
      } else {
        releaseExistingFamily(message.messageId);
        await failExistingMessage(message, uploaded.message).catch(() => {
          scheduleMessageRetry(message);
        });
      }
      return;
    }
    if (message.compactBeforeSend) {
      const compactResult = await runAtomCommand(
        appAtomRegistry,
        threadEnvironment.startTurn,
        {
          environmentId: message.environmentId,
          input: {
            ...(message.compactCommandId ? { commandId: message.compactCommandId } : {}),
            threadId: message.threadId,
            message: {
              messageId: message.compactMessageId ?? MessageId.make(randomUUID()),
              role: "user",
              text: "/compact",
              attachments: [],
              idleCompaction: "onReturn",
            },
            modelSelection: message.modelSelection,
            runtimeMode: message.runtimeMode ?? DEFAULT_RUNTIME_MODE,
            interactionMode: message.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE,
          },
        },
        { reportFailure: false },
      );
      if (compactResult._tag !== "Success") {
        await retryOrFailExistingMessage(
          message,
          compactResult.cause,
          mNow(msg("The message could not be sent.")),
        ).catch(() => {
          scheduleMessageRetry(message);
        });
        return;
      }
      // Best-effort clear compactBeforeSend; compactCommandId deduplicates any retry if write fails.
      await mutateExistingOutbox((list) =>
        list.map((entry) =>
          entry.messageId === message.messageId ? { ...entry, compactBeforeSend: false } : entry,
        ),
      ).catch(() => undefined);
    }
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.startTurn,
      {
        environmentId: message.environmentId,
        input: {
          commandId: message.commandId,
          threadId: message.threadId,
          message: {
            messageId: message.messageId,
            role: "user",
            text: restoreAttachmentOnlyBootstrapPrompt(
              message.text,
              uploaded.references.length > 0,
            ),
            attachments: uploaded.references,
            ...(message.context ? { context: message.context } : {}),
          },
          modelSelection: message.modelSelection,
          runtimeMode: message.runtimeMode ?? DEFAULT_RUNTIME_MODE,
          interactionMode: message.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE,
          ...(message.dispatchMode ? { dispatchMode: message.dispatchMode } : {}),
          ...(message.freshContext ? { freshContext: true } : {}),
          createdAt: message.createdAt,
        },
      },
      { reportFailure: false },
    );
    if (result._tag === "Success") {
      attempts.delete(message.messageId);
      releaseExistingFamily(message.messageId);
      try {
        await mutateExistingOutbox((list) =>
          list.filter((entry) => entry.messageId !== message.messageId),
        );
        acceptedExistingPendingCleanup.delete(message.messageId);
        discardAttachmentFiles(message.attachments);
        releaseSavedModelPick(message, message.modelSelection);
        shouldRedrain = true;
      } catch {
        acceptedExistingPendingCleanup.add(message.messageId);
        scheduleMessageRetry(message);
      }
      return;
    }
    await retryOrFailExistingMessage(
      message,
      result.cause,
      mNow(msg("The message could not be sent.")),
    ).catch(() => {
      scheduleMessageRetry(message);
    });
  } finally {
    toggle(inFlightMessageIdsAtom, message.messageId, false);
    inFlightMessageThreads.delete(threadKey);
    // Restart drain only when this message finished and left the queue so waiting messages do not spin.
    if (shouldRedrain) {
      queueMicrotask(() => {
        drainExisting(appAtomRegistry.get(existingReadyAtom));
      });
    }
  }
}

function scheduleMessageRetry(message: QueuedThreadMessage) {
  const attempt = (attempts.get(message.messageId) ?? 0) + 1;
  attempts.set(message.messageId, attempt);
  toggle(retryingAtom, message.messageId, true);
  setTimeout(
    () => toggle(retryingAtom, message.messageId, false),
    threadOutboxRetryDelayMs(attempt),
  );
}

async function failExistingMessage(message: QueuedThreadMessage, reason: string) {
  attempts.delete(message.messageId);
  await mutateExistingOutbox((list) =>
    list.map((entry) =>
      entry.messageId === message.messageId ? { ...entry, failure: reason } : entry,
    ),
  );
}

function retryOrFailExistingMessage(
  message: QueuedThreadMessage,
  cause: Cause.Cause<unknown>,
  fallback: string,
) {
  const error = Cause.squash(cause);
  if (Cause.hasInterrupts(cause) || shouldRetryThreadOutboxDelivery(error)) {
    scheduleMessageRetry(message);
    return Promise.resolve();
  }
  return failExistingMessage(
    message,
    error instanceof Error ? (errorDisplayMessage(error, mNow) ?? error.message) : fallback,
  );
}

function drain(sending: ReadonlyArray<QueuedNewChat>) {
  for (const chat of sending) {
    if (!inFlight.has(chat.messageId)) void deliver(chat);
  }
}

function drainExisting(heads: ReadonlyArray<QueuedThreadMessage>) {
  for (const message of heads) {
    if (!inFlightMessageThreads.has(chatThreadKey(message))) {
      void deliverExistingMessage(message).catch(() => {
        scheduleMessageRetry(message);
      });
    }
  }
}

let started: Promise<boolean> | undefined;

/**
 * Reads the saved outbox and sends whatever can go. Call once at app start. A failed read
 * resolves false and is retried by the next send, so the saved file is never overwritten unread.
 */
export function startThreadOutbox(): Promise<boolean> {
  started ??= t3Platform()
    .readCacheFile(OUTBOX_FILE)
    .then(
      (raw) => {
        const saved = raw === undefined ? Option.none() : decodeFile(raw);
        // One unreadable chat drops only itself.
        const chats = Option.isSome(saved) ? saved.value.chats.filter(isQueuedNewChat) : [];
        const messages = Option.isSome(saved)
          ? (saved.value.messages ?? []).filter(isQueuedThreadMessage)
          : [];
        if (chats.length > 0) {
          const outbox = readOutbox();
          const ids = new Set(outbox.map((chat) => chat.messageId));
          const restored = chats.filter((chat) => !ids.has(chat.messageId));
          if (restored.length > 0) publishOutbox([...outbox, ...restored]);
        }
        if (messages.length > 0) {
          const existing = readExistingOutbox();
          const ids = new Set(existing.map((entry) => entry.messageId));
          const restored = messages.filter((entry) => !ids.has(entry.messageId));
          if (restored.length > 0) {
            appAtomRegistry.set(existingThreadOutboxAtom, [...existing, ...restored]);
          }
        }
        appAtomRegistry.subscribe(launchingChatsAtom, drain, { immediate: true });
        appAtomRegistry.subscribe(existingReadyAtom, drainExisting, { immediate: true });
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
 * ready, so it lists as Unsent rather than starting now. Null when the saved outbox could not be
 * read: nothing was queued, so the caller keeps the draft.
 */
export async function enqueueNewChat(
  chat: QueuedNewChat,
): Promise<{ readonly queued: boolean } | null> {
  if (!(await startThreadOutbox())) return null;
  const queued = !readEnvironmentReady(chat.environmentId);
  await setOutbox([...readOutbox(), chat]);
  return { queued };
}

/** Sends a refused chat again. */
export function retryQueuedChat(messageId: MessageId): Promise<void> {
  attempts.delete(messageId);
  return replaceChat(messageId, ({ failure: _failure, ...chat }) => chat);
}

/** Keeps an unsent chat from sending, e.g. while its delete is confirmed; returns the release. */
export function holdQueuedChat(messageId: MessageId): () => void {
  toggle(heldAtom, messageId, true);
  return () => toggle(heldAtom, messageId, false);
}

/** Drops an unsent chat and its attachment files; false when it is being sent. */
export async function removeQueuedChat(messageId: MessageId): Promise<boolean> {
  if (inFlight.has(messageId)) return false;
  const chat = readOutbox().find((entry) => entry.messageId === messageId);
  if (chat === undefined) return true;
  attempts.delete(messageId);
  try {
    await replaceChat(messageId, () => null);
  } catch (error) {
    // The saved file still holds the chat and would send it on the next start, so keep it listed.
    if (!readOutbox().some((entry) => entry.messageId === messageId)) {
      publishOutbox([...readOutbox(), chat]);
    }
    throw error;
  }
  discardAttachmentFiles(chat.attachments);
  return true;
}

export async function enqueueExistingThreadMessage(message: QueuedThreadMessage): Promise<boolean> {
  const key = chatThreadKey(message);
  pendingMessageEnqueuesByThread.set(key, (pendingMessageEnqueuesByThread.get(key) ?? 0) + 1);
  try {
    if (!(await startThreadOutbox())) return false;
    const record: QueuedThreadMessage = {
      ...message,
      ...(message.compactBeforeSend
        ? {
            compactCommandId: message.compactCommandId ?? CommandId.make(randomUUID()),
            compactMessageId: message.compactMessageId ?? MessageId.make(randomUUID()),
          }
        : {}),
    };
    return await mutateExistingOutbox((list) => [
      ...list.filter((entry) => entry.messageId !== record.messageId),
      record,
    ]);
  } catch {
    return false;
  } finally {
    const remaining = (pendingMessageEnqueuesByThread.get(key) ?? 1) - 1;
    if (remaining <= 0) pendingMessageEnqueuesByThread.delete(key);
    else pendingMessageEnqueuesByThread.set(key, remaining);
  }
}

export function retryQueuedMessage(messageId: MessageId): Promise<boolean> {
  attempts.delete(messageId);
  return mutateExistingOutbox((list) =>
    list.map((entry) => {
      if (entry.messageId !== messageId || entry.failure === undefined) return entry;
      const { failure: _failure, ...rest } = entry;
      return { ...rest, commandId: CommandId.make(randomUUID()) };
    }),
  );
}

export async function removeQueuedMessage(messageId: MessageId): Promise<boolean> {
  if (appAtomRegistry.get(inFlightMessageIdsAtom)[messageId] === true) return false;
  const target = readExistingOutbox().find((entry) => entry.messageId === messageId);
  if (target === undefined) return true;
  attempts.delete(messageId);
  await mutateExistingOutbox((list) => list.filter((entry) => entry.messageId !== messageId));
  discardAttachmentFiles(target.attachments);
  releaseSavedModelPick(target, target.modelSelection);
  return true;
}

// A removed environment's chats and messages are never sent, even if that machine is paired again.
clearWhenEnvironmentRemoved(async (environmentId) => {
  // An outbox that could not be read is never written, so its file is not overwritten unread.
  if (!(await startThreadOutbox())) return;
  const removedChats = readOutbox().filter((chat) => chat.environmentId === environmentId);
  for (const chat of removedChats) attempts.delete(chat.messageId);
  await Promise.all(removedChats.map((chat) => replaceChat(chat.messageId, () => null)));
  let removedMessages: Array<QueuedThreadMessage> = [];
  await mutateExistingOutbox((list) => {
    removedMessages = list.filter((entry) => entry.environmentId === environmentId);
    for (const entry of removedMessages) attempts.delete(entry.messageId);
    return list.filter((entry) => entry.environmentId !== environmentId);
  });
  for (const entry of removedMessages) releaseExistingFamily(entry.messageId);
  discardAttachmentFiles([
    ...removedChats.flatMap((chat) => chat.attachments),
    ...removedMessages.flatMap((entry) => entry.attachments),
  ]);
});
