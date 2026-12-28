import { setBackgroundUse } from "@t3tools/client-runtime/connection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { currentThreadGroup } from "@t3tools/client-runtime/state/thread-groups";
import { asLaunchingThread } from "@t3tools/client-runtime/state/thread-inbox";
import { provideAtomRuntime, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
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
import { displaySandboxName } from "@t3tools/shared/sandbox/sandboxNames";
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
import { readPreferences } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import { disconnectedSandboxAtom, wakeSandboxForSend } from "./sandbox.ts";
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

const wakeablePendingChatsAtom = Atom.make((get) => {
  const held = get(heldAtom);
  return get(threadOutboxAtom).filter(
    (chat) =>
      chat.failure === undefined &&
      held[chat.messageId] !== true &&
      !get(environmentReadyAtom(chat.environmentId)) &&
      get(disconnectedSandboxAtom(chat.environmentId))?.canWake === true,
  );
}).pipe(Atom.withLabel("nitro:thread-outbox:wakeable-pending"));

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

async function writeOutbox(chats: ReadonlyArray<QueuedNewChat>): Promise<void> {
  await t3Platform().writeCacheFile(OUTBOX_FILE, encodeFile({ chats }));
  if (pendingDiskCleanup) {
    // Chats sent to several models at once share their attachment files.
    const retained = new Set(
      chats.flatMap((chat) => chat.attachments.map((attachment) => attachment.path)),
    );
    discardAttachmentFiles(
      pendingDiskCleanup.filter((attachment) => !retained.has(attachment.path)),
    );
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
const wakingOutboxEnvironments = new Set<EnvironmentId>();
const attemptedWakeMessageIdsByEnv = new Map<EnvironmentId, Set<MessageId>>();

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

function releaseChatAttachments(chat: QueuedNewChat) {
  if (chat.attachments.length === 0) return;
  const retained = new Set(
    readOutbox().flatMap((other) =>
      other.messageId === chat.messageId
        ? []
        : other.attachments.map((attachment) => attachment.path),
    ),
  );
  discardAttachmentFiles(chat.attachments.filter((attachment) => !retained.has(attachment.path)));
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

function pruneAttemptedWakeMessageIds(queuedMessageIds: ReadonlySet<MessageId>) {
  for (const [envId, attempted] of attemptedWakeMessageIdsByEnv) {
    for (const messageId of attempted) {
      if (!queuedMessageIds.has(messageId)) attempted.delete(messageId);
    }
    if (attempted.size === 0) attemptedWakeMessageIdsByEnv.delete(envId);
  }
}

function wakeOutboxEnvironment(
  environmentId: EnvironmentId,
  envChats: ReadonlyArray<QueuedNewChat>,
) {
  const outboxIds = new Set(readOutbox().map((chat) => chat.messageId));
  pruneAttemptedWakeMessageIds(outboxIds);
  if (wakingOutboxEnvironments.has(environmentId)) return;
  const attempted = attemptedWakeMessageIdsByEnv.get(environmentId);
  if (attempted && envChats.every((chat) => attempted.has(chat.messageId))) return;
  wakingOutboxEnvironments.add(environmentId);
  void wakeSandboxForSend(environmentId)
    .then(
      async (result) => {
        const latestOutbox = readOutbox();
        const held = appAtomRegistry.get(heldAtom);
        const currentIds = new Set(latestOutbox.map((chat) => chat.messageId));
        const targets = latestOutbox.filter(
          (chat) =>
            chat.environmentId === environmentId &&
            chat.failure === undefined &&
            held[chat.messageId] !== true,
        );
        const nextAttempted =
          attemptedWakeMessageIdsByEnv.get(environmentId) ?? new Set<MessageId>();
        for (const chat of targets) nextAttempted.add(chat.messageId);
        for (const chat of envChats) {
          if (currentIds.has(chat.messageId)) nextAttempted.add(chat.messageId);
        }
        if (nextAttempted.size > 0) attemptedWakeMessageIdsByEnv.set(environmentId, nextAttempted);
        else attemptedWakeMessageIdsByEnv.delete(environmentId);
        if (result.status === "failed" && targets.length > 0) {
          const targetIds = new Set(targets.map((chat) => chat.messageId));
          const unmarked = (chat: QueuedNewChat) =>
            targetIds.has(chat.messageId) && chat.failure === undefined;
          const marked = readOutbox().some(unmarked);
          await settleChats(unmarked, result.message);
          if (marked) {
            alert(
              mNow(
                msg`Could not wake ${{ sandbox: displaySandboxName(result.sandboxName, readPreferences().sandboxNameScript) }}`,
              ),
              result.message,
            );
          }
        }
      },
      () => {
        const latestOutbox = readOutbox();
        const held = appAtomRegistry.get(heldAtom);
        const currentIds = new Set(latestOutbox.map((chat) => chat.messageId));
        const nextAttempted =
          attemptedWakeMessageIdsByEnv.get(environmentId) ?? new Set<MessageId>();
        for (const chat of latestOutbox) {
          if (
            chat.environmentId === environmentId &&
            chat.failure === undefined &&
            held[chat.messageId] !== true
          ) {
            nextAttempted.add(chat.messageId);
          }
        }
        for (const chat of envChats) {
          if (currentIds.has(chat.messageId)) nextAttempted.add(chat.messageId);
        }
        if (nextAttempted.size > 0) attemptedWakeMessageIdsByEnv.set(environmentId, nextAttempted);
        else attemptedWakeMessageIdsByEnv.delete(environmentId);
      },
    )
    .finally(() => {
      wakingOutboxEnvironments.delete(environmentId);
    });
}

function wakePendingChats(chats: ReadonlyArray<QueuedNewChat>) {
  const byEnv = new Map<EnvironmentId, QueuedNewChat[]>();
  for (const chat of chats) {
    const group = byEnv.get(chat.environmentId);
    if (group) group.push(chat);
    else byEnv.set(chat.environmentId, [chat]);
  }
  for (const [environmentId, envChats] of byEnv) {
    wakeOutboxEnvironment(environmentId, envChats);
  }
}

function drain(sending: ReadonlyArray<QueuedNewChat>) {
  for (const chat of sending) {
    if (!inFlight.has(chat.messageId)) void deliver(chat);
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
          (chats) => {
            appAtomRegistry.set(unsentAttachmentsAtom, chats);
            setBackgroundUse(
              "messages",
              chats.map(({ environmentId }) => environmentId),
            );
          },
          { immediate: true },
        );
        appAtomRegistry.subscribe(launchingChatsAtom, drain, { immediate: true });
        appAtomRegistry.subscribe(wakeablePendingChatsAtom, wakePendingChats, { immediate: true });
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
  siblings: ReadonlyArray<QueuedNewChat> = [],
): Promise<{ readonly queued: boolean } | "removed" | null> {
  const signal = removalSignal(chat.environmentId);
  if (!(await startThreadOutbox())) return signal.aborted ? "removed" : null;
  return runSerialized(async () => {
    const pairings = await readPairings();
    if (signal.aborted) return "removed";
    if (pairings === null) return null;
    const pairingId = pairings.get(chat.environmentId);
    if (pairingId === undefined) return "removed";
    const next = [
      ...readOutbox(),
      ...[chat, ...siblings].map((entry) => ({ ...entry, pairingId: pairingId ?? undefined })),
    ];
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

/** Sends a refused chat again, waking its sandbox when it sleeps. */
export async function retryQueuedChat(messageId: MessageId): Promise<boolean> {
  const retried = await runSerialized(async () => {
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
    attempts.delete(messageId);
    publishOutbox(chats);
    return true;
  });
  const chat = readOutbox().find((entry) => entry.messageId === messageId);
  if (retried && chat) {
    attemptedWakeMessageIdsByEnv.get(chat.environmentId)?.delete(messageId);
    if (
      !readEnvironmentReady(chat.environmentId) &&
      !wakingOutboxEnvironments.has(chat.environmentId)
    ) {
      wakeOutboxEnvironment(chat.environmentId, [chat]);
    }
  }
  return retried;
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
  releaseChatAttachments(removed);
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
