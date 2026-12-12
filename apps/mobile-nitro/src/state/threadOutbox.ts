import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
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
import { onEnvironmentRemoved } from "../connection/platform.ts";
import { issues } from "./forge.ts";
import { alert } from "../ui/uikit.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession, sessionHasScope } from "./server.ts";
import { workspaceConnections } from "./threadList.ts";
import {
  environmentThreadShells,
  releaseSavedModelPick,
  threadEnvironment,
  undeliveredThreadKeysAtom,
} from "./threads.ts";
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

const readPendingIssueLinks = () => appAtomRegistry.get(pendingIssueLinksAtom);

/** A chat's thread key; passing the chat itself would key by its project. */
const chatThreadKey = (chat: Pick<QueuedNewChat, "environmentId" | "threadId">) =>
  scopedThreadKey({ environmentId: chat.environmentId, threadId: chat.threadId });

function publishOutbox(
  chats: ReadonlyArray<QueuedNewChat>,
  links?: ReadonlyArray<PendingIssueLink>,
) {
  if (links !== undefined) appAtomRegistry.set(pendingIssueLinksAtom, links);
  if (chats === readOutbox()) return;
  // Keys first: setting the outbox can drain and deliver synchronously, publishing a newer list.
  appAtomRegistry.set(undeliveredThreadKeysAtom, new Set(chats.map(chatThreadKey)));
  appAtomRegistry.set(threadOutboxAtom, chats);
}

/** The one writer of the outbox file; `links` left out keeps the pending issue links. */
function setOutbox(
  chats: ReadonlyArray<QueuedNewChat>,
  links?: ReadonlyArray<PendingIssueLink>,
): Promise<void> {
  publishOutbox(chats, links);
  // Reads the atoms when it runs: publishing can re-enter and save a newer list first.
  writes = writes
    .catch(() => undefined)
    .then(() => {
      const chats = readOutbox();
      const pendingIssueLinks = readPendingIssueLinks();
      return t3Platform().writeCacheFile(
        OUTBOX_FILE,
        encodeFile({ chats, ...(pendingIssueLinks.length > 0 ? { pendingIssueLinks } : {}) }),
      );
    });
  return writes;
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

function removePendingIssueLink(commandId: CommandId): Promise<void> {
  // Drop the link before its delivery state, or the drain sends it again.
  const written = setOutbox(
    readOutbox(),
    readPendingIssueLinks().filter((link) => link.commandId !== commandId),
  );
  setIssueLinkDeliveryState(commandId, null);
  return written;
}

const attempts = new Map<MessageId, number>();
const inFlight = new Set<MessageId>();

/**
 * A delivered chat's first message, shown on its thread until the server's projection lists it,
 * as apps/mobile keeps acknowledged messages: worktree setup runs before the message lands.
 */
type DeliveredChat = Pick<
  QueuedNewChat,
  "environmentId" | "threadId" | "messageId" | "text" | "createdAt"
> & { readonly attachments: ReadonlyArray<{ readonly name: string }> };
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
  releaseSavedModelPick(chat, chat.modelSelection);
  const { environmentId, threadId, messageId, text, createdAt, attachments } = chat;
  appAtomRegistry.set(deliveredChatsAtom, [
    ...appAtomRegistry.get(deliveredChatsAtom),
    { environmentId, threadId, messageId, text, createdAt, attachments },
  ]);
  stopPruningDelivered ??= appAtomRegistry.subscribe(
    environmentThreadShells.threadShellsAtom,
    pruneDelivered,
  );
  pruneDelivered();
  const { linkedIssue } = chat;
  const links = readPendingIssueLinks();
  const commandId = CommandId.make(`${chat.commandId}:link-issue`);
  // A removed environment's link would never send, and would come back on every start.
  const queueLink =
    linkedIssue !== undefined &&
    appAtomRegistry
      .get(workspaceConnections.environmentsAtom)
      .some((environment) => environment.environmentId === environmentId) &&
    !threadHasLinkedIssue(environmentId, threadId, linkedIssue) &&
    !links.some((link) => link.commandId === commandId);
  return setOutbox(
    readOutbox().filter((entry) => entry.messageId !== messageId),
    queueLink ? [...links, { environmentId, threadId, commandId, linkedIssue }] : undefined,
  );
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
  // Its environment was removed while it was sending.
  if (!readPendingIssueLinks().some((link) => link.commandId === commandId)) {
    setIssueLinkDeliveryState(commandId, null);
    return;
  }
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

/** Drops a removed environment's pending issue links and their retry timers. */
async function clearEnvironmentIssueLinks(environmentId: EnvironmentId): Promise<void> {
  // After the saved file is read, so a removed link is not restored from it later.
  await startThreadOutbox();
  const links = readPendingIssueLinks();
  const removed = links.filter((link) => link.environmentId === environmentId);
  if (removed.length === 0) return;
  const written = setOutbox(
    readOutbox(),
    links.filter((link) => link.environmentId !== environmentId),
  );
  for (const link of removed) setIssueLinkDeliveryState(link.commandId, null);
  await written;
}

/** Reads the saved outbox and sends whatever can go. Call once at app start. */
export function startThreadOutbox(): Promise<void> {
  if (started === undefined) onEnvironmentRemoved(clearEnvironmentIssueLinks);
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
        if (restored.length > 0) publishOutbox([...outbox, ...restored]);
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
 * Saves the chat and resolves once it is on disk, as apps/mobile's outbox does: the outbox sends
 * it from there, so the caller never waits on the server. `queued` when its environment is not
 * ready, so it lists as Unsent rather than starting now.
 */
export async function enqueueNewChat(chat: QueuedNewChat): Promise<{ readonly queued: boolean }> {
  await startThreadOutbox();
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
  await replaceChat(messageId, () => null);
  discardAttachmentFiles(chat.attachments);
  return true;
}
