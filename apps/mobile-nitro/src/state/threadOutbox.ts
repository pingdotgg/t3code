// @effect-diagnostics globalTimers:off - The retry backoff runs outside an Effect runtime.
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  DraftLinkedIssue,
  draftLinkedIssueLinkInput,
} from "@t3tools/client-runtime/issue-agent-tasks";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { asLaunchingThread } from "@t3tools/client-runtime/state/thread-inbox";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  pendingThreadCreationShell,
  resolveThreadOutboxDeliveryAction,
  shouldRetryThreadOutboxDelivery,
  threadOutboxRetryDelayMs,
} from "@t3tools/client-runtime/state/thread-outbox";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  EnvironmentAuthorizationError,
  EnvironmentId,
  MessageId,
  ModelSelection,
  OrchestrationMessageContext,
  PastedTextAttachmentSource,
  ProjectId,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
  threadIssueKeysEqual,
} from "@t3tools/contracts";
import { restoreAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import { buildTemporaryWorktreeBranchName } from "@t3tools/shared/git";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";

import { m as mNow } from "../i18n/messages.ts";
import { t3Platform } from "../platform/native.ts";
import { discardAttachmentFiles, uploadAttachmentsForSend } from "./composerAttachments.ts";
import { environmentShell } from "./environments.ts";
import { issues } from "./forge.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession, sessionHasScope } from "./server.ts";
import { workspaceConnections } from "./threadList.ts";
import { environmentThreadShells, threadEnvironment } from "./threads.ts";
import { gitEnvironment } from "./vcs.ts";

/**
 * apps/mobile's thread outbox, for new threads only: a new thread is saved here first and sent
 * once its environment is connected, its thread list live and this session may operate it, so a
 * task typed offline starts when the machine is back. apps/mobile keeps one file per message with
 * Expo's file system; the trial keeps one file beside its caches, as it does its preferences.
 */
const OUTBOX_FILE = "thread-outbox.json";

const QueuedAttachment = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["image", "video", "file"]),
  path: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
  thumbnailPath: Schema.String,
  source: Schema.optional(PastedTextAttachmentSource),
});

const QueuedNewChat = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  messageId: MessageId,
  commandId: CommandId,
  text: Schema.String,
  attachments: Schema.Array(QueuedAttachment),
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
  /** An issue to link to the thread once creation succeeds. */
  linkedIssue: Schema.optional(DraftLinkedIssue),
  /** Context chips the first message carries, such as the pull request it is about. */
  context: Schema.optional(OrchestrationMessageContext),
  createdAt: Schema.String,
  /** Why the server refused it; it then waits for Retry or Delete. */
  failure: Schema.optional(Schema.String),
});
export type QueuedNewChat = typeof QueuedNewChat.Type;

const PendingIssueLink = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  commandId: CommandId,
  linkedIssue: DraftLinkedIssue,
});
type PendingIssueLink = typeof PendingIssueLink.Type;

const OutboxFile = Schema.Struct({
  chats: Schema.Array(Schema.Unknown),
  pendingIssueLinks: Schema.optional(Schema.Array(Schema.Unknown)),
});
const decodeFile = Schema.decodeUnknownOption(Schema.fromJsonString(OutboxFile));
const isQueuedNewChat = Schema.is(QueuedNewChat);
const isPendingIssueLink = Schema.is(PendingIssueLink);
const isEnvironmentAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const encodeFile = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      chats: Schema.Array(QueuedNewChat),
      pendingIssueLinks: Schema.optional(Schema.Array(PendingIssueLink)),
    }),
  ),
);

export const threadOutboxAtom = Atom.make<ReadonlyArray<QueuedNewChat>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:thread-outbox"),
);

const pendingIssueLinksAtom = Atom.make<ReadonlyArray<PendingIssueLink>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:thread-outbox:pending-issue-links"),
);

/** Chats waiting out a retry backoff after a transient failure, or held while a delete is confirmed. */
type MessageIdSet = Readonly<Partial<Record<MessageId, true>>>;
const retryingAtom = Atom.make<MessageIdSet>({}).pipe(Atom.keepAlive);
const heldAtom = Atom.make<MessageIdSet>({}).pipe(Atom.keepAlive);

type PendingIssueLinkDeliveryState =
  | { readonly phase: "queued"; readonly attempt: number }
  | { readonly phase: "sending"; readonly attempt: number }
  | {
      readonly phase: "backingOff";
      readonly attempt: number;
      readonly timer: ReturnType<typeof setTimeout>;
    };

const pendingIssueLinkDeliveryAtom = Atom.make<
  Readonly<Partial<Record<CommandId, PendingIssueLinkDeliveryState>>>
>({}).pipe(Atom.keepAlive, Atom.withLabel("nitro:thread-outbox:issue-link-delivery"));

function toggle(atom: typeof retryingAtom, messageId: MessageId, on: boolean) {
  const { [messageId]: _current, ...rest } = appAtomRegistry.get(atom);
  appAtomRegistry.set(atom, on ? { ...rest, [messageId]: true } : rest);
}

function setIssueLinkDeliveryState(
  commandId: CommandId,
  next: PendingIssueLinkDeliveryState | null,
) {
  const current = appAtomRegistry.get(pendingIssueLinkDeliveryAtom);
  const previous = current[commandId];
  if (previous?.phase === "backingOff") clearTimeout(previous.timer);
  const { [commandId]: _removed, ...rest } = current;
  appAtomRegistry.set(
    pendingIssueLinkDeliveryAtom,
    next === null ? rest : { ...rest, [commandId]: next },
  );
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

const deliverableIssueLinksAtom = Atom.make((get) => {
  const states = get(pendingIssueLinkDeliveryAtom);
  return get(pendingIssueLinksAtom).filter((link) => {
    const state = states[link.commandId];
    return (
      (state === undefined || state.phase === "queued") &&
      get(environmentReadyAtom(link.environmentId))
    );
  });
}).pipe(Atom.withLabel("nitro:thread-outbox:deliverable-issue-links"));

let writes: Promise<void> = Promise.resolve();

const readOutbox = () => appAtomRegistry.get(threadOutboxAtom);
const readPendingIssueLinks = () => appAtomRegistry.get(pendingIssueLinksAtom);

// Snapshot live atoms inside the serialized writer so synchronous subscriber re-entrancy
// never lets an outer caller overwrite newer atoms or persist a stale payload.
function writeOutboxSnapshot(): Promise<void> {
  writes = writes
    .catch(() => undefined)
    .then(() => {
      const chats = readOutbox();
      const links = readPendingIssueLinks();
      return t3Platform().writeCacheFile(
        OUTBOX_FILE,
        encodeFile({ chats, ...(links.length > 0 ? { pendingIssueLinks: links } : {}) }),
      );
    });
  return writes;
}

function setOutbox(chats: ReadonlyArray<QueuedNewChat>): Promise<void> {
  appAtomRegistry.set(threadOutboxAtom, chats);
  return writeOutboxSnapshot();
}

function replaceChat(messageId: MessageId, change: (chat: QueuedNewChat) => QueuedNewChat | null) {
  const chats = readOutbox().flatMap((chat) => {
    if (chat.messageId !== messageId) return [chat];
    const next = change(chat);
    return next === null ? [] : [next];
  });
  return setOutbox(chats);
}

function removePendingIssueLink(commandId: CommandId): Promise<void> {
  appAtomRegistry.set(
    pendingIssueLinksAtom,
    readPendingIssueLinks().filter((link) => link.commandId !== commandId),
  );
  setIssueLinkDeliveryState(commandId, null);
  return writeOutboxSnapshot();
}

type Outcome =
  | { readonly _tag: "Delivered" }
  | { readonly _tag: "Failed"; readonly message: string };
const waiters = new Map<MessageId, (outcome: Outcome | { readonly _tag: "Queued" }) => void>();
const attempts = new Map<MessageId, number>();
const inFlight = new Set<MessageId>();

function settle(messageId: MessageId, outcome: Outcome | { readonly _tag: "Queued" }) {
  waiters.get(messageId)?.(outcome);
  waiters.delete(messageId);
}

function threadHasLinkedIssue(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  linkedIssue: DraftLinkedIssue,
): boolean {
  const shell = appAtomRegistry
    .get(environmentThreadShells.threadShellsAtom)
    .find((candidate) => candidate.environmentId === environmentId && candidate.id === threadId);
  return shell?.issues?.some((link) => threadIssueKeysEqual(link, linkedIssue)) === true;
}

function finish(chat: QueuedNewChat) {
  attempts.delete(chat.messageId);
  discardAttachmentFiles(chat.attachments);
  settle(chat.messageId, { _tag: "Delivered" });
  const pendingLink: PendingIssueLink | null =
    chat.linkedIssue !== undefined &&
    !threadHasLinkedIssue(chat.environmentId, chat.threadId, chat.linkedIssue)
      ? {
          environmentId: chat.environmentId,
          threadId: chat.threadId,
          commandId: CommandId.make(`${chat.commandId}:link-issue`),
          linkedIssue: chat.linkedIssue,
        }
      : null;
  appAtomRegistry.set(
    threadOutboxAtom,
    readOutbox().filter((entry) => entry.messageId !== chat.messageId),
  );
  if (pendingLink !== null) {
    const currentLinks = readPendingIssueLinks();
    if (!currentLinks.some((entry) => entry.commandId === pendingLink.commandId)) {
      appAtomRegistry.set(pendingIssueLinksAtom, [...currentLinks, pendingLink]);
    }
  }
  return writeOutboxSnapshot();
}

function scheduleRetry(chat: QueuedNewChat) {
  const attempt = (attempts.get(chat.messageId) ?? 0) + 1;
  attempts.set(chat.messageId, attempt);
  toggle(retryingAtom, chat.messageId, true);
  settle(chat.messageId, { _tag: "Queued" });
  setTimeout(() => toggle(retryingAtom, chat.messageId, false), threadOutboxRetryDelayMs(attempt));
}

function fail(chat: QueuedNewChat, message: string) {
  attempts.delete(chat.messageId);
  // A send the composer is waiting on goes back to it instead of staying listed.
  if (waiters.has(chat.messageId)) {
    settle(chat.messageId, { _tag: "Failed", message });
    return replaceChat(chat.messageId, () => null);
  }
  return replaceChat(chat.messageId, (current) => ({ ...current, failure: message }));
}

const randomHex = (byteLength: number) =>
  Array.from(new Uint8Array(t3Platform().randomBytes(byteLength)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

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
      if (readEnvironmentReady(chat.environmentId)) await fail(chat, uploaded.message);
      else scheduleRetry(chat);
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
                    branch: buildTemporaryWorktreeBranchName(randomHex),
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
      await finish(chat);
      return;
    }
    await retryOrFail(chat, result.cause, mNow(msg("The thread could not be started.")));
  } finally {
    inFlight.delete(chat.messageId);
  }
}

function scheduleIssueLinkRetry(commandId: CommandId, attempt: number) {
  const nextAttempt = attempt + 1;
  const timer = setTimeout(() => {
    const current = appAtomRegistry.get(pendingIssueLinkDeliveryAtom)[commandId];
    if (current?.phase !== "backingOff" || current.timer !== timer) return;
    setIssueLinkDeliveryState(commandId, { phase: "queued", attempt: nextAttempt });
  }, threadOutboxRetryDelayMs(nextAttempt));
  setIssueLinkDeliveryState(commandId, {
    phase: "backingOff",
    attempt: nextAttempt,
    timer,
  });
}

async function deliverPendingIssueLink(link: PendingIssueLink) {
  const previous = appAtomRegistry.get(pendingIssueLinkDeliveryAtom)[link.commandId];
  if (previous !== undefined && previous.phase !== "queued") return;
  const attempt = previous?.attempt ?? 0;
  setIssueLinkDeliveryState(link.commandId, { phase: "sending", attempt });
  let settled = false;
  try {
    if (threadHasLinkedIssue(link.environmentId, link.threadId, link.linkedIssue)) {
      settled = true;
      await removePendingIssueLink(link.commandId);
      return;
    }
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.linkIssue,
      {
        environmentId: link.environmentId,
        input: {
          ...draftLinkedIssueLinkInput(link.linkedIssue, link.threadId),
          commandId: link.commandId,
        },
      },
      { reportFailure: false },
    );
    if (result._tag === "Success") {
      appAtomRegistry.refresh(
        issues.linkedThreads({
          environmentId: link.environmentId,
          input: {
            tracker: link.linkedIssue.tracker,
            host: link.linkedIssue.host,
            scope: link.linkedIssue.scope,
            key: link.linkedIssue.key,
          },
        }),
      );
      settled = true;
      await removePendingIssueLink(link.commandId);
      return;
    }
    const error = Cause.squash(result.cause);
    const hasOperateScope = sessionHasScope(
      appAtomRegistry.get(environmentSession.sessionStateAtom(link.environmentId)),
      AuthOrchestrationOperateScope,
    );
    if (!hasOperateScope) {
      settled = true;
      setIssueLinkDeliveryState(link.commandId, { phase: "queued", attempt: 0 });
      return;
    }
    if (
      Cause.hasInterrupts(result.cause) ||
      isEnvironmentAuthorizationError(error) ||
      shouldRetryThreadOutboxDelivery(error)
    ) {
      settled = true;
      scheduleIssueLinkRetry(link.commandId, attempt);
      return;
    }
    console.warn("[thread-outbox] could not link issue to created thread", {
      environmentId: link.environmentId,
      threadId: link.threadId,
      error,
    });
    settled = true;
    await removePendingIssueLink(link.commandId);
  } finally {
    if (!settled) {
      scheduleIssueLinkRetry(link.commandId, attempt);
    }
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

function drain(sending: ReadonlyArray<QueuedNewChat>) {
  for (const chat of sending) {
    if (!inFlight.has(chat.messageId)) void deliver(chat);
  }
}

function drainPendingIssueLinks(links: ReadonlyArray<PendingIssueLink>) {
  for (const link of links) {
    const state = appAtomRegistry.get(pendingIssueLinkDeliveryAtom)[link.commandId];
    if (state === undefined || state.phase === "queued") void deliverPendingIssueLink(link);
  }
}

let started: Promise<void> | undefined;

/** Reads the saved outbox and sends whatever can go. Call once at app start. */
export function startThreadOutbox(): Promise<void> {
  started ??= t3Platform()
    .readCacheFile(OUTBOX_FILE)
    .catch(() => undefined)
    .then((raw) => {
      const saved = raw === undefined ? Option.none() : decodeFile(raw);
      // One unreadable chat drops only itself.
      const chats = Option.isSome(saved) ? saved.value.chats.filter(isQueuedNewChat) : [];
      if (chats.length > 0) {
        const outbox = readOutbox();
        const ids = new Set(outbox.map((chat) => chat.messageId));
        const restored = chats.filter((chat) => !ids.has(chat.messageId));
        if (restored.length > 0) appAtomRegistry.set(threadOutboxAtom, [...outbox, ...restored]);
      }
      const savedLinks = Option.isSome(saved)
        ? (saved.value.pendingIssueLinks ?? []).filter(isPendingIssueLink)
        : [];
      if (savedLinks.length > 0) {
        const current = readPendingIssueLinks();
        const ids = new Set(current.map((link) => link.commandId));
        const restored = savedLinks.filter((link) => !ids.has(link.commandId));
        if (restored.length > 0) {
          appAtomRegistry.set(pendingIssueLinksAtom, [...current, ...restored]);
        }
      }
      appAtomRegistry.subscribe(launchingChatsAtom, drain, { immediate: true });
      appAtomRegistry.subscribe(deliverableIssueLinksAtom, drainPendingIssueLinks, {
        immediate: true,
      });
    });
  return started;
}

/**
 * Saves the chat, then resolves once the server has it, or refused it while the caller waited
 * (the chat is then dropped so the caller can restore its draft), or `Queued` when it will go
 * later and stays listed.
 */
export async function enqueueNewChat(
  chat: QueuedNewChat,
): Promise<Outcome | { readonly _tag: "Queued" }> {
  await startThreadOutbox();
  if (!readEnvironmentReady(chat.environmentId)) {
    await setOutbox([...readOutbox(), chat]);
    return { _tag: "Queued" };
  }
  const outcome = new Promise<Outcome | { readonly _tag: "Queued" }>((resolve) =>
    waiters.set(chat.messageId, resolve),
  );
  await setOutbox([...readOutbox(), chat]);
  return outcome;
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
  await replaceChat(messageId, () => null);
  discardAttachmentFiles(chat.attachments);
  return true;
}
