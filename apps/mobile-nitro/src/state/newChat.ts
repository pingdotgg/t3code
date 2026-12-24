import { balanceDraft, projectMachines } from "@t3tools/client-runtime/load-balancing";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { managedRuntimeModeDenial } from "@t3tools/client-runtime/contract-labels";
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import type { ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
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
  draftImportsPending,
  moveDraftAttachments,
  readDraftAttachments,
  restoreDraftAttachments,
} from "./composerAttachments.ts";
import {
  type ComposerDraft,
  composerDraftsAtom,
  forgetNewChatTarget,
  isEmptyComposerDraft,
  moveComposerDraft,
  readComposerDraft,
  waitForComposerDraftsLoaded,
} from "./composerDrafts.ts";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { readNewChatSeed, readProjectReady } from "./newThreadProject.ts";
import { projectGroupingAtom, readPreferences, savePreferences } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import { serverEnvironment } from "./server.ts";
import { takeReviewComments, waitForReviewCommentsLoaded } from "./reviewComments.ts";
import {
  enqueueNewChat,
  pendingTasksAtom as queuedTasksAtom,
  startThreadOutbox,
  threadPendingMessageAtom,
} from "./threadOutbox.ts";
import { composerSettingsAtom, environmentProjects, environmentThreadShells } from "./threads.ts";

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

/**
 * Takes what is in the composer along to another environment, before the draft moves there: text,
 * files and picks are kept by environment. A model that environment lacks stays behind.
 */
export function moveNewChatContent(
  threadId: ThreadId,
  from: EnvironmentId | null,
  to: EnvironmentId,
  projectId: ProjectId | null,
): void {
  if (from === null || from === to) return;
  const fromKey = `${from}:${threadId}`;
  const toKey = `${to}:${threadId}`;
  if (!isEmptyComposerDraft(readComposerDraft(fromKey))) moveComposerDraft(fromKey, toKey);
  moveDraftAttachments(fromKey, toKey, to);
  // The text took the old target along; the new-chat screen saves the new one once it has a project.
  forgetNewChatTarget(fromKey);
  forgetNewChatTarget(toKey);
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(to));
  const { modelSelection, ...picks } = appAtomRegistry.get(
    composerSettingsAtom({ environmentId: from, threadId }),
  );
  const modelMoves =
    modelSelection !== undefined &&
    findModelOption(config, buildModelOptions(config, null, projectId), modelSelection) !== null;
  const target = composerSettingsAtom({ environmentId: to, threadId });
  // A model picked there before stays, so moving on and back doesn't lose it.
  const kept = modelMoves ? modelSelection : appAtomRegistry.get(target).modelSelection;
  appAtomRegistry.set(target, kept === undefined ? picks : { ...picks, modelSelection: kept });
}

/** Points the draft at another project; its branch and repository picks belonged to the old one. */
export function selectNewChatProject(environmentId: EnvironmentId, projectId: ProjectId): void {
  const current = appAtomRegistry.get(newChatDraftAtom);
  if (current === null) beginNewChat();
  else moveNewChatContent(current.threadId, current.environmentId, environmentId, projectId);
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

/** Opens a draft on `target`, else on the last project if `useLastProjectForNewThreads` is on. */
export function beginNewChat(target?: Pick<EnvironmentProject, "environmentId" | "id">): void {
  if (target !== undefined) {
    appAtomRegistry.set(newChatDraftAtom, {
      ...freshDraft(),
      environmentId: target.environmentId,
      projectId: target.id,
    });
    return;
  }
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

const projectScope = (project: EnvironmentProject) => ({
  project,
  projects: appAtomRegistry.get(environmentProjects.projectsAtom),
  grouping: appAtomRegistry.get(projectGroupingAtom),
});

/** Whether a draft of `project` can pick its machine on its own: it is on, and there are several. */
export const offersAutoBalance = (project: EnvironmentProject): boolean =>
  readPreferences().loadBalancingEnabled && projectMachines(projectScope(project)).size > 1;

/** Files, mentions and a picked branch belong to the machine they were picked on. */
export function draftStaysOnMachine(threadId: ThreadId, project: EnvironmentProject): boolean {
  const draft = appAtomRegistry.get(newChatDraftAtom);
  const key = `${project.environmentId}:${threadId}`;
  return (
    draft?.threadId !== threadId ||
    draft.environmentId !== project.environmentId ||
    draft.projectId !== project.id ||
    draft.baseBranch !== null ||
    draft.repositories !== null ||
    draft.pullRequestReference !== undefined ||
    readDraftAttachments(key).length > 0 ||
    draftImportsPending(key) ||
    readComposerDraft(key).records.length > 0
  );
}

/** The less busy machine's checkout for a draft whose machine the app picks, or null to stay. */
export async function pickBalancedProject(
  threadId: ThreadId,
  project: EnvironmentProject,
): Promise<EnvironmentProject | null> {
  if (!readPreferences().loadBalancingEnabled || draftStaysOnMachine(threadId, project)) {
    return null;
  }
  const { environmentId } = project;
  const provider = (
    appAtomRegistry.get(composerSettingsAtom({ environmentId, threadId })).modelSelection ??
    defaultNewThreadModel(
      appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)),
      project,
    )
  )?.instanceId;
  const target = await balanceDraft({
    ...projectScope(project),
    draftId: threadId,
    registry: appAtomRegistry,
    server: serverEnvironment,
    weights: readPreferences().loadBalancingWeights,
    isReady: (candidate) => readProjectReady(candidate, provider) === true,
    now: Date.now,
  });
  return draftStaysOnMachine(threadId, project) ? null : target;
}

/** The model and permissions picked so far, for the same thread on another machine. */
export function copyNewChatSettings(threadId: ThreadId, from: EnvironmentId, to: EnvironmentId) {
  appAtomRegistry.set(
    composerSettingsAtom({ environmentId: to, threadId }),
    appAtomRegistry.get(composerSettingsAtom({ environmentId: from, threadId })),
  );
}

/** Moves an automatic draft to the project's least busy machine, with what was typed so far. */
export async function balanceNewChat(threadId: ThreadId, project: EnvironmentProject) {
  const target = await pickBalancedProject(threadId, project);
  if (target === null || sending.has(threadId)) return;
  const fromKey = `${project.environmentId}:${threadId}`;
  if (!isEmptyComposerDraft(readComposerDraft(fromKey))) {
    moveComposerDraft(fromKey, `${target.environmentId}:${threadId}`);
  }
  copyNewChatSettings(threadId, project.environmentId, target.environmentId);
  updateNewChat({ environmentId: target.environmentId, projectId: target.id, repositories: null });
}

export function updateNewChat(patch: Partial<Omit<NewChatDraft, "threadId">>): void {
  const current = appAtomRegistry.get(newChatDraftAtom);
  if (current === null) return;
  const { pullRequestReference, ...rest } = current;
  // A pull request belongs to the project it was opened on.
  const sameProject =
    (patch.environmentId === undefined || patch.environmentId === current.environmentId) &&
    (patch.projectId === undefined || patch.projectId === current.projectId);
  appAtomRegistry.set(newChatDraftAtom, {
    ...rest,
    ...(sameProject && pullRequestReference !== undefined ? { pullRequestReference } : {}),
    ...patch,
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
  const settings = appAtomRegistry.get(
    composerSettingsAtom({ environmentId, threadId: draft.threadId }),
  );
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
