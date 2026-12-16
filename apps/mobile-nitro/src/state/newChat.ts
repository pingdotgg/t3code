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
  RuntimeMode,
  type ServerConfig,
  ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { buildModelOptions, findModelOption } from "../features/modelPicker/modelOptions.ts";
import { armLiveActivityForLocalWork } from "../features/notifications/pushRegistration.ts";
import { m as mNow } from "../i18n/messages.ts";
import { onAppStateChange } from "../platform/deviceSignals.ts";
import { randomUUID, t3Platform } from "../platform/native.ts";
import {
  type DraftAttachment,
  readDraftAttachments,
  restoreDraftAttachments,
  SavedDraftAttachment,
} from "./composerAttachments.ts";
import { readComposerDraft, waitForComposerDraftsLoaded } from "./composerDrafts.ts";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { readPreferences, savePreferences } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import { serverEnvironment } from "./server.ts";
import { takeReviewComments } from "./reviewComments.ts";
import { enqueueNewChat } from "./threadOutbox.ts";
import { composerSettingsAtom, environmentProjects } from "./threads.ts";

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
  readonly createdAt: string;
};

const freshDraft = (previous?: NewChatDraft): NewChatDraft => ({
  threadId: ThreadId.make(randomUUID()),
  environmentId: previous?.environmentId ?? null,
  projectId: previous?.projectId ?? null,
  workspaceMode: null,
  baseBranch: null,
  startFromOrigin: null,
  repositories: null,
  createdAt: new Date().toISOString(),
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

const SAVED_DRAFTS_FILE = "new-chat-drafts.json";
const SavedDraftsDocument = Schema.Struct({
  version: Schema.Literal(1),
  drafts: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      environmentId: Schema.NullOr(EnvironmentId),
      projectId: Schema.NullOr(ProjectId),
      workspaceMode: Schema.NullOr(Schema.Literals(["local", "worktree"])),
      baseBranch: Schema.NullOr(Schema.String),
      startFromOrigin: Schema.NullOr(Schema.Boolean),
      repositories: Schema.NullOr(Schema.Array(Schema.String)),
      pullRequestReference: Schema.optionalKey(Schema.String),
      createdAt: Schema.String,
      // The composer's attachments and settings, which live in memory by composer key.
      attachments: Schema.optionalKey(Schema.Array(SavedDraftAttachment)),
      modelSelection: Schema.optionalKey(ModelSelection),
      runtimeMode: Schema.optionalKey(RuntimeMode),
    }),
  ),
});
const decodeSavedDrafts = Schema.decodeUnknownOption(Schema.fromJsonString(SavedDraftsDocument));
const encodeSavedDrafts = Schema.encodeUnknownSync(Schema.fromJsonString(SavedDraftsDocument));

/**
 * Every new-chat draft by thread id, so one left unsent lists under Unsent (its text lives in the
 * composer drafts under its thread key) and survives a relaunch.
 */
export const savedNewChatDraftsAtom = Atom.make<Readonly<Record<string, NewChatDraft>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:new-chat-drafts"),
);

let loadingSavedDrafts: Promise<void> | undefined;
let savedDraftWrites: Promise<void> = Promise.resolve();

export function loadSavedNewChatDrafts(): Promise<void> {
  // The Unsent list reads each draft's text from the composer drafts.
  void waitForComposerDraftsLoaded();
  loadingSavedDrafts ??= Promise.resolve()
    .then(() => t3Platform().readCacheFile(SAVED_DRAFTS_FILE))
    .catch(() => undefined)
    .then((raw) => {
      const document = raw === undefined ? undefined : decodeSavedDrafts(raw);
      const saved = document?._tag === "Some" ? document.value.drafts : [];
      const current = appAtomRegistry.get(savedNewChatDraftsAtom);
      const restored: Record<string, NewChatDraft> = {};
      for (const { attachments, modelSelection, runtimeMode, ...draft } of saved) {
        // Drafts opened before the file was read win over what it holds.
        if (draft.threadId in current) continue;
        restored[draft.threadId] = draft;
        if (draft.environmentId === null) continue;
        const ref = { environmentId: draft.environmentId, threadId: draft.threadId };
        const key = `${draft.environmentId}:${draft.threadId}`;
        if (attachments !== undefined && readDraftAttachments(key).length === 0) {
          restoreDraftAttachments(key, draft.environmentId, attachments);
        }
        const settings = composerSettingsAtom(ref);
        if (Object.keys(appAtomRegistry.get(settings)).length === 0) {
          appAtomRegistry.set(settings, {
            ...(modelSelection === undefined ? {} : { modelSelection }),
            ...(runtimeMode === undefined ? {} : { runtimeMode }),
          });
        }
      }
      appAtomRegistry.set(savedNewChatDraftsAtom, { ...restored, ...current });
      // Attachment and model picks change without a draft write; save them before the app can be killed.
      onAppStateChange((appState) => {
        if (appState === "background") setSavedDrafts(appAtomRegistry.get(savedNewChatDraftsAtom));
      });
    });
  return loadingSavedDrafts;
}

export const newChatComposerKey = (draft: NewChatDraft) =>
  draft.environmentId === null ? null : `${draft.environmentId}:${draft.threadId}`;

function setSavedDrafts(drafts: Readonly<Record<string, NewChatDraft>>) {
  appAtomRegistry.set(savedNewChatDraftsAtom, drafts);
  savedDraftWrites = savedDraftWrites
    .then(() => Promise.all([loadSavedNewChatDrafts(), waitForComposerDraftsLoaded()]))
    .then(() => {
      const open = appAtomRegistry.get(newChatDraftAtom)?.threadId;
      const kept = Object.values(appAtomRegistry.get(savedNewChatDraftsAtom)).flatMap((draft) => {
        if (draft.environmentId === null) return draft.threadId === open ? [draft] : [];
        const key = `${draft.environmentId}:${draft.threadId}`;
        const attachments = readDraftAttachments(key);
        if (
          draft.threadId !== open &&
          readComposerDraft(key).text.trim() === "" &&
          attachments.length === 0
        ) {
          return [];
        }
        const { modelSelection, runtimeMode } = appAtomRegistry.get(
          composerSettingsAtom({ environmentId: draft.environmentId, threadId: draft.threadId }),
        );
        return [
          {
            ...draft,
            ...(attachments.length > 0 ? { attachments } : {}),
            ...(modelSelection === undefined ? {} : { modelSelection }),
            ...(runtimeMode === undefined ? {} : { runtimeMode }),
          },
        ];
      });
      return t3Platform().writeCacheFile(
        SAVED_DRAFTS_FILE,
        encodeSavedDrafts({ version: 1, drafts: kept }),
      );
    })
    // A failed write leaves the drafts in memory; the next change writes again.
    .catch(() => undefined);
}

function openDraft(draft: NewChatDraft) {
  appAtomRegistry.set(newChatDraftAtom, draft);
  setSavedDrafts({ ...appAtomRegistry.get(savedNewChatDraftsAtom), [draft.threadId]: draft });
}

/** Reopens a draft left unsent; false when it is gone. */
export function reopenNewChatDraft(threadId: ThreadId): boolean {
  const draft = appAtomRegistry.get(savedNewChatDraftsAtom)[threadId];
  if (draft === undefined) return false;
  appAtomRegistry.set(newChatDraftAtom, draft);
  return true;
}

/** Drops a draft once sent or discarded; an open one is replaced, so the screen never shows blank. */
export function forgetNewChatDraft(threadId: ThreadId): void {
  const { [threadId]: forgotten, ...rest } = appAtomRegistry.get(savedNewChatDraftsAtom);
  if (forgotten !== undefined) setSavedDrafts(rest);
  const open = appAtomRegistry.get(newChatDraftAtom);
  if (open?.threadId !== threadId) return;
  openDraft(readPreferences().useLastProjectForNewThreads ? freshDraft(open) : freshDraft());
}

/** Opens a draft: reuses the last project when `useLastProjectForNewThreads` is enabled. */
export function beginNewChat(): void {
  const preferences = readPreferences();
  if (!preferences.useLastProjectForNewThreads) {
    openDraft(freshDraft());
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
  openDraft({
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
  openDraft(draft);
  return draft;
}

export function updateNewChat(patch: Partial<Omit<NewChatDraft, "threadId">>): void {
  const current = appAtomRegistry.get(newChatDraftAtom);
  if (current === null) return;
  const { pullRequestReference, ...rest } = current;
  // A pull request belongs to the project it was opened on.
  const sameProject =
    (patch.environmentId === undefined || patch.environmentId === current.environmentId) &&
    (patch.projectId === undefined || patch.projectId === current.projectId);
  openDraft({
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
}): Promise<{ readonly failure: string } | { readonly failure: null; readonly queued: boolean }> {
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
  const chips = takeReviewComments({ environmentId, threadId: draft.threadId }, text);
  const records = [...(input.mentions?.records ?? []), ...(chips.context?.records ?? [])];
  const title = deriveThreadTitleSeed(
    {
      text,
      attachments: input.attachments.map((attachment) => ({
        type: attachment.kind === "image" ? "image" : "file",
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
      })),
    },
    mNow,
  );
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
  });
  if (outcome === null) {
    chips.restore();
    return { failure: mNow(msg("The task could not be saved to the outbox.")) };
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
  return { failure: null, queued: outcome.queued };
}

/** Starts the next draft once the sent one has left the screen, so it never shows blank. */
export function resetNewChat(sent: NewChatDraft): void {
  // A draft opened since is the user's next thread; only the one sent is replaced.
  forgetNewChatDraft(sent.threadId);
}
