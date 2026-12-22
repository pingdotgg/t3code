import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { resolveDraftSettings } from "@t3tools/client-runtime/draft-settings";
import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  type OrchestrationMessageContext,
  ProjectId,
  type ScopedThreadRef,
  type ServerConfig,
  ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { Atom } from "effect/reactivity";
import { isTriagePrompt, replaceTriagePlaybookLink } from "@t3tools/shared/triagePrompt";
import { msg } from "gt-i18n";

import { buildModelOptions, findModelOption } from "../features/modelPicker/modelOptions.ts";
import { armLiveActivityForLocalWork } from "../features/notifications/pushRegistration.ts";
import { globalVoiceSession } from "../features/voice/voiceSession.ts";
import { m as mNow } from "../i18n/messages.ts";
import { randomUUID } from "../platform/native.ts";
import {
  type DraftAttachment,
  draftAttachmentsAtom,
  draftImportsPending,
  readDraftAttachments,
  restoreDraftAttachments,
} from "./composerAttachments.ts";
import {
  type ComposerDraft,
  composerDraftsAtom,
  forgetNewChatTarget,
  isEmptyComposerDraft,
  readComposerDraft,
  setComposerDraftText,
  setNewChatTarget,
  waitForComposerDraftsLoaded,
} from "./composerDrafts.ts";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { moveThreadDraftContent } from "./moveThreadDraft.ts";
import { readPreferences, savePreferences } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import { serverEnvironment } from "./server.ts";
import {
  readPendingReviewComments,
  takeReviewComments,
  waitForReviewCommentsLoaded,
} from "./reviewComments.ts";
import {
  enqueueNewChat,
  pendingTasksAtom as queuedTasksAtom,
  startThreadOutbox,
  threadPendingMessageAtom,
} from "./threadOutbox.ts";
import {
  type ComposerSettings,
  composerSettingsAtom,
  environmentProjects,
  environmentThreadShells,
} from "./threads.ts";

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
  /** The new worktree's base branch; null takes the checkout's current branch. */
  readonly baseBranch: string | null;
  /** null follows the project's `newWorktreesStartFromOrigin`. */
  readonly startFromOrigin: boolean | null;
  /** Tracked repositories the new worktree takes, by path; null leaves the choice to the server. */
  readonly repositories: ReadonlyArray<string> | null;
  /** A pull request the thread starts from, in its own worktree at the PR's head. */
  readonly pullRequestReference?: string;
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
  if (appAtomRegistry.get(newChatDraftAtom) === null) beginNewChat();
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
      return [
        {
          key: `draft-task:${draftKey}`,
          draftKey,
          draft: newChat,
          environmentId: newChat.environmentId,
          projectId: newChat.projectId,
          branch: newChat.workspaceMode === "local" ? null : newChat.baseBranch,
          title: newChatTitle(text, attachments),
        },
      ];
    });
    return [...drafts.reverse(), ...get(queuedTasksAtom)];
  });
});

export type PendingTask = Atom.Type<ReturnType<typeof pendingTasksAtom>>[number];

/** Gives each unsent new chat back the model, permissions and files it was saved with. */
export async function restoreUnsentNewChats(): Promise<void> {
  const [outboxReady] = await Promise.all([
    startThreadOutbox(),
    waitForComposerDraftsLoaded(),
    waitForReviewCommentsLoaded(),
  ]);
  if (!outboxReady || appAtomRegistry.get(unsentNewChatsReadyAtom)) return;
  const drafts = appAtomRegistry.get(composerDraftsAtom);
  for (const [key, { newChat, newChatPicks, newChatFromCache }] of Object.entries(drafts)) {
    if (!newChatFromCache || !newChat) continue;
    if (appAtomRegistry.get(creationStartedAtom(newChat))) {
      forgetNewChatTarget(key);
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

/** Opens a draft: reuses the last project when `useLastProjectForNewThreads` is enabled. */
export function beginNewChat(): void {
  const preferences = readPreferences();
  if (!preferences.useLastProjectForNewThreads) {
    appAtomRegistry.set(newChatDraftAtom, freshDraft());
    return;
  }
  const previous = appAtomRegistry.get(newChatDraftAtom);
  const remembered = preferences.lastThreadProject;
  const seed =
    remembered !== null
      ? {
          environmentId: EnvironmentId.make(remembered.environmentId),
          projectId: ProjectId.make(remembered.projectId),
        }
      : previous !== null
        ? { environmentId: previous.environmentId, projectId: previous.projectId }
        : undefined;
  appAtomRegistry.set(newChatDraftAtom, {
    ...freshDraft(),
    ...(seed === undefined ? {} : seed),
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

function draftKeyHasContent(key: string, ref?: ScopedThreadRef): boolean {
  if (
    !isEmptyComposerDraft(readComposerDraft(key)) ||
    readDraftAttachments(key).length > 0 ||
    draftImportsPending(key)
  ) {
    return true;
  }
  if (ref !== undefined) return readPendingReviewComments(ref).length > 0;
  const sep = key.indexOf(":");
  if (sep <= 0) return false;
  return (
    readPendingReviewComments({
      environmentId: EnvironmentId.make(key.slice(0, sep)),
      threadId: ThreadId.make(key.slice(sep + 1)),
    }).length > 0
  );
}

/**
 * Where a new-chat draft's active text and files live. Prefer the shown environment when it holds
 * content (for example when `draft.environmentId` is disabled and the user typed on the fallback),
 * else fall back to `draft.environmentId` and any saved target for this thread.
 */
export function newChatSourceEnvironmentId(
  draft: NewChatDraft,
  shownEnvironmentId?: EnvironmentId | null,
): EnvironmentId | null {
  if (
    shownEnvironmentId !== undefined &&
    shownEnvironmentId !== null &&
    draftKeyHasContent(`${shownEnvironmentId}:${draft.threadId}`, {
      environmentId: shownEnvironmentId,
      threadId: draft.threadId,
    })
  ) {
    return shownEnvironmentId;
  }
  if (
    draft.environmentId !== null &&
    draftKeyHasContent(`${draft.environmentId}:${draft.threadId}`, {
      environmentId: draft.environmentId,
      threadId: draft.threadId,
    })
  ) {
    return draft.environmentId;
  }
  const suffix = `:${draft.threadId}`;
  for (const key of Object.keys(appAtomRegistry.get(composerDraftsAtom))) {
    if (!key.endsWith(suffix) || !draftKeyHasContent(key)) continue;
    const prefix = key.slice(0, -suffix.length);
    if (prefix !== "") return EnvironmentId.make(prefix);
  }
  if (draft.environmentId !== null) return draft.environmentId;
  for (const saved of Object.values(appAtomRegistry.get(composerDraftsAtom))) {
    if (saved.newChat?.threadId === draft.threadId) return saved.newChat.environmentId;
  }
  return shownEnvironmentId ?? null;
}

export function newChatHasContent(
  draft: NewChatDraft,
  targetEnvironmentId?: EnvironmentId,
): boolean {
  const sourceEnvironmentId = newChatSourceEnvironmentId(draft);
  if (
    sourceEnvironmentId !== null &&
    draftKeyHasContent(`${sourceEnvironmentId}:${draft.threadId}`, {
      environmentId: sourceEnvironmentId,
      threadId: draft.threadId,
    })
  ) {
    return true;
  }
  return (
    targetEnvironmentId !== undefined &&
    draftKeyHasContent(`${targetEnvironmentId}:${draft.threadId}`, {
      environmentId: targetEnvironmentId,
      threadId: draft.threadId,
    })
  );
}

/** A key saved from the draft is a file on its machine, so the draft stays there, as on web. */
function holdsSavedKey(key: string): boolean {
  return pastedSecretReferenceFiles(readComposerDraft(key).text).length > 0;
}

/**
 * Whether a move to `environmentId` takes a triage prompt off the machine that holds the playbook it
 * links, so the destination has to prepare its own.
 */
export function newChatMovesTriage(
  draft: NewChatDraft,
  shownEnvironmentId: EnvironmentId | null,
  environmentId: EnvironmentId,
): boolean {
  const source = newChatSourceEnvironmentId(draft, shownEnvironmentId);
  return (
    source !== null &&
    source !== environmentId &&
    !holdsSavedKey(`${source}:${draft.threadId}`) &&
    isTriagePrompt(readComposerDraft(`${source}:${draft.threadId}`).text)
  );
}

/** Updates the active new-chat draft; its unsent content follows it to another environment. */
export function updateNewChat(
  patch: Partial<Omit<NewChatDraft, "threadId">>,
  options?: {
    readonly fromEnvironmentId?: EnvironmentId | null;
    /** The prompt the destination prepared for a triage draft, see {@linkcode newChatMovesTriage}. */
    readonly triagePrompt?: string | null;
  },
): void {
  const current = appAtomRegistry.get(newChatDraftAtom);
  if (current === null) return;
  const { pullRequestReference, ...rest } = current;
  // A pull request belongs to the project it was opened on.
  const sameProject =
    (patch.environmentId === undefined || patch.environmentId === current.environmentId) &&
    (patch.projectId === undefined || patch.projectId === current.projectId);
  const next: NewChatDraft = {
    ...rest,
    ...(sameProject && pullRequestReference !== undefined ? { pullRequestReference } : {}),
    ...patch,
  };
  const switchingEnvironment = patch.environmentId !== undefined;
  const fromEnvironmentId = switchingEnvironment
    ? newChatSourceEnvironmentId(current, options?.fromEnvironmentId)
    : next.environmentId;
  const nextEnvironmentId = next.environmentId;
  const movedEnvironment =
    switchingEnvironment &&
    fromEnvironmentId !== null &&
    nextEnvironmentId !== null &&
    fromEnvironmentId !== nextEnvironmentId;

  Atom.batch(() => {
    const toKey = nextEnvironmentId === null ? null : `${nextEnvironmentId}:${next.threadId}`;
    // Never overwrite text or attachments already present on the destination key; leave the old
    // source draft untouched in Unsent instead.
    const shouldMoveContent =
      movedEnvironment &&
      toKey !== null &&
      !draftKeyHasContent(toKey) &&
      !holdsSavedKey(`${fromEnvironmentId}:${current.threadId}`);
    if (shouldMoveContent) {
      const fromRef: ScopedThreadRef = {
        environmentId: fromEnvironmentId,
        threadId: current.threadId,
      };
      const toRef: ScopedThreadRef = {
        environmentId: nextEnvironmentId,
        threadId: current.threadId,
      };
      const fromKey = `${fromEnvironmentId}:${current.threadId}`;
      globalVoiceSession.cancel(fromKey);
      // Drop the old target before moving attachments so clearing `fromKey` does not re-persist it.
      forgetNewChatTarget(fromKey);
      moveThreadDraftContent(fromRef, toRef, { keepPendingImports: true });
      if (options?.triagePrompt) {
        const { text } = readComposerDraft(toKey);
        setComposerDraftText(toKey, replaceTriagePlaybookLink(text, options.triagePrompt));
      }
      // Picks move as made; resolveNewChatSettings decides what each machine can use of them.
      const fromSettings = appAtomRegistry.get(composerSettingsAtom(fromRef));
      if (Object.keys(fromSettings).length > 0) {
        appAtomRegistry.set(composerSettingsAtom(fromRef), {});
        appAtomRegistry.set(composerSettingsAtom(toRef), fromSettings);
      }
    }

    appAtomRegistry.set(newChatDraftAtom, next);

    if (
      nextEnvironmentId !== null &&
      toKey !== null &&
      (movedEnvironment || current.projectId !== next.projectId)
    ) {
      if (appAtomRegistry.get(newChatReadyAtom(toKey)) && draftKeyHasContent(toKey)) {
        const targetAttachments = readDraftAttachments(toKey);
        const settings = appAtomRegistry.get(
          composerSettingsAtom({ environmentId: nextEnvironmentId, threadId: next.threadId }),
        );
        setNewChatTarget(
          { ...next, environmentId: nextEnvironmentId, projectId: next.projectId },
          { ...settings, attachments: targetAttachments },
        );
      }
    }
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

/** What a new chat in `project` shows and sends: the composer's picks where they can run, else defaults. */
export function resolveNewChatSettings(
  config: ServerConfig | null,
  project: EnvironmentProject | null,
  settings: ComposerSettings,
) {
  const { modelSelection, runtimeMode } = resolveDraftSettings({
    settings,
    config,
    projectId: project?.id ?? null,
    fallbackModelSelection: defaultNewThreadModel(config, project),
  });
  return {
    modelSelection,
    runtimeMode: runtimeMode ?? projectSettingsOf(config, project).defaultRuntimeMode,
  };
}

export function defaultWorkspaceMode(
  config: ServerConfig | null,
  project: EnvironmentProject | null,
): "local" | "worktree" {
  return projectSettingsOf(config, project).defaultThreadEnvMode === "worktree"
    ? "worktree"
    : "local";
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
  | { readonly failure: string; readonly discardDraft?: boolean }
  | { readonly failure: null; readonly queued: boolean }
> {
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
  const settingsAtom = composerSettingsAtom({ environmentId, threadId: draft.threadId });
  const settings = appAtomRegistry.get(settingsAtom);
  const { modelSelection, runtimeMode } = resolveNewChatSettings(config, project, settings);
  if (modelSelection === null) {
    return { failure: mNow(msg("No model is available on this environment.")) };
  }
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
  // The live thread reads these picks first, so one this machine could not run becomes what was sent.
  appAtomRegistry.update(settingsAtom, (latest) => ({
    ...latest,
    ...(settings.modelSelection && latest.modelSelection === settings.modelSelection
      ? { modelSelection }
      : {}),
    ...(settings.runtimeMode && latest.runtimeMode === settings.runtimeMode ? { runtimeMode } : {}),
  }));
  if (!appAtomRegistry.get(unsentNewChatsReadyAtom)) void restoreUnsentNewChats();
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
  return { failure: null, queued: outcome.queued };
}

/** Starts the next draft once the sent one has left the screen, so it never shows blank. */
export function resetNewChat(sent: NewChatDraft): void {
  forgetNewChatTarget(`${sent.environmentId}:${sent.threadId}`);
  // A draft opened since is the user's next thread; only the one sent is replaced.
  if (appAtomRegistry.get(newChatDraftAtom)?.threadId !== sent.threadId) return;
  appAtomRegistry.set(
    newChatDraftAtom,
    readPreferences().useLastProjectForNewThreads ? freshDraft(sent) : freshDraft(),
  );
}
