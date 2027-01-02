import { setBackgroundUse } from "@t3tools/client-runtime/connection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadHasCaughtUpTo, visibleThreadRefs } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { currentThreadGroup } from "@t3tools/client-runtime/state/thread-groups";
import { asLaunchingThread } from "@t3tools/client-runtime/state/thread-inbox";
import {
  isAtomCommandOutcomeUnknown,
  provideAtomRuntime,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import { isBackgroundWorkRefusal } from "@t3tools/client-runtime/state/thread-execution";
import {
  nextQueuedMessages,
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
import { isNativeMaintenanceCommand, ThreadGroup } from "@t3tools/contracts/orchestrationV2";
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
import { readDocumentFileMovedFromCache } from "../platform/documentFile.ts";
import { t3Platform } from "../platform/native.ts";
import {
  discardAttachmentFiles,
  keepAttachmentFiles,
  SavedDraftAttachment,
} from "./attachmentCache.ts";
import {
  restoreDraftAttachments,
  unsentAttachmentsAtom,
  uploadAttachmentsForSend,
} from "./composerAttachments.ts";
import {
  flushComposerDrafts,
  readComposerDraft,
  restoreComposerDraft,
  returnToComposer,
  setFreshSessionPending,
  setNewChatTarget,
  setSentOverSuggestion,
  waitForComposerDraftsLoaded,
} from "./composerDrafts.ts";
import { environmentShell } from "./environments.ts";
import { alert } from "../ui/uikit.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession, serverEnvironment, sessionHasScope } from "./server.ts";
import { workspaceConnections } from "./threadList.ts";
import { armLiveActivityForThread, setComposerNotice } from "./threadRun.ts";
import {
  composerSettingsAtom,
  environmentThreadShells,
  releaseSavedModelPick,
  setComposerModelSelection,
  settlePendingSend,
  threadEnvironment,
  trackPendingSend,
  undeliveredThreadKeysAtom,
} from "./threads.ts";
import { gitEnvironment } from "./vcs.ts";
import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";

/**
 * apps/mobile's thread outbox: a new thread, or a message to one, is saved here first and sent once
 * its environment can take it. One documents file holds all of it, which the OS never purges.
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
  /** The thread starts as a captain. */
  captain: Schema.optional(Schema.Boolean),
  /** The group the thread starts in, under the group's name when it is sent. */
  group: Schema.optional(ThreadGroup),
  /** Context chips the first message carries, such as the pull request it is about. */
  context: Schema.optional(OrchestrationMessageContext),
  createdAt: Schema.String,
  /** Why the server refused it; it then waits for Retry or Delete. */
  failure: Schema.optional(Schema.String),
  /** A send of it may have arrived; only a resend under the same command ID is safe. */
  attempted: Schema.optional(Schema.Boolean),
  /** Taken back into the new-chat draft of this thread ID, so it is never sent. */
  returnedTo: Schema.optional(ThreadId),
});
export type QueuedNewChat = typeof QueuedNewChat.Type;

/** A message to an existing thread, with what its send was decided on. */
const QueuedReply = Schema.Struct({
  environmentId: EnvironmentId,
  pairingId: Schema.optional(Schema.String),
  threadId: ThreadId,
  messageId: MessageId,
  commandId: CommandId,
  text: Schema.String,
  attachments: Schema.Array(SavedDraftAttachment),
  context: Schema.optional(OrchestrationMessageContext),
  /** The composer's pick; absent leaves the thread on its own model. */
  modelSelection: Schema.optional(ModelSelection),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  dispatchMode: Schema.Literals(["start", "queue", "steer", "restart"]),
  freshContext: Schema.optional(Schema.Boolean),
  /** Sends `/compact` ahead of the message, which queues behind it. */
  compactFirst: Schema.optional(Schema.Boolean),
  createdAt: Schema.String,
  /** A send of it may have arrived; only a resend under the same command ID is safe. */
  attempted: Schema.optional(Schema.Boolean),
  /** Taken back into its thread's draft, so it is never sent. */
  returned: Schema.optional(Schema.Boolean),
});
export type QueuedReply = typeof QueuedReply.Type;

const OutboxFile = Schema.Struct({
  chats: Schema.Array(Schema.Unknown),
  replies: Schema.optionalKey(Schema.Array(Schema.Unknown)),
});
const decodeFile = Schema.decodeUnknownOption(Schema.fromJsonString(OutboxFile));
const isQueuedNewChat = Schema.is(QueuedNewChat);
const isQueuedReply = Schema.is(QueuedReply);
const encodeChat = Schema.encodeSync(QueuedNewChat);
const encodeReply = Schema.encodeSync(QueuedReply);
const encodeFile = Schema.encodeSync(Schema.fromJsonString(OutboxFile));

/** Saved entries this build cannot read, such as a newer one's. They are written back as read. */
let unreadable: {
  readonly chats: ReadonlyArray<unknown>;
  readonly replies: ReadonlyArray<unknown>;
} = { chats: [], replies: [] };
/** Entries a draft took back. The file keeps them, marked, until that draft is on disk too. */
let returned: {
  readonly chats: ReadonlyArray<QueuedNewChat>;
  readonly replies: ReadonlyArray<QueuedReply>;
} = { chats: [], replies: [] };
const belongsTo = (environmentId: EnvironmentId) => (entry: unknown) =>
  typeof entry === "object" &&
  entry !== null &&
  "environmentId" in entry &&
  entry.environmentId === environmentId;

export const threadOutboxAtom = Atom.make<ReadonlyArray<QueuedNewChat>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:thread-outbox"),
);

/** Messages to existing threads, each thread's in the order they were sent. */
const queuedRepliesAtom = Atom.make<ReadonlyArray<QueuedReply>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:thread-outbox:replies"),
);

/** Entries waiting out a retry backoff after a transient failure, or held by the user's own action. */
type MessageIdSet = Readonly<Partial<Record<MessageId, true>>>;
const retryingAtom = Atom.make<MessageIdSet>({}).pipe(Atom.keepAlive);
const heldAtom = Atom.make<MessageIdSet>({}).pipe(Atom.keepAlive);
const sendingRepliesAtom = Atom.make<MessageIdSet>({}).pipe(Atom.keepAlive);

function toggle(atom: typeof retryingAtom, messageId: MessageId, on: boolean) {
  const { [messageId]: _current, ...rest } = appAtomRegistry.get(atom);
  appAtomRegistry.set(atom, on ? { ...rest, [messageId]: true } : rest);
}

/** Whether a message to an existing thread can go out; the server itself refuses a missing thread. */
const environmentOperableAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(workspaceConnections.environmentsAtom).some(
        (environment) =>
          environment.environmentId === environmentId &&
          environment.connectionState === "connected",
      ) &&
      get(serverEnvironment.configValueAtom(environmentId)) !== null &&
      sessionHasScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthOrchestrationOperateScope,
      ),
  ),
);

const environmentReadyAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentOperableAtom(environmentId)) &&
      resolveThreadOutboxDeliveryAction({
        isCreation: true,
        threadExists: false,
        shellStatus: get(environmentShell.statusAtom(environmentId)),
        environmentConnected: true,
      }) === "send",
  ),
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

/** Failed sends per chat. Not reactive: write it before the atom change that shows it. */
const attempts = new Map<MessageId, number>();

/** The chats the outbox may send now, first sends and retries alike, hidden threads included. */
const dispatchableChatsAtom = Atom.make((get) => {
  const retrying = get(retryingAtom);
  return get(sendableChatsAtom).filter(
    (chat) => retrying[chat.messageId] !== true && get(environmentReadyAtom(chat.environmentId)),
  );
}).pipe(Atom.withLabel("nitro:thread-outbox:dispatchable"));

const nextRepliesAtom = Atom.make((get) => {
  const held = get(heldAtom);
  return nextQueuedMessages(get(queuedRepliesAtom)).filter(
    (reply) => held[reply.messageId] !== true,
  );
});

const dispatchableRepliesAtom = Atom.make((get) => {
  const retrying = get(retryingAtom);
  return get(nextRepliesAtom).filter(
    (reply) =>
      retrying[reply.messageId] !== true && get(environmentOperableAtom(reply.environmentId)),
  );
}).pipe(Atom.withLabel("nitro:thread-outbox:dispatchable-replies"));

/**
 * The chats on their first send; the list shows them as launching threads. A retry stays in its
 * Unsent row, so the rows below do not move on every attempt.
 */
export const launchingChatsAtom = Atom.make((get) =>
  visibleThreadRefs(
    get(dispatchableChatsAtom),
    get(environmentThreadShells.hiddenThreadKeysAtom),
  ).filter((chat) => !attempts.has(chat.messageId)),
).pipe(Atom.withLabel("nitro:thread-outbox:sending"));

export type PendingTask = QueuedNewChat & { readonly key: string };

/** apps/mobile's "Unsent" rows: queued chats waiting or being retried, newest first. */
export const pendingTasksAtom = Atom.make((get): ReadonlyArray<PendingTask> => {
  const sending = new Set(get(launchingChatsAtom).map((chat) => chat.messageId));
  return visibleThreadRefs(get(threadOutboxAtom), get(environmentThreadShells.hiddenThreadKeysAtom))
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
let pendingDiskCleanup: Array<typeof SavedDraftAttachment.Type> | undefined;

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
  void keepAttachmentFiles(chats.flatMap((chat) => chat.attachments));
  // Keys first: setting the outbox can drain and deliver synchronously, publishing a newer list.
  appAtomRegistry.set(undeliveredThreadKeysAtom, new Set(chats.map(chatThreadKey)));
  appAtomRegistry.set(threadOutboxAtom, chats);
}

function publishReplies(replies: ReadonlyArray<QueuedReply>) {
  void keepAttachmentFiles(replies.flatMap((reply) => reply.attachments));
  appAtomRegistry.set(queuedRepliesAtom, replies);
}

const readOutbox = () => appAtomRegistry.get(threadOutboxAtom);
const readReplies = () => appAtomRegistry.get(queuedRepliesAtom);

/**
 * Sends under way. The file marks them as attempted from before they start, because the app can be
 * killed ahead of the answer; in memory only a lost answer does.
 */
const startedSends = new Set<MessageId>();
const asSaved = <Entry extends QueuedNewChat | QueuedReply>(entry: Entry): Entry =>
  startedSends.has(entry.messageId) ? { ...entry, attempted: true } : entry;

async function writeOutbox({ chats = readOutbox(), replies = readReplies() }): Promise<void> {
  await t3Platform().writeDocumentFile(
    OUTBOX_FILE,
    encodeFile({
      chats: [
        ...[...returned.chats, ...chats].map((chat) => encodeChat(asSaved(chat))),
        ...unreadable.chats,
      ],
      replies: [
        ...[...returned.replies, ...replies].map((reply) => encodeReply(asSaved(reply))),
        ...unreadable.replies,
      ],
    }),
  );
  if (pendingDiskCleanup) {
    discardAttachmentFiles(pendingDiskCleanup);
    pendingDiskCleanup = undefined;
  }
}

// Delivery and machine removal are final even if saving fails. The next successful
// write persists the whole list, so only then can we discard the old file's attachments.
function settleChats(matches: (chat: QueuedNewChat) => boolean, failure?: string) {
  return runSerialized(async () => {
    const current = readOutbox();
    if (!pendingDiskCleanup && !current.some(matches)) return;
    const chats = current.flatMap((chat) => {
      if (!matches(chat)) return [chat];
      attempts.delete(chat.messageId);
      if (failure !== undefined) return [{ ...chat, failure, attempted: false }];
      (pendingDiskCleanup ??= []).push(...chat.attachments);
      return [];
    });
    publishOutbox(chats);
    await writeOutbox({ chats }).catch(() => undefined);
  });
}

function settleReplies(matches: (reply: QueuedReply) => boolean) {
  return runSerialized(async () => {
    const current = readReplies();
    const settled = current.filter(matches);
    if (settled.length === 0) return;
    for (const reply of settled) {
      attempts.delete(reply.messageId);
      (pendingDiskCleanup ??= []).push(...reply.attachments);
    }
    const replies = current.filter((reply) => !matches(reply));
    publishReplies(replies);
    await writeOutbox({ replies }).catch(() => undefined);
  });
}

const inFlight = new Set<MessageId>();

/** Saves that a send starts, unless the write that queued the entry already did. */
async function beginSend(messageId: MessageId) {
  if (startedSends.has(messageId)) return;
  startedSends.add(messageId);
  await runSerialized(() => writeOutbox({})).catch(() => undefined);
}

function endSend(messageId: MessageId) {
  inFlight.delete(messageId);
  if (!startedSends.delete(messageId)) return;
  // It waits for another try, so the file drops the mark unless the answer was lost.
  if ([...readOutbox(), ...readReplies()].some((entry) => entry.messageId === messageId)) {
    void runSerialized(() => writeOutbox({})).catch(() => undefined);
  }
}

/** Records that a send's answer was lost, so the user can no longer take the entry back. */
function markAttempted(messageId: MessageId) {
  return runSerialized(async () => {
    const mark = <Entry extends QueuedNewChat | QueuedReply>(entry: Entry): Entry =>
      entry.messageId === messageId ? { ...entry, attempted: true } : entry;
    const chats = readOutbox();
    if (chats.some((chat) => chat.messageId === messageId)) publishOutbox(chats.map(mark));
    else publishReplies(readReplies().map(mark));
    await writeOutbox({}).catch(() => undefined);
  });
}

/**
 * Takes an entry out of the outbox for a draft. Marking it in the file comes first and is final: a
 * marked entry is never sent, and the next start gives it to the draft if that was not saved.
 */
async function takeBack(
  marked: Partial<typeof returned>,
  left: Parameters<typeof writeOutbox>[0],
): Promise<void> {
  const before = returned;
  returned = {
    chats: [...before.chats, ...(marked.chats ?? [])],
    replies: [...before.replies, ...(marked.replies ?? [])],
  };
  try {
    await writeOutbox(left);
  } catch (error) {
    returned = before;
    throw error;
  }
}

/** Lets go of the entries whose drafts are on disk. */
async function releaseReturned(): Promise<void> {
  const { chats, replies } = returned;
  if (!(await flushComposerDrafts())) return;
  await runSerialized(async () => {
    returned = {
      chats: returned.chats.filter((chat) => !chats.includes(chat)),
      replies: returned.replies.filter((reply) => !replies.includes(reply)),
    };
    await writeOutbox({}).catch(() => undefined);
  });
}

/**
 * A delivered chat's first message, shown on its thread until the server's projection lists it,
 * as apps/mobile keeps acknowledged messages: worktree setup runs before the message lands.
 */
type DeliveredChat = Pick<
  QueuedNewChat,
  "environmentId" | "threadId" | "messageId" | "text" | "context" | "createdAt" | "failure"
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

function scheduleRetry(chat: Pick<QueuedNewChat, "messageId">) {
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
    await beginSend(chat.messageId);
    if (signal.aborted) return;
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
              ...(chat.captain ? { captain: true } : {}),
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
    if (isAtomCommandOutcomeUnknown(result)) await markAttempted(chat.messageId);
    await retryOrFail(chat, result.cause, mNow(msg("The thread could not be started.")));
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    endSend(chat.messageId);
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

/** Messages the server took but whose thread, as this device knows it, does not show them yet. */
type DeliveredReply = DeliveredChat & { readonly sequence: number | undefined };
const deliveredRepliesAtom = Atom.make<ReadonlyArray<DeliveredReply>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:thread-outbox:delivered-replies"),
);

export interface PendingReply {
  readonly reply: PendingThreadMessage;
  /** Waits for its environment or the message ahead of it. */
  readonly waiting: boolean;
  /** Certainly not sent yet, so the user can take it back. */
  readonly editable: boolean;
}

/** A thread's own messages that its feed does not list yet, oldest first. */
export const threadPendingRepliesAtom = Atom.family((key: string) => {
  const matches = (reply: PendingThreadMessage) => chatThreadKey(reply) === key;
  return Atom.make((get): ReadonlyArray<PendingReply> => {
    const sending = get(sendingRepliesAtom);
    const delivered = get(deliveredRepliesAtom).filter(matches);
    // A delivered message stays queued until the outbox file is written without it.
    const deliveredIds = new Set(delivered.map((reply) => reply.messageId));
    return [
      ...delivered.map((reply) => ({ reply, waiting: false, editable: false })),
      ...get(queuedRepliesAtom)
        .filter((reply) => matches(reply) && !deliveredIds.has(reply.messageId))
        .map((reply) => {
          const waiting = sending[reply.messageId] !== true;
          return { reply, waiting, editable: waiting && reply.attempted !== true };
        }),
    ];
  }).pipe(
    Atom.withEquality<ReadonlyArray<PendingReply>>(
      (a, b) =>
        a.length === b.length &&
        a.every(
          ({ reply, waiting, editable }, index) =>
            b[index]!.reply === reply &&
            b[index]!.waiting === waiting &&
            b[index]!.editable === editable,
        ),
    ),
  );
});

/** Threads with a message of the user's that waits on this device; their rows show it. */
export const queuedThreadKeysAtom = Atom.make(
  (get): ReadonlySet<string> => new Set(get(queuedRepliesAtom).map(chatThreadKey)),
).pipe(Atom.keepAlive, Atom.withLabel("nitro:thread-outbox:queued-thread-keys"));

/** Whether a message to the thread, or the thread itself, still waits on this device. */
export const threadHasUnsentAtom = Atom.family((key: string) =>
  Atom.make(
    (get) =>
      get(threadOutboxAtom).some((chat) => chatThreadKey(chat) === key) ||
      get(queuedRepliesAtom).some((reply) => chatThreadKey(reply) === key),
  ),
);

/** Drops the stand-ins of delivered messages that the open thread has caught up to. */
export function retireDeliveredReplies(
  key: string,
  thread: Parameters<typeof threadHasCaughtUpTo>[1],
) {
  const delivered = appAtomRegistry.get(deliveredRepliesAtom);
  const left = delivered.filter(
    (reply) => chatThreadKey(reply) !== key || !threadHasCaughtUpTo(reply, thread),
  );
  if (left.length !== delivered.length) appAtomRegistry.set(deliveredRepliesAtom, left);
}

/** Puts a message ahead of what its thread's draft holds. */
function replyToDraft(reply: QueuedReply, text = reply.text) {
  const key = chatThreadKey(reply);
  Atom.batch(() => {
    restoreDraftAttachments(key, reply.environmentId, reply.attachments);
    returnToComposer(key, text, reply.context?.records ?? []);
    if (reply.modelSelection) setComposerModelSelection(reply, reply.modelSelection);
    if (reply.freshContext) setFreshSessionPending(key, true);
    setSentOverSuggestion(key, null);
  });
}

/** Moves a message that is not being sent back into its thread's draft. */
async function returnReplyToDraft(reply: QueuedReply) {
  const signal = removalSignal(reply.environmentId);
  await waitForComposerDraftsLoaded();
  await runSerialized(async () => {
    const replies = readReplies().filter((entry) => entry.messageId !== reply.messageId);
    await takeBack({ replies: [{ ...reply, returned: true }] }, { replies });
    attempts.delete(reply.messageId);
    Atom.batch(() => {
      publishReplies(replies);
      // A machine removed meanwhile takes its drafts with it.
      if (!signal.aborted) replyToDraft(reply);
    });
  });
  await releaseReturned();
}

/** Opens a queued chat as the new-chat draft of `threadId`. */
function chatToDraft(chat: QueuedNewChat, threadId: ThreadId) {
  const { environmentId, projectId, workspaceMode, startFromOrigin } = chat;
  const draft = {
    threadId,
    environmentId,
    projectId,
    workspaceMode,
    baseBranch: workspaceMode === "worktree" ? chat.branch : null,
    startFromOrigin,
    repositories: chat.repositories ?? null,
    ...(chat.pullRequestReference ? { pullRequestReference: chat.pullRequestReference } : {}),
    ...(chat.captain ? { captain: true } : {}),
    ...(chat.group ? { group: chat.group } : {}),
  };
  const key = chatThreadKey(draft);
  const settings = { modelSelection: chat.modelSelection, runtimeMode: chat.runtimeMode };
  Atom.batch(() => {
    appAtomRegistry.set(composerSettingsAtom(draft), settings);
    setNewChatTarget(draft, { ...settings, attachments: chat.attachments });
    restoreComposerDraft(key, chat.text, chat.context?.records ?? []);
    restoreDraftAttachments(key, environmentId, chat.attachments);
  });
  return draft;
}

/**
 * Takes a chat that was not sent back into the new-chat draft of `threadId`: a new ID, because a
 * refused launch may have left something under the old one. Otherwise resolves what became of it.
 */
export async function returnChatToDraft(chat: QueuedNewChat, threadId: ThreadId) {
  const signal = removalSignal(chat.environmentId);
  await waitForComposerDraftsLoaded();
  const outcome = await runSerialized(async () => {
    const delivery = queuedChatDelivery(chat);
    if (delivery !== "unsent") return delivery;
    // The caller's copy can be from before a send whose answer was lost.
    if (readOutbox().some((entry) => entry.messageId === chat.messageId && entry.attempted)) {
      return "sending";
    }
    const chats = readOutbox().filter((entry) => entry.messageId !== chat.messageId);
    await takeBack({ chats: [{ ...chat, returnedTo: threadId }] }, { chats });
    // The thread can show up while the file is written.
    const written = queuedChatDelivery(chat);
    attempts.delete(chat.messageId);
    publishOutbox(chats);
    if (written === "unsent" && !signal.aborted) return chatToDraft(chat, threadId);
    (pendingDiskCleanup ??= []).push(...chat.attachments);
    return signal.aborted ? "gone" : written;
  });
  await releaseReturned();
  return outcome;
}

/** Gives drafts what the app did not finish giving them before it was closed. */
async function resumeReturned(): Promise<void> {
  await waitForComposerDraftsLoaded();
  for (const chat of returned.chats) {
    if (chat.returnedTo === undefined) continue;
    const key = chatThreadKey({ ...chat, threadId: chat.returnedTo });
    if (readComposerDraft(key).newChat === undefined) chatToDraft(chat, chat.returnedTo);
  }
  for (const reply of returned.replies) {
    const draft = `${readComposerDraft(chatThreadKey(reply)).text}\n\n`;
    // Files and context the draft already has are not added twice; its text would be.
    replyToDraft(reply, draft.startsWith(`${reply.text}\n\n`) ? "" : reply.text);
  }
  void releaseReturned();
}

/** Takes a waiting message back into the composer; false when it may already be sent. */
export async function editQueuedReply(messageId: MessageId): Promise<boolean> {
  const reply = readReplies().find((entry) => entry.messageId === messageId);
  if (reply === undefined || reply.attempted || inFlight.has(messageId)) return false;
  const release = holdQueuedChat(messageId);
  if (release === null) return false;
  try {
    await returnReplyToDraft(reply);
    return true;
  } finally {
    release();
  }
}

/** Sends the message, or hands it back to the thread's composer with the reason it was refused. */
async function deliverReply(reply: QueuedReply) {
  const { environmentId, threadId, messageId, commandId, runtimeMode, interactionMode } = reply;
  const signal = removalSignal(environmentId);
  const handBack = async (text: string, blockedByBackgroundWork = false) => {
    try {
      await returnReplyToDraft(reply);
    } catch {
      // The outbox could not be saved. Sending it again later ends here again, and loses nothing.
      scheduleRetry(reply);
      return;
    }
    setComposerNotice(reply, { text, blockedByBackgroundWork });
  };
  const modelSelection = reply.modelSelection ? { modelSelection: reply.modelSelection } : {};
  const startTurn = (
    input: Pick<
      Parameters<typeof threadEnvironment.startTurn.run>[1]["input"],
      "commandId" | "message" | "dispatchMode" | "freshContext"
    >,
  ) =>
    runAtomCommand(
      appAtomRegistry,
      threadEnvironment.startTurn,
      {
        environmentId,
        input: {
          ...input,
          ...modelSelection,
          creationSource: "mobile",
          threadId,
          runtimeMode,
          interactionMode,
          createdAt: reply.createdAt,
          // The outbox resends with the same command ID, which the server answers from its receipt.
          resendAfterSocketLoss: false,
        },
      },
      { reportFailure: false, signal },
    );
  inFlight.add(messageId);
  toggle(sendingRepliesAtom, messageId, true);
  const maintenance =
    reply.compactFirst === true ||
    (reply.attachments.length === 0 &&
      isNativeMaintenanceCommand({ text: reply.text, attachments: [] }));
  trackPendingSend(reply, { messageId, maintenance });
  let settledPending = false;
  try {
    const uploaded = await uploadAttachmentsForSend(environmentId, reply.attachments, signal);
    if (signal.aborted) return;
    if (uploaded._tag === "Failed") {
      if (uploaded.temporary || !readOperable(environmentId)) scheduleRetry(reply);
      else await handBack(uploaded.message);
      return;
    }
    await beginSend(messageId);
    if (signal.aborted) return;
    const compaction = reply.compactFirst
      ? await startTurn({
          commandId: CommandId.make(`${commandId}:compact`),
          message: {
            messageId: MessageId.make(`${messageId}:compact`),
            role: "user",
            text: "/compact",
            attachments: [],
            idleCompaction: "onReturn",
          },
          // Queued, since steering a running turn with a compaction is rejected.
          dispatchMode: "queue",
        })
      : null;
    const result =
      compaction !== null && compaction._tag !== "Success"
        ? compaction
        : await startTurn({
            commandId,
            message: {
              messageId,
              role: "user",
              text: restoreAttachmentOnlyBootstrapPrompt(
                reply.text,
                uploaded.references.length > 0,
              ),
              attachments: uploaded.references,
              ...(reply.context ? { context: reply.context } : {}),
            },
            dispatchMode: reply.dispatchMode,
            ...(reply.freshContext ? { freshContext: true } : {}),
          });
    if (signal.aborted) return;
    if (result._tag !== "Success") {
      const error = Cause.squash(result.cause);
      // A revoked scope also waits: the message goes out once this device may operate again.
      if (
        Cause.hasInterrupts(result.cause) ||
        shouldRetryThreadOutboxDelivery(error) ||
        !readOperable(environmentId)
      ) {
        if (isAtomCommandOutcomeUnknown(result)) await markAttempted(messageId);
        scheduleRetry(reply);
        return;
      }
      await handBack(
        errorDisplayMessage(error, mNow) ?? mNow(msg("The message could not be sent.")),
        isBackgroundWorkRefusal(error),
      );
      return;
    }
    settledPending = true;
    settlePendingSend(reply, messageId, result.value.sequence);
    if (reply.modelSelection) releaseSavedModelPick(reply, reply.modelSelection);
    armLiveActivityForThread(reply, reply.text.split("\n")[0]?.slice(0, 60));
    appAtomRegistry.set(deliveredRepliesAtom, [
      ...appAtomRegistry.get(deliveredRepliesAtom),
      {
        environmentId,
        threadId,
        messageId,
        text: reply.text,
        ...(reply.context ? { context: reply.context } : {}),
        createdAt: reply.createdAt,
        attachments: uploaded.references,
        sequence: result.value.sequence,
      },
    ]);
    await settleReplies((current) => current.messageId === messageId);
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    if (!settledPending) settlePendingSend(reply, messageId);
    endSend(messageId);
    toggle(sendingRepliesAtom, messageId, false);
  }
}

const readOperable = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(environmentOperableAtom(environmentId));

function drainReplies(replies: ReadonlyArray<QueuedReply>) {
  for (const reply of replies) {
    if (!inFlight.has(reply.messageId)) void deliverReply(reply);
  }
}

/** The environments with something to send that can take it now. */
const operableUnsentAtom = Atom.make((get) => {
  const environmentIds = new Set(
    [...get(threadOutboxAtom), ...get(queuedRepliesAtom)].map((entry) => entry.environmentId),
  );
  return [...environmentIds].filter((environmentId) => get(environmentOperableAtom(environmentId)));
});
let operableBefore: ReadonlySet<EnvironmentId> = new Set();

/** A backoff from before a reconnect says nothing about the machine now, so it ends there. */
function endBackoffsOnReconnect(operable: ReadonlyArray<EnvironmentId>) {
  const returned = operable.filter((environmentId) => !operableBefore.has(environmentId));
  operableBefore = new Set(operable);
  for (const { environmentId, messageId } of [...readOutbox(), ...readReplies()]) {
    if (!returned.includes(environmentId)) continue;
    if (appAtomRegistry.get(retryingAtom)[messageId]) toggle(retryingAtom, messageId, false);
  }
}

/** What may still go out. Its uploads start early and its environments stay in use. */
const unsentAtom = Atom.make((get): ReadonlyArray<QueuedNewChat | QueuedReply> => [
  ...get(sendableChatsAtom),
  ...get(queuedRepliesAtom),
]);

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
  started ??= readDocumentFileMovedFromCache(t3Platform(), OUTBOX_FILE).then(
    async (raw) => {
      const saved = raw === undefined ? Option.none() : decodeFile(raw);
      // One unreadable chat drops only itself.
      const { chats: savedEntries, replies: savedReplyEntries = [] } = Option.getOrElse(
        saved,
        (): typeof OutboxFile.Type => ({ chats: [] }),
      );
      const chats = savedEntries.filter(isQueuedNewChat);
      const replies = savedReplyEntries.filter(isQueuedReply);
      unreadable = {
        chats: savedEntries.filter((entry) => !isQueuedNewChat(entry)),
        replies: savedReplyEntries.filter((entry) => !isQueuedReply(entry)),
      };
      if (chats.length > 0 || replies.length > 0) {
        const pairings = await readPairings();
        if (pairings === null) {
          started = undefined;
          return false;
        }
        const unsent = <Entry extends QueuedNewChat | QueuedReply>(
          entries: ReadonlyArray<Entry>,
          current: ReadonlyArray<Entry>,
        ) => {
          const ids = new Set(current.map((entry) => entry.messageId));
          return entries.filter((entry) => {
            if (pairings.get(entry.environmentId) === (entry.pairingId ?? null)) {
              return !ids.has(entry.messageId);
            }
            (pendingDiskCleanup ??= []).push(...entry.attachments);
            return false;
          });
        };
        const ownedChats = unsent(chats, readOutbox());
        const ownedReplies = unsent(replies, readReplies());
        const savedChats = ownedChats.filter((chat) => chat.returnedTo === undefined);
        const savedReplies = ownedReplies.filter((reply) => reply.returned !== true);
        returned = {
          chats: ownedChats.filter((chat) => chat.returnedTo !== undefined),
          replies: ownedReplies.filter((reply) => reply.returned === true),
        };
        const restored = {
          chats: [...readOutbox(), ...savedChats],
          replies: [...savedReplies, ...readReplies()],
        };
        if (pendingDiskCleanup) await writeOutbox(restored).catch(() => undefined);
        if (savedChats.length > 0) publishOutbox(restored.chats);
        if (savedReplies.length > 0) publishReplies(restored.replies);
        if (returned.chats.length > 0 || returned.replies.length > 0) await resumeReturned();
      }
      appAtomRegistry.subscribe(
        unsentAtom,
        (entries) => {
          appAtomRegistry.set(unsentAttachmentsAtom, entries);
          setBackgroundUse(
            "messages",
            entries.map(({ environmentId }) => environmentId),
          );
        },
        { immediate: true },
      );
      appAtomRegistry.subscribe(operableUnsentAtom, endBackoffsOnReconnect, { immediate: true });
      appAtomRegistry.subscribe(dispatchableChatsAtom, drain, { immediate: true });
      appAtomRegistry.subscribe(dispatchableRepliesAtom, drainReplies, { immediate: true });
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
export function enqueueNewChat(
  chat: QueuedNewChat,
): Promise<{ readonly queued: boolean } | "removed" | null> {
  return enqueue(chat.environmentId, (pairingId) => {
    const chats = [...readOutbox(), { ...chat, pairingId }];
    if (readEnvironmentReady(chat.environmentId)) startedSends.add(chat.messageId);
    return {
      entries: { chats },
      publish: () => {
        const queued = !readEnvironmentReady(chat.environmentId);
        publishOutbox(chats);
        return { queued };
      },
    };
  });
}

/** Saves a message to an existing thread, as {@linkcode enqueueNewChat} does a new one. */
export function enqueueReply(reply: QueuedReply): Promise<true | "removed" | null> {
  return enqueue(reply.environmentId, (pairingId) => {
    const key = chatThreadKey(reply);
    const sendsNow =
      readOperable(reply.environmentId) &&
      !readReplies().some((queued) => chatThreadKey(queued) === key);
    if (sendsNow) startedSends.add(reply.messageId);
    const replies = [...readReplies(), { ...reply, pairingId }];
    return {
      entries: { replies },
      publish: () => {
        publishReplies(replies);
        return true as const;
      },
    };
  });
}

async function enqueue<Result>(
  environmentId: EnvironmentId,
  add: (pairingId: string | undefined) => {
    readonly entries: Parameters<typeof writeOutbox>[0];
    readonly publish: () => Result;
  },
): Promise<Result | "removed" | null> {
  const signal = removalSignal(environmentId);
  if (!(await startThreadOutbox())) return signal.aborted ? "removed" : null;
  return runSerialized(async () => {
    const pairings = await readPairings();
    if (signal.aborted) return "removed";
    if (pairings === null) return null;
    const pairingId = pairings.get(environmentId);
    if (pairingId === undefined) return "removed";
    const { entries, publish } = add(pairingId ?? undefined);
    try {
      await writeOutbox(entries);
    } catch {
      return signal.aborted ? "removed" : null;
    }
    if (signal.aborted) {
      // Draft cleanup owns the attachments. The queued removal retries a failed rollback.
      pendingDiskCleanup = [];
      await writeOutbox({}).catch(() => undefined);
      return "removed";
    }
    // A draft that could not be saved when it took a message back may be by now.
    if (returned.chats.length > 0 || returned.replies.length > 0) void releaseReturned();
    return publish();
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
      await writeOutbox({ chats });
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

/**
 * Keeps an unsent entry from sending while the user deletes or edits it; returns the release, or
 * null when another action holds it, whose release would otherwise end both.
 */
export function holdQueuedChat(messageId: MessageId): (() => void) | null {
  if (appAtomRegistry.get(heldAtom)[messageId] === true) return null;
  toggle(heldAtom, messageId, true);
  return () => toggle(heldAtom, messageId, false);
}

type QueuedChatRef = Pick<QueuedNewChat, "environmentId" | "threadId" | "messageId">;

/**
 * A thread the app knows, live or cached, means the chat was sent, also when the answer was lost or
 * the start failed later. Its row is then only a leftover. A chat that left the outbox behind an
 * open dialog, with no thread to show for it, is gone.
 */
export function queuedChatDelivery(chat: QueuedChatRef): "unsent" | "sending" | "sent" | "gone" {
  const { environmentId, threadId, messageId } = chat;
  if (inFlight.has(messageId)) return "sending";
  const matches = (entry: { readonly messageId: MessageId }) => entry.messageId === messageId;
  const shell = environmentThreadShells.threadShellAtom({ environmentId, threadId });
  if (appAtomRegistry.get(shell) !== null || appAtomRegistry.get(deliveredChatsAtom).some(matches))
    return "sent";
  return readOutbox().some(matches) ? "unsent" : "gone";
}

/** Drops a chat's row and its cached files unless it is being sent; resolves what it was. */
export async function removeQueuedChat(ref: QueuedChatRef) {
  const { messageId } = ref;
  const { delivery, chat } = await runSerialized(async () => {
    const delivery = queuedChatDelivery(ref);
    const current = readOutbox();
    const chat = current.find((entry) => entry.messageId === messageId);
    if (delivery === "sending" || chat === undefined) return { delivery };
    const next = current.filter((entry) => entry.messageId !== messageId);
    await writeOutbox({ chats: next });
    // The thread can show up while the file is written.
    const written = queuedChatDelivery(ref);
    attempts.delete(messageId);
    publishOutbox(next);
    return { delivery: delivery === "sent" ? delivery : written, chat };
  });
  if (chat !== undefined) discardAttachmentFiles(chat.attachments);
  return delivery;
}

// A removed environment's chats are never sent, even if that machine is paired again.
clearWhenEnvironmentRemoved(async (environmentId) => {
  removalControllers.get(environmentId)?.abort();
  removalControllers.delete(environmentId);
  // An outbox that could not be read is never written, so its file is not overwritten unread.
  if (!(await startThreadOutbox())) return;
  const owned = belongsTo(environmentId);
  await runSerialized(async () => {
    const hidden = [unreadable.chats, unreadable.replies, returned.chats, returned.replies];
    if (!hidden.flat().some(owned)) return;
    unreadable = {
      chats: unreadable.chats.filter((entry) => !owned(entry)),
      replies: unreadable.replies.filter((entry) => !owned(entry)),
    };
    returned = {
      chats: returned.chats.filter((entry) => !owned(entry)),
      replies: returned.replies.filter((entry) => !owned(entry)),
    };
    await writeOutbox({}).catch(() => undefined);
  });
  await settleChats((chat) => chat.environmentId === environmentId);
  await settleReplies((reply) => reply.environmentId === environmentId);
});
