import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { managedRuntimeModeDenial } from "@t3tools/client-runtime/contract-labels";
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  type ChatAttachment,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  MessageId,
  type ModelSelection,
  type ProjectId,
  type RuntimeMode,
  type ServerConfig,
  ThreadId,
} from "@t3tools/contracts";
import { restoreAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import { buildTemporaryWorktreeBranchName } from "@t3tools/shared/git";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { Atom } from "effect/reactivity";

import { buildModelOptions } from "../features/modelPicker/modelOptions.ts";
import { randomUUID, t3Platform } from "../platform/native.ts";
import { appAtomRegistry } from "./registry.ts";
import { serverEnvironment } from "./server.ts";
import { composerSettingsAtom, environmentProjects, threadEnvironment } from "./threads.ts";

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
};

const freshDraft = (previous?: NewChatDraft): NewChatDraft => ({
  threadId: ThreadId.make(randomUUID()),
  environmentId: previous?.environmentId ?? null,
  projectId: previous?.projectId ?? null,
  workspaceMode: null,
  baseBranch: null,
});

export const newChatDraftAtom = Atom.make<NewChatDraft | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:new-chat-draft"),
);

/** Opens a draft that starts where the last one did. */
export function beginNewChat(): void {
  appAtomRegistry.set(
    newChatDraftAtom,
    freshDraft(appAtomRegistry.get(newChatDraftAtom) ?? undefined),
  );
}

export function updateNewChat(patch: Partial<Omit<NewChatDraft, "threadId">>): void {
  const current = appAtomRegistry.get(newChatDraftAtom);
  if (current !== null) appAtomRegistry.set(newChatDraftAtom, { ...current, ...patch });
}

function projectSettingsOf(config: ServerConfig | null, project: EnvironmentProject | null) {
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
    projectDefault !== null &&
    options.some(
      (option) =>
        option.selection.instanceId === projectDefault.instanceId &&
        option.selection.model === projectDefault.model,
    )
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

const randomHex = (byteLength: number) =>
  Array.from(new Uint8Array(t3Platform().randomBytes(byteLength)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

/**
 * Creates the thread with its first message, as apps/mobile's outbox delivers a new task: one
 * `startTurn` whose bootstrap creates the thread and, for a new worktree, prepares it first.
 * Unlike apps/mobile it is not queued, so it needs the environment connected. Resolves an error
 * message, or null once the server has the thread.
 */
export async function startNewChat(input: {
  readonly draft: NewChatDraft;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly currentBranch: string | null;
  readonly isGitRepo: boolean;
}): Promise<string | null> {
  const { draft, text } = input;
  if (draft.environmentId === null || draft.projectId === null) return "Choose a project first.";
  const environmentId = draft.environmentId;
  const project = appAtomRegistry.get(
    environmentProjects.projectAtom({ environmentId, projectId: draft.projectId }),
  );
  if (project === null) return "This project is not loaded yet.";
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  const settings = appAtomRegistry.get(
    composerSettingsAtom({ environmentId, threadId: draft.threadId }),
  );
  const modelSelection = settings.modelSelection ?? defaultNewThreadModel(config, project);
  if (modelSelection === null) return "No model is available on this environment.";
  const runtimeMode =
    settings.runtimeMode !== undefined &&
    managedRuntimeModeDenial(config?.managedPolicy, settings.runtimeMode) === undefined
      ? settings.runtimeMode
      : defaultNewThreadRuntimeMode(config, project);
  const workspaceMode =
    draft.workspaceMode ?? (input.isGitRepo ? defaultWorkspaceMode(config, project) : "local");
  const isWorktree = workspaceMode === "worktree";
  const branch = isWorktree ? (draft.baseBranch ?? input.currentBranch) : input.currentBranch;
  const interactionMode = DEFAULT_PROVIDER_INTERACTION_MODE;
  const createdAt = new Date().toISOString();
  const title = deriveThreadTitleSeed({ text, attachments: input.attachments });
  const startFromOrigin = projectSettingsOf(config, project).newWorktreesStartFromOrigin;

  const result = await runAtomCommand(appAtomRegistry, threadEnvironment.startTurn, {
    environmentId,
    input: {
      commandId: CommandId.make(randomUUID()),
      creationSource: "mobile",
      threadId: draft.threadId,
      message: {
        messageId: MessageId.make(randomUUID()),
        role: "user",
        text: restoreAttachmentOnlyBootstrapPrompt(text, input.attachments.length > 0),
        attachments: input.attachments,
      },
      modelSelection,
      titleSeed: title,
      runtimeMode,
      interactionMode,
      bootstrap: {
        createThread: {
          projectId: project.id,
          title,
          modelSelection,
          runtimeMode,
          interactionMode,
          branch,
          worktreePath: null,
          createdAt,
        },
        ...(isWorktree
          ? {
              prepareWorktree: {
                projectCwd: project.workspaceRoot,
                baseBranch: branch ?? "HEAD",
                branch: buildTemporaryWorktreeBranchName(randomHex),
                ...(startFromOrigin ? { startFromOrigin: true } : {}),
              },
              runSetupScript: true,
            }
          : {}),
      },
      createdAt,
    },
  });
  if (result._tag === "Success") {
    appAtomRegistry.set(newChatDraftAtom, freshDraft(draft));
    return null;
  }
  return "The thread could not be started.";
}
