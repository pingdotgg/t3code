import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { readRefExists } from "@t3tools/client-runtime/state/vcs";
import { managedRuntimeModeDenial } from "@t3tools/client-runtime/contract-labels";
import { rememberModelOptions } from "@t3tools/client-runtime/model-option-memory";
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import type { ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  modelSelectionsEqual,
  normalizeSelectionOptions,
  trimMessageText,
} from "@t3tools/shared/model";
import { resolveNewThreadEnvMode, resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";

import { buildModelOptions, findModelOption } from "../features/modelPicker/modelOptions.ts";
import { armLiveActivityForLocalWork } from "../features/notifications/pushRegistration.ts";
import { m as mNow } from "../i18n/messages.ts";
import { randomUUID } from "../platform/native.ts";
import {
  type DraftAttachment,
  draftAttachmentsAtom,
  moveDraftAttachments,
  readDraftAttachments,
  restoreDraftAttachments,
} from "./composerAttachments.ts";
import {
  clearComposerDraft,
  type ComposerDraft,
  composerDraftsAtom,
  flushComposerDrafts,
  forgetNewChatTarget,
  moveComposerDraft,
  setNewChatTarget,
  waitForComposerDraftsLoaded,
} from "./composerDrafts.ts";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { readNewChatSeed } from "./newThreadProject.ts";
import { readPreferences, savePreferences } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import { serverEnvironment } from "./server.ts";
import {
  moveReviewComments,
  takeReviewComments,
  waitForReviewCommentsLoaded,
} from "./reviewComments.ts";
import {
  enqueueNewChat,
  holdQueuedChat,
  pendingTasksAtom as queuedTasksAtom,
  type QueuedNewChat,
  readEnvironmentReady,
  returnChatToDraft,
  startThreadOutbox,
  threadPendingMessageAtom,
} from "./threadOutbox.ts";
import {
  composerSettingsAtom,
  environmentProjects,
  environmentThreadShells,
  projectHasThreadsAtom,
} from "./threads.ts";
import { vcsEnvironment } from "./vcs.ts";

/**
 * The new-thread draft, like apps/mobile's new-task flow: where it runs and on which branch. The
 * model and permissions sit in the composer settings of `threadId`, the id the thread is created
 * with, so the composer's model picker edits them as it does for a thread.
 */
export type NewChatDraft = {
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  /** null follows the project's default (`defaultThreadEnvMode`). */
  readonly workspaceMode: "local" | "worktree" | null;
  /** null follows the project's preferred worktree base or the repository default. */
  readonly baseBranch: string | null;
  /** null follows the project's `newWorktreesStartFromOrigin`. */
  readonly startFromOrigin: boolean | null;
  /** Tracked repositories the new worktree takes, by path; null leaves the choice to the server. */
  readonly repositories: ReadonlyArray<string> | null;
  /** A pull request the thread starts from, in its own worktree at the PR's head. */
  readonly pullRequestReference?: string;
  /** `/captain` armed this draft: its thread starts as a captain. */
  readonly captain?: boolean;
  /** The group the thread joins; it stays when the draft moves to another project. */
  readonly group?: ThreadGroup;
};

const freshDraft = (previous?: NewChatDraft): NewChatDraft => ({
  threadId: ThreadId.make(randomUUID()),
  environmentId: previous?.environmentId ?? null,
  projectId: previous?.projectId ?? null,
  workspaceMode: null,
  baseBranch: null,
  startFromOrigin: null,
  repositories: null,
});

/** Points the draft at another project; its branch and repository picks belonged to the old one. */
export function selectNewChatProject(environmentId: EnvironmentId, projectId: ProjectId): void {
  const draft = appAtomRegistry.get(newChatDraftAtom);
  if (draft?.environmentId === environmentId && draft.projectId === projectId) return;
  if (draft === null) beginNewChat();
  updateNewChat({ environmentId, projectId, baseBranch: null, repositories: null });
}

/** Clears a removed project from the draft, unless the draft has since moved to another one. */
export function leaveNewChatProject(environmentId: EnvironmentId, projectId: ProjectId): void {
  const draft = appAtomRegistry.get(newChatDraftAtom);
  if (draft?.environmentId !== environmentId || draft.projectId !== projectId) return;
  updateNewChat({ projectId: null, baseBranch: null, repositories: null });
}

export const newChatDraftAtom = Atom.make<NewChatDraft | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:new-chat-draft"),
);

function newChatTitle(text: string, attachments: ReadonlyArray<DraftAttachment>) {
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
    mNow,
  );
}

const creationStartedAtom = Atom.family(({ environmentId, threadId }: ScopedThreadRef) =>
  Atom.make(
    (get) =>
      get(threadPendingMessageAtom(`${environmentId}:${threadId}`)) !== null ||
      get(environmentThreadShells.threadShellAtom({ environmentId, threadId })) !== null,
  ),
);

const unsentNewChatsReadyAtom = Atom.make(false).pipe(Atom.keepAlive);
export const newChatReadyAtom = Atom.family((key: string) =>
  Atom.make(
    (get) => get(unsentNewChatsReadyAtom) || !get(composerDraftsAtom)[key]?.newChatFromCache,
  ),
);

/** `activeDraftKey` is the composer key of the draft open beside the list, which it leaves out. */
export const pendingTasksAtom = Atom.family((activeDraftKey: string | undefined) => {
  const saved = Atom.map(composerDraftsAtom, (drafts) =>
    Object.values(drafts).filter(
      ({ newChat }) => newChat && `${newChat.environmentId}:${newChat.threadId}` !== activeDraftKey,
    ),
  ).pipe(
    Atom.withEquality<ReadonlyArray<ComposerDraft>>(
      (a, b) => a.length === b.length && a.every((draft, i) => draft === b[i]),
    ),
  );
  return Atom.make((get) => {
    const drafts = get(saved).flatMap(({ text, newChat }) => {
      if (!newChat) return [];
      const draftKey = `${newChat.environmentId}:${newChat.threadId}`;
      if (!get(newChatReadyAtom(draftKey)) || get(creationStartedAtom(newChat))) return [];
      const attachments = get(draftAttachmentsAtom(draftKey));
      if (text.trim() === "" && attachments.length === 0) return [];
      let branch = newChat.workspaceMode === "local" ? null : newChat.baseBranch;
      if (newChat.workspaceMode !== "local" && !newChat.pullRequestReference && branch === null) {
        const { environmentId, projectId } = newChat;
        const mode =
          newChat.workspaceMode ?? get(defaultWorkspaceModeAtom({ environmentId, projectId }));
        if (mode === "worktree") {
          branch = projectSettingsOf(
            get(serverEnvironment.configValueAtom(environmentId)),
            get(environmentProjects.projectAtom({ environmentId, projectId })),
          ).defaultWorktreeBaseBranch;
        }
      }
      return [
        {
          key: `draft-task:${draftKey}`,
          draftKey,
          draft: newChat,
          environmentId: newChat.environmentId,
          projectId: newChat.projectId,
          branch,
          title: newChatTitle(text, attachments),
        },
      ];
    });
    return [...drafts.reverse(), ...get(queuedTasksAtom)];
  });
});

export type PendingTask = Atom.Type<ReturnType<typeof pendingTasksAtom>>[number];

let threadFilesRestored = false;

// An existing thread's unsent files, once: a later pass would bring back files a send has taken.
function restoreThreadDraftFiles() {
  if (threadFilesRestored) return;
  threadFilesRestored = true;
  for (const [key, { files, newChat }] of Object.entries(appAtomRegistry.get(composerDraftsAtom))) {
    if (files && !newChat && readDraftAttachments(key).length === 0) {
      restoreDraftAttachments(key, files.environmentId, files.attachments);
    }
  }
}

/** Gives each unsent new chat back the model, permissions and files it was saved with. */
export async function restoreUnsentNewChats(): Promise<void> {
  const [outboxReady] = await Promise.all([
    startThreadOutbox(),
    // With the drafts' text, so a thread's draft is never shown without its files.
    waitForComposerDraftsLoaded().then(restoreThreadDraftFiles),
    waitForReviewCommentsLoaded(),
  ]);
  if (!outboxReady || appAtomRegistry.get(unsentNewChatsReadyAtom)) return;
  const drafts = appAtomRegistry.get(composerDraftsAtom);
  for (const [key, { text, newChat, newChatPicks, newChatFromCache }] of Object.entries(drafts)) {
    if (!newChatFromCache || !newChat) continue;
    if (appAtomRegistry.get(creationStartedAtom(newChat))) {
      forgetNewChatTarget(key);
      // A kill during the send can leave its text here too; anything else is a follow-up.
      if (appAtomRegistry.get(threadPendingMessageAtom(key))?.text === trimMessageText(text)) {
        clearComposerDraft(key);
      }
      continue;
    }
    if (!newChatPicks) continue;
    const { attachments, ...picks } = newChatPicks;
    // A composer opened before the file was read keeps what was picked in it since.
    const settings = composerSettingsAtom(newChat);
    if (Object.keys(appAtomRegistry.get(settings)).length === 0) {
      appAtomRegistry.set(settings, picks);
    }
    if (readDraftAttachments(key).length === 0) {
      restoreDraftAttachments(key, newChat.environmentId, attachments);
    }
  }
  appAtomRegistry.set(unsentNewChatsReadyAtom, true);
}

const sending = new Map<ThreadId, Promise<unknown>>();

/** Marks the draft as sending until `run` (handoff, navigation and reset) settles. */
export function sendNewChat<T>(threadId: ThreadId, run: () => Promise<T>): Promise<T> {
  const pending: Promise<T> = run().finally(() => {
    if (sending.get(threadId) === pending) sending.delete(threadId);
  });
  sending.set(threadId, pending);
  return pending;
}

/** Settles once the draft's send has handed off and reset, or failed. */
export function newChatSent(threadId: ThreadId): Promise<void> {
  return (sending.get(threadId) ?? Promise.resolve()).then(
    () => undefined,
    () => undefined,
  );
}

/** Moves a removed checkout's unsent new chats, files included, to another checkout of its project. */
export async function moveUnsentNewChats(
  from: ScopedProjectRef,
  to: ScopedProjectRef,
): Promise<void> {
  await restoreUnsentNewChats();
  const readUnsent = () =>
    Object.entries(appAtomRegistry.get(composerDraftsAtom)).flatMap(
      ([key, { newChat, newChatPicks }]) =>
        newChat?.environmentId === from.environmentId &&
        newChat.projectId === from.projectId &&
        !appAtomRegistry.get(creationStartedAtom(newChat))
          ? [{ key, newChat, picks: newChatPicks ?? { attachments: [] } }]
          : [],
    );
  // A send that fails puts its content back, so it moves only once settled.
  await Promise.all(readUnsent().map(({ newChat }) => newChatSent(newChat.threadId)));

  const sameMachine = to.environmentId === from.environmentId;
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(to.environmentId));
  const models = buildModelOptions(config, null, to.projectId);
  const unsent = readUnsent();
  Atom.batch(() => {
    for (const { key, newChat, picks } of unsent) {
      const moved = {
        ...newChat,
        ...to,
        // Another machine may lack the branch.
        baseBranch: sameMachine ? newChat.baseBranch : null,
        repositories: null,
      };
      if (sameMachine) {
        setNewChatTarget(moved, picks);
      } else {
        const { modelSelection, attachments, ...rest } = picks;
        const settings = {
          ...rest,
          ...(modelSelection && findModelOption(config, models, modelSelection)
            ? { modelSelection }
            : {}),
        };
        const movedKey = `${to.environmentId}:${newChat.threadId}`;
        moveComposerDraft(key, movedKey);
        moveDraftAttachments(key, movedKey, to.environmentId);
        moveReviewComments(newChat, moved);
        appAtomRegistry.set(composerSettingsAtom(moved), settings);
        setNewChatTarget(moved, { ...settings, attachments });
        forgetNewChatTarget(key);
      }
      if (appAtomRegistry.get(newChatDraftAtom)?.threadId === newChat.threadId) {
        appAtomRegistry.set(newChatDraftAtom, moved);
      }
    }
  });
}

/** Opens a draft: reuses the last project when `useLastProjectForNewThreads` is enabled. */
export function beginNewChat(): void {
  const preferences = readPreferences();
  const previous = appAtomRegistry.get(newChatDraftAtom);
  const remembered = preferences.lastThreadProject;
  const seed = !preferences.useLastProjectForNewThreads
    ? null
    : remembered !== null
      ? {
          environmentId: EnvironmentId.make(remembered.environmentId),
          projectId: ProjectId.make(remembered.projectId),
        }
      : previous;
  appAtomRegistry.set(newChatDraftAtom, {
    ...freshDraft(),
    ...readNewChatSeed({
      environmentId: seed?.environmentId ?? null,
      projectId: seed?.projectId ?? null,
    }),
  });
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
  appAtomRegistry.set(newChatDraftAtom, draft);
  return draft;
}

/** Opens a draft on one of a group's projects, for a thread that joins the group. */
export function beginNewChatInGroup(projectRef: ScopedProjectRef, group: ThreadGroup): void {
  appAtomRegistry.set(newChatDraftAtom, {
    ...freshDraft(),
    environmentId: projectRef.environmentId,
    projectId: projectRef.projectId,
    group,
  });
}

export function updateNewChat(patch: Partial<Omit<NewChatDraft, "threadId">>): void {
  const current = appAtomRegistry.get(newChatDraftAtom);
  if (current === null) return;
  // A pull request belongs to the project it was opened on.
  const sameProject =
    (patch.environmentId === undefined || patch.environmentId === current.environmentId) &&
    (patch.projectId === undefined || patch.projectId === current.projectId);
  const { pullRequestReference, ...next } = {
    ...current,
    ...(sameProject ? {} : { pullRequestReference: undefined }),
    ...patch,
  };
  // The saved draft's schema takes a missing key, not an undefined one.
  appAtomRegistry.set(newChatDraftAtom, {
    ...next,
    ...(pullRequestReference !== undefined ? { pullRequestReference } : {}),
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
 * the project's default, else the model last used for a new chat (`lastUsed`), else the provider
 * default. A default is swapped for the fallback while its limit is spent. The t3.json project
 * file's overrides are not read.
 */
export function defaultNewThreadModel(
  config: ServerConfig | null,
  project: EnvironmentProject | null,
  lastUsed: ModelSelection | null,
): ModelSelection | null {
  const settings = projectSettingsOf(config, project);
  const options = buildModelOptions(config, null, project?.id ?? null);
  const projectDefault = settings.defaultModelSelection ?? null;
  const usableDefault =
    projectDefault !== null && findModelOption(config, options, projectDefault) !== null
      ? projectDefault
      : null;
  const lastOption = findModelOption(config, options, lastUsed);
  const usableLast =
    lastUsed !== null &&
    lastOption !== null &&
    (!lastOption.isLegacy || lastOption.driver === "antigravity")
      ? normalizeSelectionOptions(lastUsed, lastOption.driver, lastOption.capabilities)
      : null;
  const defaultSelection =
    usableDefault ??
    options.find((option) => option.isDefault)?.selection ??
    options[0]?.selection ??
    null;
  return resolveNewThreadModelSelection({
    defaultSelection,
    explicitSelection: usableDefault === null ? usableLast : null,
    fallbackSelection: config?.settings.fallbackModelSelection ?? null,
    providers: config?.providers ?? [],
    now: Date.now(),
    ...(config ? { settings: config.settings } : {}),
    projectId: project?.id ?? null,
  }).selection;
}

/** Keeps a pick's options for its model and, in a new chat, the pick for the next new chat. */
export function rememberModelPick(threadId: ThreadId, pick: ModelSelection): void {
  void savePreferences({
    modelOptionMemory: rememberModelOptions(readPreferences().modelOptionMemory, pick),
    ...(appAtomRegistry.get(newChatDraftAtom)?.threadId === threadId
      ? { lastModelSelection: pick }
      : {}),
  });
}

export function defaultNewThreadRuntimeMode(
  config: ServerConfig | null,
  project: EnvironmentProject | null,
): RuntimeMode {
  return projectSettingsOf(config, project).defaultRuntimeMode;
}

/** Where a project's new thread runs unless the draft picks: its first may stay in a new folder. */
export const defaultWorkspaceModeAtom = Atom.family(
  ({ environmentId, projectId }: ScopedProjectRef) =>
    Atom.make((get) => {
      const config = get(serverEnvironment.configValueAtom(environmentId));
      const project = get(environmentProjects.projectAtom({ environmentId, projectId }));
      const projectSettings = resolveProjectSettings(
        config?.settings ?? DEFAULT_SERVER_SETTINGS,
        projectId,
        project,
        null,
      );
      const modeWhen = (projectHasThreads: boolean) =>
        resolveNewThreadEnvMode({
          projectId,
          projectSettings,
          workspaceRoot: project?.workspaceRoot ?? null,
          newProjectsRoot: config?.newProjectsRoot,
          projectHasThreads,
        });
      const first = modeWhen(false);
      const later = modeWhen(true);
      // Grouping every thread by project is only worth it when the answer depends on it.
      return first !== later && get(projectHasThreadsAtom({ environmentId, projectId }))
        ? later
        : first;
    }).pipe(Atom.withLabel(`nitro:default-workspace-mode:${environmentId}:${projectId}`)),
);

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
  /** Includes automatic choices even when the launch leaves them up to the server. */
  readonly selectedRepositories?: ReadonlyArray<string> | null;
}): Promise<
  | { readonly failure: string; readonly discardDraft?: boolean }
  | { readonly failure: null; readonly queued: boolean }
> {
  const { draft, text } = input;
  if (draft.environmentId === null || draft.projectId === null) {
    return { failure: mNow(msg("Choose a project first.")) };
  }
  const environmentId = draft.environmentId;
  // Read live: a `/captain` in this same send armed it after the last render.
  const current = appAtomRegistry.get(newChatDraftAtom);
  const captain = (current?.threadId === draft.threadId ? current : draft).captain === true;
  const project = appAtomRegistry.get(
    environmentProjects.projectAtom({ environmentId, projectId: draft.projectId }),
  );
  if (project === null) return { failure: mNow(msg("This project is not loaded yet.")) };
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  const settings = appAtomRegistry.get(
    composerSettingsAtom({ environmentId, threadId: draft.threadId }),
  );
  const lastModel = readPreferences().lastModelSelection;
  const modelSelection =
    settings.modelSelection ?? defaultNewThreadModel(config, project, lastModel);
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
    ? (draft.workspaceMode ??
      appAtomRegistry.get(defaultWorkspaceModeAtom({ environmentId, projectId: project.id })))
    : "local";
  const branch =
    workspaceMode === "worktree" ? (draft.baseBranch ?? input.currentBranch) : input.currentBranch;
  const projectSettings = projectSettingsOf(config, project);
  const startFromOrigin =
    input.isGitRepo !== false &&
    (draft.startFromOrigin ?? projectSettings.newWorktreesStartFromOrigin);
  // Enqueueing hands the attachments and context to the outbox and closes the composer.
  if (
    workspaceMode === "worktree" &&
    input.isGitRepo &&
    !draft.pullRequestReference &&
    branch !== null &&
    branch === projectSettings.defaultWorktreeBaseBranch &&
    readEnvironmentReady(environmentId)
  ) {
    const exists = await readRefExists(appAtomRegistry, vcsEnvironment.readRefs, {
      environmentId,
      cwd: project.workspaceRoot,
      name: branch,
      startFromOrigin,
      selectedRepositories:
        input.selectedRepositories ??
        draft.repositories ??
        (input.tracksGitRepositories ? null : []),
    });
    if (exists === false) return { failure: mNow(msg("Base branch unavailable")) };
  }
  // Context chips added to the draft, such as the pull request it starts from.
  const chips = takeReviewComments(
    { environmentId, threadId: draft.threadId },
    text,
    undefined,
    input.mentions?.records.length,
  );
  const records = [...(input.mentions?.records ?? []), ...(chips.context?.records ?? [])];
  const title = newChatTitle(text, input.attachments);
  const outcome = await enqueueNewChat({
    environmentId,
    threadId: draft.threadId,
    messageId: MessageId.make(randomUUID()),
    commandId: CommandId.make(randomUUID()),
    text: chips.text,
    ...(records.length > 0 ? { context: { version: 1 as const, records } } : {}),
    ...(workspaceMode === "worktree" && draft.pullRequestReference
      ? { pullRequestReference: draft.pullRequestReference }
      : {}),
    ...(draft.group ? { group: draft.group } : {}),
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
    ...(captain && config?.settings.captainsEnabled !== false ? { captain: true } : {}),
    createdAt: new Date().toISOString(),
  }).catch((error: unknown) => {
    chips.restore();
    throw error;
  });
  if (outcome === null) chips.restore();
  else chips.commit();
  if (outcome === null || outcome === "removed") {
    return {
      failure: mNow(msg("The task could not be saved to the outbox.")),
      discardDraft: outcome === "removed",
    };
  }
  if (!appAtomRegistry.get(unsentNewChatsReadyAtom)) void restoreUnsentNewChats();
  armLiveActivityForLocalWork({
    environmentId,
    threadTitle: title,
    projectTitle: project.title,
  });
  // The last pick can belong to another draft than the one sent.
  const picked = settings.modelSelection;
  if (picked && !(lastModel && modelSelectionsEqual(lastModel, picked))) {
    void savePreferences({ lastModelSelection: picked });
  }
  if (!isScratchProject(project, config?.scratchWorkspaceRoot)) {
    const last = readPreferences().lastThreadProject;
    if (last?.environmentId !== environmentId || last?.projectId !== project.id) {
      void savePreferences({ lastThreadProject: { environmentId, projectId: project.id } });
    }
  }
  return { failure: null, queued: outcome.queued };
}

/** Opens a chat the outbox has not sent as the new-chat draft; resolves what became of the chat. */
export async function editQueuedChat(chat: QueuedNewChat) {
  const release = chat.attempted ? null : holdQueuedChat(chat.messageId);
  if (release === null) return "sending";
  try {
    const outcome = await returnChatToDraft(chat, ThreadId.make(randomUUID()));
    if (typeof outcome === "string") return outcome;
    appAtomRegistry.set(newChatDraftAtom, outcome);
    return "unsent";
  } finally {
    release();
  }
}

/** Starts the next draft once the sent one has left the screen, so it never shows blank. */
export function resetNewChat(sent: NewChatDraft): void {
  forgetNewChatTarget(`${sent.environmentId}:${sent.threadId}`);
  // The outbox already holds the chat; a kill before the delayed save would bring the draft back.
  void flushComposerDrafts();
  // A draft opened since is the user's next thread; only the one sent is replaced.
  if (appAtomRegistry.get(newChatDraftAtom)?.threadId !== sent.threadId) return;
  appAtomRegistry.set(
    newChatDraftAtom,
    readPreferences().useLastProjectForNewThreads ? freshDraft(sent) : freshDraft(),
  );
}
