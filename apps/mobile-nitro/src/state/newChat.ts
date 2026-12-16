import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { managedRuntimeModeDenial } from "@t3tools/client-runtime/contract-labels";
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  MessageId,
  ModelSelection,
  type OrchestrationMessageContext,
  ProjectId,
  ReviewCommentContextRecord,
  RuntimeMode,
  type ScopedThreadRef,
  type ServerConfig,
  ThreadId,
} from "@t3tools/contracts";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { buildModelOptions, findModelOption } from "../features/modelPicker/modelOptions.ts";
import { armLiveActivityForLocalWork } from "../features/notifications/pushRegistration.ts";
import { globalVoiceSession } from "../features/voice/voiceSession.ts";
import { m as mNow, type MessageResolver } from "../i18n/messages.ts";
import { randomUUID, t3Platform } from "../platform/native.ts";
import {
  cancelDraftImports,
  clearDraftAttachments,
  detachDraftAttachments,
  DraftAttachment,
  draftAttachmentsAtom,
  draftImportsPending,
  moveDraftAttachments,
  readDraftAttachments,
  restoreDraftAttachments,
} from "./composerAttachments.ts";
import {
  clearComposerDraft,
  type ComposerDraft,
  composerDraftAtom,
  composerDraftHasContentAtom,
  flushComposerDrafts,
  makeDraftSaver,
  moveComposerDraft,
  readComposerDraft,
  restoreComposerDraft,
  waitForComposerDraftsLoaded,
} from "./composerDrafts.ts";
import { environmentCatalog } from "./environments.ts";
import { readPreferences, savePreferences } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import { serverEnvironment } from "./server.ts";
import { pendingReviewCommentsAtom, takeReviewComments } from "./reviewComments.ts";
import {
  enqueueNewChat,
  hasDurableOutboxThread,
  launchingChatsAtom,
  onOutboxThreadSettled,
  onOutboxThreadsPersisted,
  startThreadOutbox,
  threadOutboxAtom,
} from "./threadOutbox.ts";
import { composerSettingsAtom, environmentProjects } from "./threads.ts";

/**
 * The new-thread draft, like apps/mobile's new-task flow: where it runs and on which branch. The
 * model and permissions sit in the composer settings of `threadId`, the id the thread is created
 * with, so the composer's model picker edits them as it does for a thread.
 */
const SavedDraft = Schema.Struct({
  threadId: ThreadId,
  environmentId: EnvironmentId,
  projectId: Schema.NullOr(ProjectId),
  createdAt: Schema.String,
  /** Null follows the project's default. */
  workspaceMode: Schema.NullOr(Schema.Literals(["local", "worktree"])),
  /** The new worktree's base branch; null takes the checkout's current branch. */
  baseBranch: Schema.NullOr(Schema.String),
  startFromOrigin: Schema.NullOr(Schema.Boolean),
  /** Tracked repositories by path; null leaves the choice to the server. */
  repositories: Schema.NullOr(Schema.Array(Schema.String)),
  pullRequestReference: Schema.optionalKey(Schema.String),
});

export type NewChatDraft = Omit<typeof SavedDraft.Type, "environmentId"> & {
  readonly environmentId: EnvironmentId | null;
};

const freshDraft = (previous?: NewChatDraft): NewChatDraft => ({
  threadId: ThreadId.make(randomUUID()),
  createdAt: new Date().toISOString(),
  environmentId: previous?.environmentId ?? null,
  projectId: previous?.projectId ?? null,
  workspaceMode: null,
  baseBranch: null,
  startFromOrigin: null,
  repositories: null,
});

/** Points the draft at another project; its branch and repository picks belonged to the old one. */
export function selectNewChatProject(environmentId: EnvironmentId, projectId: ProjectId): void {
  if (appAtomRegistry.get(newChatDraftAtom) === null) beginNewChat();
  updateNewChat({ environmentId, projectId, baseBranch: null, repositories: null });
}

export const newChatDraftAtom = Atom.make<NewChatDraft | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:new-chat-draft"),
);

const parkedDraftsAtom = Atom.make<ReadonlyArray<NewChatDraft>>([]).pipe(Atom.keepAlive);
const SavedChat = Schema.Struct({
  draft: SavedDraft,
  attachments: Schema.Array(DraftAttachment),
  settings: Schema.Struct({
    modelSelection: Schema.optionalKey(ModelSelection),
    runtimeMode: Schema.optionalKey(RuntimeMode),
  }),
  comments: Schema.Array(
    Schema.Struct({ reference: Schema.String, record: ReviewCommentContextRecord }),
  ),
});
const DRAFTS_FILE = "new-chat-drafts.json";
const decodeDrafts = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Unknown)),
);
const decodeChat = Schema.decodeUnknownOption(SavedChat);
const encodeDrafts = Schema.encodeSync(Schema.fromJsonString(Schema.Array(SavedChat)));

const draftKey = (draft: ScopedThreadRef) => `${draft.environmentId}:${draft.threadId}`;

function draftContent(
  ref: ScopedThreadRef,
  get: typeof appAtomRegistry.get = (atom) => appAtomRegistry.get(atom),
) {
  const key = draftKey(ref);
  const attachments = get(draftAttachmentsAtom(key));
  const comments = get(pendingReviewCommentsAtom(ref));
  return get(composerDraftHasContentAtom(key)) || attachments.length > 0 || comments.length > 0
    ? { attachments, comments }
    : null;
}

// Keep text in composer-drafts.json. Only a change between empty and nonempty affects this index.
const savedChatsAtom = Atom.make((get) => {
  const active = get(newChatDraftAtom);
  const parked = get(parkedDraftsAtom);
  const drafts = active === null ? parked : [active, ...parked];
  return drafts.flatMap((draft) => {
    const { environmentId, threadId } = draft;
    if (environmentId === null) return [];
    const ref = { environmentId, threadId };
    const content = draftContent(ref, get);
    if (content === null) return [];
    return [
      { draft: { ...draft, environmentId }, ...content, settings: get(composerSettingsAtom(ref)) },
    ];
  });
}).pipe(Atom.withLabel("nitro:saved-new-chats"));

let loading: Promise<boolean> | undefined;
function loadSavedChats() {
  loading ??= Promise.all([
    t3Platform().readCacheFile(DRAFTS_FILE),
    waitForComposerDraftsLoaded(),
    startThreadOutbox(),
  ])
    .then(([raw, composerReady, outboxReady]) => {
      if (!composerReady || !outboxReady) {
        loading = undefined;
        return false;
      }
      if (raw === undefined) return true;
      const saved = decodeDrafts(raw);
      if (saved._tag === "None") return true;
      const existing = new Set(
        appAtomRegistry.get(parkedDraftsAtom).map((draft) => draft.threadId),
      );
      const active = appAtomRegistry.get(newChatDraftAtom);
      if (active !== null) existing.add(active.threadId);
      const restored: NewChatDraft[] = [];
      Atom.batch(() => {
        for (const entry of saved.value) {
          const chat = decodeChat(entry);
          if (chat._tag === "None") continue;
          const { draft, attachments, settings, comments } = chat.value;
          if (hasDurableOutboxThread(draft.threadId)) {
            clearComposerDraft(draftKey(draft));
            continue;
          }
          if (existing.has(draft.threadId)) continue;
          const ref = { environmentId: draft.environmentId, threadId: draft.threadId };
          if (attachments.length > 0) {
            restoreDraftAttachments(draftKey(draft), draft.environmentId, attachments);
          }
          appAtomRegistry.set(composerSettingsAtom(ref), settings);
          appAtomRegistry.set(pendingReviewCommentsAtom(ref), comments);
          restored.push(draft);
        }
        appAtomRegistry.update(parkedDraftsAtom, (current) => [...current, ...restored]);
      });
      return true;
    })
    .catch(() => {
      loading = undefined;
      return false;
    });
  return loading;
}

const draftSaver = makeDraftSaver(async () => {
  if (!(await loadSavedChats())) return;
  await t3Platform().writeCacheFile(DRAFTS_FILE, encodeDrafts(appAtomRegistry.get(savedChatsAtom)));
});

let started = false;
let outboxSubscribed = false;
const submittingThreadIds = new Set<ThreadId>();
const recoveryDrafts = new Map<
  ThreadId,
  { readonly ref: ScopedThreadRef; readonly attachments: ReadonlyArray<DraftAttachment> }
>();

/** Whether `threadId` is currently handing off to the outbox. */
export function isNewChatSubmitting(threadId: ThreadId): boolean {
  return submittingThreadIds.has(threadId);
}

function releaseDraft(ref: ScopedThreadRef, attachments: ReadonlyArray<DraftAttachment>) {
  const key = draftKey(ref);
  Atom.batch(() => {
    clearComposerDraft(key);
    detachDraftAttachments(key, ref.environmentId, attachments);
    appAtomRegistry.set(composerSettingsAtom(ref), {});
    appAtomRegistry.set(pendingReviewCommentsAtom(ref), []);
    forgetParkedDraft(ref.threadId);
  });
}

function releaseRecoveryDraft(threadId: ThreadId) {
  const entry = recoveryDrafts.get(threadId);
  if (entry === undefined) return;
  recoveryDrafts.delete(threadId);
  releaseDraft(entry.ref, entry.attachments);
}

/** Both draft files drop the chat before the outbox does, so a restart cannot bring it back. */
async function settleDraft(threadId: ThreadId) {
  releaseRecoveryDraft(threadId);
  await Promise.all([draftSaver.flush(), flushComposerDrafts()]);
}

function ensureOutboxListeners() {
  if (outboxSubscribed) return;
  outboxSubscribed = true;
  onOutboxThreadSettled(settleDraft);
  onOutboxThreadsPersisted((threadIds) => {
    for (const threadId of threadIds) releaseRecoveryDraft(threadId);
  });
}

export function startNewChatDrafts() {
  ensureOutboxListeners();
  if (!started) {
    started = true;
    appAtomRegistry.subscribe(savedChatsAtom, draftSaver.schedule);
  }
  return loadSavedChats();
}

function forgetParkedDraft(threadId: ThreadId) {
  appAtomRegistry.update(parkedDraftsAtom, (drafts) =>
    drafts.filter((draft) => draft.threadId !== threadId),
  );
}

function draftDictationActive(key: string): boolean {
  const snapshot = globalVoiceSession.getSnapshot();
  return (
    snapshot.ownerKey === key &&
    (snapshot.state.phase === "preparing" ||
      snapshot.state.phase === "recording" ||
      snapshot.state.phase === "transcribing")
  );
}

function switchDraft(next: NewChatDraft) {
  const active = appAtomRegistry.get(newChatDraftAtom);
  const parked = appAtomRegistry
    .get(parkedDraftsAtom)
    .filter((draft) => draft.threadId !== next.threadId);
  if (active?.environmentId != null) {
    const ref = { environmentId: active.environmentId, threadId: active.threadId };
    const key = draftKey(ref);
    if (draftImportsPending(key) || draftDictationActive(key) || draftContent(ref) !== null) {
      parked.push(active);
    } else {
      globalVoiceSession.cancel(key);
    }
  }
  Atom.batch(() => {
    appAtomRegistry.set(parkedDraftsAtom, parked);
    appAtomRegistry.set(newChatDraftAtom, next);
  });
}

export function openSavedNewChatDraft(draft: typeof SavedDraft.Type) {
  if (appAtomRegistry.get(newChatDraftAtom)?.threadId !== draft.threadId) switchDraft(draft);
}

function cancelDraftInput(key: string) {
  globalVoiceSession.cancel(key);
  cancelDraftImports(key);
}

function clearDraftInput(ref: ScopedThreadRef) {
  const key = draftKey(ref);
  cancelDraftInput(key);
  clearComposerDraft(key);
  clearDraftAttachments(key, ref.environmentId);
  appAtomRegistry.set(composerSettingsAtom(ref), {});
  appAtomRegistry.set(pendingReviewCommentsAtom(ref), []);
}

export function discardNewChatDraft(draft: typeof SavedDraft.Type) {
  Atom.batch(() => {
    clearDraftInput(draft);
    forgetParkedDraft(draft.threadId);
    resetNewChat(draft);
  });
}

export function discardEnvironmentNewChats(environmentId: EnvironmentId) {
  const active = appAtomRegistry.get(newChatDraftAtom);
  const parked = appAtomRegistry.get(parkedDraftsAtom);
  for (const [threadId, entry] of recoveryDrafts) {
    if (entry.ref.environmentId === environmentId) recoveryDrafts.delete(threadId);
  }
  Atom.batch(() => {
    for (const draft of parked) {
      if (draft.environmentId === environmentId)
        clearDraftInput({ environmentId, threadId: draft.threadId });
    }
    appAtomRegistry.set(
      parkedDraftsAtom,
      parked.filter((draft) => draft.environmentId !== environmentId),
    );
    if (active?.environmentId === environmentId) {
      clearDraftInput({ environmentId, threadId: active.threadId });
      appAtomRegistry.set(newChatDraftAtom, freshDraft());
    }
  });
}

function chatTitle(
  text: string,
  attachments: ReadonlyArray<DraftAttachment>,
  resolve: MessageResolver,
) {
  return deriveThreadTitleSeed(
    {
      text,
      attachments: attachments.map((attachment) => ({
        type: attachment.kind === "image" ? "image" : "file",
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
      })),
    },
    resolve,
  );
}

const draftTitleAtom = Atom.family((resolve: MessageResolver) =>
  Atom.family((key: string) =>
    Atom.make((get) =>
      chatTitle(get(composerDraftAtom(key)).text, get(draftAttachmentsAtom(key)), resolve),
    ),
  ),
);

export const pendingTasksAtom = Atom.family((resolve: MessageResolver) =>
  Atom.make((get) => {
    const outbox = get(threadOutboxAtom);
    const sending = new Set(get(launchingChatsAtom).map((chat) => chat.messageId));
    const pending = outbox
      .filter((chat) => !sending.has(chat.messageId))
      .map((chat) => ({
        ...chat,
        kind: "pending" as const,
        key: `pending-task:${chat.messageId}`,
      }));
    // The outbox can publish a creation before its write releases the draft.
    const queued = new Set(outbox.map((chat) => chat.threadId));
    const drafts = get(savedChatsAtom)
      .filter(({ draft }) => !queued.has(draft.threadId))
      .map(({ draft }) => ({
        kind: "draft" as const,
        key: `draft-task:${draftKey(draft)}`,
        environmentId: draft.environmentId,
        projectId: draft.projectId,
        createdAt: draft.createdAt,
        branch: draft.workspaceMode === "local" ? null : draft.baseBranch,
        title: get(draftTitleAtom(resolve)(draftKey(draft))),
        draft,
      }));
    return [...drafts, ...pending].sort((left, right) => {
      if (left.kind !== right.kind) return left.kind === "draft" ? -1 : 1;
      return right.createdAt.localeCompare(left.createdAt) || left.key.localeCompare(right.key);
    });
  }).pipe(Atom.withLabel("nitro:pending-tasks")),
);

export type PendingTask = Atom.Type<ReturnType<typeof pendingTasksAtom>>[number];

/** Opens a draft: reuses the last project when `useLastProjectForNewThreads` is enabled. */
export function beginNewChat(): void {
  const preferences = readPreferences();
  if (!preferences.useLastProjectForNewThreads) {
    switchDraft(freshDraft());
    return;
  }
  const previous = appAtomRegistry.get(newChatDraftAtom);
  const remembered = preferences.lastThreadProject;
  const environmentId = remembered
    ? EnvironmentId.make(remembered.environmentId)
    : previous?.environmentId;
  const projectId = remembered ? ProjectId.make(remembered.projectId) : previous?.projectId;
  const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  if (environmentId == null || (catalog.isReady && !catalog.entries.get(environmentId)?.enabled)) {
    switchDraft(freshDraft());
    return;
  }
  switchDraft({ ...freshDraft(), environmentId, projectId: projectId ?? null });
}

export function resolveNewChatProject(
  projectId: ProjectId | null,
  projects: ReadonlyArray<EnvironmentProject>,
  fallback: EnvironmentProject | null,
) {
  // Only a draft without a choice can use a default. A deleted project needs a new choice.
  return projectId === null
    ? fallback
    : (projects.find((project) => project.id === projectId) ?? null);
}

/** Opens a draft on the pull request's project, to run in the PR's worktree. */
export function beginNewChatFromPullRequest(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly pullRequestReference: string;
}): NewChatDraft {
  const draft: NewChatDraft = {
    ...freshDraft(),
    environmentId: input.environmentId,
    projectId: input.projectId,
    workspaceMode: "worktree",
    pullRequestReference: input.pullRequestReference,
  };
  switchDraft(draft);
  return draft;
}

function moveNewChatContent(from: ScopedThreadRef, to: ScopedThreadRef) {
  const key = draftKey(from);
  cancelDraftInput(key);
  if (appAtomRegistry.get(composerDraftHasContentAtom(key))) moveComposerDraft(key, draftKey(to));
  moveDraftAttachments(key, draftKey(to), to.environmentId);
  // Model and permission picks belong to the environment they were made on.
  if (from.environmentId === to.environmentId) {
    appAtomRegistry.set(composerSettingsAtom(to), appAtomRegistry.get(composerSettingsAtom(from)));
    appAtomRegistry.set(composerSettingsAtom(from), {});
  }
  appAtomRegistry.set(
    pendingReviewCommentsAtom(to),
    appAtomRegistry.get(pendingReviewCommentsAtom(from)),
  );
  appAtomRegistry.set(pendingReviewCommentsAtom(from), []);
}

export function updateNewChat(patch: Partial<Omit<NewChatDraft, "threadId" | "createdAt">>): void {
  const current = appAtomRegistry.get(newChatDraftAtom);
  if (current === null) return;
  const { pullRequestReference, ...rest } = current;
  // A pull request belongs to the project it was opened on.
  const sameProject =
    (patch.environmentId === undefined || patch.environmentId === current.environmentId) &&
    (patch.projectId === undefined || patch.projectId === current.projectId);
  Atom.batch(() => {
    if (
      current.environmentId !== null &&
      patch.environmentId != null &&
      current.environmentId !== patch.environmentId
    ) {
      const from = { environmentId: current.environmentId, threadId: current.threadId };
      const to = { environmentId: patch.environmentId, threadId: current.threadId };
      if (draftContent(to) === null) {
        moveNewChatContent(from, to);
      } else if (draftContent(from) !== null) {
        // An older composer may already have written under the new key. Keep both drafts.
        const parked = {
          ...current,
          environmentId: current.environmentId,
          threadId: ThreadId.make(randomUUID()),
        };
        moveNewChatContent(from, parked);
        appAtomRegistry.update(parkedDraftsAtom, (drafts) => [...drafts, parked]);
      } else {
        cancelDraftInput(draftKey(from));
      }
    }
    appAtomRegistry.set(newChatDraftAtom, {
      ...rest,
      ...(sameProject && pullRequestReference !== undefined ? { pullRequestReference } : {}),
      ...patch,
    });
  });
}

export function projectSettingsOf(config: ServerConfig | null, project: EnvironmentProject | null) {
  return resolveProjectSettings(
    config?.settings ?? DEFAULT_SERVER_SETTINGS,
    project?.id ?? null,
    project,
  ).settings;
}

/**
 * The model a new thread starts on when the composer has no pick, as apps/mobile resolves it:
 * the project's default, else the provider default, swapped for the fallback while its limit is
 * spent. The t3.json project file's overrides are not read.
 */
export function defaultNewThreadModel(
  config: ServerConfig | null,
  project: EnvironmentProject | null,
): ModelSelection | null {
  const settings = projectSettingsOf(config, project);
  const options = buildModelOptions(config, null, project?.id ?? null);
  const projectDefault = settings.defaultModelSelection ?? null;
  const usableDefault =
    projectDefault !== null && findModelOption(config, options, projectDefault) !== null
      ? projectDefault
      : null;
  const defaultSelection =
    usableDefault ??
    options.find((option) => option.isDefault)?.selection ??
    options[0]?.selection ??
    null;
  return resolveNewThreadModelSelection({
    defaultSelection,
    fallbackSelection: config?.settings.fallbackModelSelection ?? null,
    providers: config?.providers ?? [],
    now: Date.now(),
    ...(config ? { settings: config.settings } : {}),
    projectId: project?.id ?? null,
  }).selection;
}

export function defaultNewThreadRuntimeMode(
  config: ServerConfig | null,
  project: EnvironmentProject | null,
): RuntimeMode {
  return projectSettingsOf(config, project).defaultRuntimeMode;
}

export function defaultWorkspaceMode(
  config: ServerConfig | null,
  project: EnvironmentProject | null,
): "local" | "worktree" {
  return projectSettingsOf(config, project).defaultThreadEnvMode === "worktree"
    ? "worktree"
    : "local";
}

function addedDraftText(currentText: string, sentText: string): string {
  if (currentText === sentText) return "";
  const sentPrefix = sentText.trimEnd();
  if (sentPrefix !== "" && currentText.startsWith(sentPrefix)) {
    return currentText.slice(sentPrefix.length).trimStart();
  }
  return currentText;
}

function preserveAddedDraftContent(input: {
  readonly draft: NewChatDraft;
  readonly ref: ScopedThreadRef;
  readonly sentDraft: ComposerDraft;
  readonly sentRecordIds: ReadonlySet<string>;
  readonly sentAttachmentIds: ReadonlySet<string>;
}): NewChatDraft | null {
  const key = draftKey(input.ref);
  const current = readComposerDraft(key);
  const addedText = addedDraftText(current.text, input.sentDraft.text);
  const addedTextRecordIds = new Set(
    collectComposerContextReferences(addedText).map((reference) => reference.contextId),
  );
  const addedRecords = current.records.filter(
    (record) =>
      !input.sentRecordIds.has(record.contextId) || addedTextRecordIds.has(record.contextId),
  );
  const addedAttachments = readDraftAttachments(key).filter(
    (attachment) => !input.sentAttachmentIds.has(attachment.id),
  );
  const addedComments = appAtomRegistry.get(pendingReviewCommentsAtom(input.ref));
  if (
    addedText.trim() === "" &&
    addedRecords.length === 0 &&
    addedAttachments.length === 0 &&
    addedComments.length === 0
  ) {
    return null;
  }
  const followUp: NewChatDraft = {
    ...freshDraft(input.draft),
    environmentId: input.ref.environmentId,
    projectId: input.draft.projectId,
  };
  const followUpRef = { environmentId: input.ref.environmentId, threadId: followUp.threadId };
  const followUpKey = draftKey(followUpRef);
  if (addedText !== "" || addedRecords.length > 0) {
    restoreComposerDraft(followUpKey, addedText, addedRecords);
  }
  if (addedAttachments.length > 0) {
    restoreDraftAttachments(followUpKey, input.ref.environmentId, addedAttachments);
    detachDraftAttachments(key, input.ref.environmentId, addedAttachments);
  }
  if (addedComments.length > 0) {
    appAtomRegistry.set(pendingReviewCommentsAtom(followUpRef), addedComments);
    appAtomRegistry.set(pendingReviewCommentsAtom(input.ref), []);
  }
  appAtomRegistry.update(parkedDraftsAtom, (drafts) => [...drafts, followUp]);
  return followUp;
}

/**
 * Saves the thread with its first message to the outbox, which creates it as apps/mobile's outbox
 * delivers a new task. Resolves once it is saved: why it could not be, else whether it waits for
 * its environment (`queued`) rather than starting now.
 */
export async function startNewChat(input: {
  readonly draft: NewChatDraft;
  readonly text: string;
  readonly attachments: ReadonlyArray<DraftAttachment>;
  /** The records the text's mention chips name. */
  readonly mentions?: OrchestrationMessageContext | undefined;
  readonly currentBranch: string | null;
  /** null while the project's refs are unread, as when its environment is offline. */
  readonly isGitRepo: boolean | null;
  /** A non-Git project folder whose tracked Git repositories can still get a worktree. */
  readonly tracksGitRepositories: boolean;
}): Promise<
  | { readonly failure: string; readonly queued?: true }
  | { readonly failure: null; readonly queued: boolean }
> {
  ensureOutboxListeners();
  const { draft, text } = input;
  if (draft.environmentId === null || draft.projectId === null) {
    return { failure: mNow(msg("Choose a project first.")) };
  }
  const environmentId = draft.environmentId;
  const project = appAtomRegistry.get(
    environmentProjects.projectAtom({ environmentId, projectId: draft.projectId }),
  );
  if (project === null) return { failure: mNow(msg("This project is not loaded yet.")) };
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  const ref = { environmentId, threadId: draft.threadId };
  const key = draftKey(ref);
  const settings = appAtomRegistry.get(composerSettingsAtom(ref));
  const modelSelection = settings.modelSelection ?? defaultNewThreadModel(config, project);
  if (modelSelection === null) {
    return { failure: mNow(msg("No model is available on this environment.")) };
  }
  const runtimeMode =
    settings.runtimeMode !== undefined &&
    managedRuntimeModeDenial(config?.managedPolicy, settings.runtimeMode) === undefined
      ? settings.runtimeMode
      : defaultNewThreadRuntimeMode(config, project);
  const canWorktree = input.isGitRepo !== false || input.tracksGitRepositories;
  const workspaceMode = canWorktree
    ? (draft.workspaceMode ?? defaultWorkspaceMode(config, project))
    : "local";
  const branch =
    workspaceMode === "worktree" ? (draft.baseBranch ?? input.currentBranch) : input.currentBranch;
  const startFromOrigin =
    input.isGitRepo !== false &&
    (draft.startFromOrigin ?? projectSettingsOf(config, project).newWorktreesStartFromOrigin);
  // Context chips added to the draft, such as the pull request it starts from.
  const chips = takeReviewComments(ref, text);
  const records = [...(input.mentions?.records ?? []), ...(chips.context?.records ?? [])];
  const title = chatTitle(text, input.attachments, mNow);
  const messageId = MessageId.make(randomUUID());
  const sentDraft = readComposerDraft(key);
  const sentRecordIds = new Set(sentDraft.records.map((record) => record.contextId));
  const sentAttachmentIds = new Set(input.attachments.map((attachment) => attachment.id));
  submittingThreadIds.add(draft.threadId);
  let outcome: Awaited<ReturnType<typeof enqueueNewChat>>;
  try {
    outcome = await enqueueNewChat({
      environmentId,
      threadId: draft.threadId,
      messageId,
      commandId: CommandId.make(randomUUID()),
      text: chips.text,
      ...(records.length > 0 ? { context: { version: 1 as const, records } } : {}),
      ...(workspaceMode === "worktree" && draft.pullRequestReference
        ? { pullRequestReference: draft.pullRequestReference }
        : {}),
      attachments: input.attachments,
      title,
      modelSelection,
      runtimeMode,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      projectId: project.id,
      projectTitle: project.title,
      projectCwd: project.workspaceRoot,
      workspaceMode,
      branch,
      startFromOrigin,
      ...(workspaceMode === "worktree" && draft.repositories !== null
        ? { repositories: draft.repositories }
        : {}),
      createdAt: new Date().toISOString(),
    }).catch(() => null);
  } finally {
    submittingThreadIds.delete(draft.threadId);
  }
  if (outcome === null) {
    chips.restore();
    return { failure: mNow(msg("The task could not be saved to the outbox.")) };
  }
  if (
    !outcome.saved &&
    !outcome.delivered &&
    !outcome.removed &&
    !hasDurableOutboxThread(draft.threadId)
  ) {
    // Keep a durable recovery draft until the outbox persists or settles this chat.
    Atom.batch(() => {
      const followUp = preserveAddedDraftContent({
        draft,
        ref,
        sentDraft,
        sentRecordIds,
        sentAttachmentIds,
      });
      if (followUp !== null || (readComposerDraft(key).text === "" && text !== "")) {
        clearComposerDraft(key);
        const recoveryText = sentDraft.text !== "" ? sentDraft.text : text;
        const recoveryRecords =
          sentDraft.records.length > 0 ? sentDraft.records : (input.mentions?.records ?? []);
        if (recoveryText !== "" || recoveryRecords.length > 0) {
          restoreComposerDraft(key, recoveryText, recoveryRecords);
        }
      }
      if (input.attachments.length > 0 && readDraftAttachments(key).length === 0) {
        restoreDraftAttachments(key, environmentId, input.attachments);
      }
      chips.restore();
      recoveryDrafts.set(draft.threadId, { ref, attachments: input.attachments });
      appAtomRegistry.update(parkedDraftsAtom, (drafts) =>
        drafts.some((entry) => entry.threadId === draft.threadId) ? drafts : [...drafts, draft],
      );
      if (followUp !== null && appAtomRegistry.get(newChatDraftAtom)?.threadId === draft.threadId) {
        forgetParkedDraft(followUp.threadId);
        appAtomRegistry.set(newChatDraftAtom, followUp);
      } else {
        resetNewChat(draft);
      }
    });
    draftSaver.schedule();
    return {
      failure: mNow(msg("The task was queued but could not be saved to disk.")),
      queued: true,
    };
  }
  Atom.batch(() => {
    preserveAddedDraftContent({
      draft,
      ref,
      sentDraft,
      sentRecordIds,
      sentAttachmentIds,
    });
    releaseDraft(ref, input.attachments);
  });
  // Without this, a crash inside the debounce brings the sent chat back as a draft.
  void draftSaver.flush();
  if (outcome.removed) {
    resetNewChat(draft);
    return {
      failure: mNow(msg("The task was queued but could not be saved to disk.")),
      queued: true,
    };
  }
  armLiveActivityForLocalWork({
    environmentId,
    threadTitle: title,
    projectTitle: project.title,
  });
  if (!isScratchProject(project, config?.scratchWorkspaceRoot)) {
    const last = readPreferences().lastThreadProject;
    if (last?.environmentId !== environmentId || last?.projectId !== project.id) {
      void savePreferences({ lastThreadProject: { environmentId, projectId: project.id } });
    }
  }
  return { failure: null, queued: outcome.queued && !outcome.delivered };
}

/** Starts the next draft once the sent one has left the screen, so it never shows blank. */
export function resetNewChat(sent: NewChatDraft): void {
  // A draft opened since is the user's next thread; only the one sent is replaced.
  if (appAtomRegistry.get(newChatDraftAtom)?.threadId !== sent.threadId) return;
  appAtomRegistry.set(
    newChatDraftAtom,
    readPreferences().useLastProjectForNewThreads ? freshDraft(sent) : freshDraft(),
  );
}
