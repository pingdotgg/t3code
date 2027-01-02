import * as UiSchema from "effect/ui/UiSchema";
import type { ThreadLinkedPullRequest } from "@t3tools/contracts/threadPullRequest";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import {
  ChatAttachmentId,
  PastedTextAttachmentSource,
  SnapShotSource,
} from "@t3tools/contracts/chatAttachment";
import {
  CheckpointId,
  CheckpointScopeId,
  EnvironmentId,
  type MessageId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  isListedThreadLineage,
  OrchestrationV2MovedFrom,
  OrchestrationV2ThreadHandoff,
  OrchestrationV2UserInputQuestion,
  ThreadGroup,
} from "@t3tools/contracts/orchestrationV2";
import { ProjectScript } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ScopedProjectRef, type ScopedThreadRef } from "@t3tools/contracts/environment";
import { ThreadIssueLink } from "@t3tools/contracts/issue";
import { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { visibleModelsForProviderInstance } from "@t3tools/client-runtime/model-ordering";
import { contextCompactionLabel } from "@t3tools/client-runtime/work-log/presentation";
import { projectKey, threadKey } from "@t3tools/client-runtime/state/entities";
import {
  hiddenThreadKeys,
  NO_HIDDEN_THREADS,
} from "@t3tools/client-runtime/state/thread-tag-filter";
import { pendingSubagentRequestsByThread } from "@t3tools/client-runtime/state/threads";
import { hasUnseenPermissionDenial } from "@t3tools/client-runtime/state/thread-settled";
import { isBranchPullRequestLinkedElsewhere } from "@t3tools/client-runtime/thread-pull-requests";
import {
  backgroundWorkHoldsCompletion,
  backgroundWorkNeedsUserAction,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  threadAwaitsAdoption,
  threadCanMoveNow,
  threadCanStartHandoff,
} from "@t3tools/client-runtime/state/peerLinks";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { RepositoryIdentity } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { loneFileOperationPatch } from "./domain/patch.ts";
import { asText, storedMessages } from "./i18n/messages.ts";

/** Stands, in a linked-thread route, for the environment of the message a thread link was in. */
export const LINK_HERE = "here";

/** The URL of a thread, as apps/web's `/$environmentId/$threadId`. */
export const threadPath = (ref: ScopedThreadRef) => `/${ref.environmentId}/${ref.threadId}`;

// The dev replay provider, used where neither a thread, a project nor the catalog names one.
export const DEV_REPLAY_PROVIDER = ProviderInstanceId.make("devReplay");

export const ProviderModelOption = Schema.Struct({
  provider: ProviderInstanceId,
  providerLabel: Schema.String,
  model: Schema.String,
  modelLabel: Schema.String,
  /** Older models the picker folds behind "Show more". */
  isLegacy: Schema.optional(Schema.Boolean),
  /** A model Settings hides, listed only because the thread is on it. */
  isHidden: Schema.optional(Schema.Boolean),
});
export type ProviderModelOption = typeof ProviderModelOption.Type;

export const ProviderInfo = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: Schema.String,
  displayName: Schema.String,
  enabled: Schema.Boolean,
  status: Schema.String,
  modelCount: Schema.Number,
});
export type ProviderInfo = typeof ProviderInfo.Type;

export const ServerSummary = Schema.Struct({
  cwd: Schema.String,
  environmentId: EnvironmentId,
  environmentLabel: Schema.optional(Schema.String),
  providers: Schema.Array(ProviderInfo),
});
export type ServerSummary = typeof ServerSummary.Type;

export const ProjectScriptItem = Schema.Struct({
  id: ProjectScript.fields.id,
  name: Schema.String,
  command: Schema.String,
  previewUrl: Schema.optional(Schema.String),
});
export type ProjectScriptItem = typeof ProjectScriptItem.Type;

const ProjectIconSetting = Schema.Struct({
  kind: Schema.Literals(["lucide", "emoji", "monogram"]),
  value: Schema.String,
  color: Schema.optional(Schema.String),
});

export const ProjectItem = Schema.Struct({
  id: ProjectId,
  environmentId: EnvironmentId,
  environmentLabel: Schema.optional(Schema.NullOr(Schema.String)),
  title: Schema.String,
  hasCustomTitle: Schema.optional(Schema.Boolean),
  /** The project tracks folders, so a worktree thread may sit in a plain task folder. */
  tracksFolders: Schema.optional(Schema.Boolean),
  repoName: Schema.optional(Schema.NullOr(Schema.String)),
  /** The repository the server resolved; the sidebar groups clones on several machines by it. */
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  workspaceRoot: Schema.String,
  /** The icon file the project names, relative to its folder; absent finds one automatically. */
  faviconPath: Schema.optional(Schema.NullOr(Schema.String)),
  /** Null when the project names none; callers then take the first provider's first model. */
  defaultProvider: Schema.NullOr(ProviderInstanceId),
  defaultModel: Schema.NullOr(Schema.String),
  scripts: Schema.optional(Schema.Array(ProjectScriptItem)),
  pinned: Schema.optional(Schema.Boolean),
  archived: Schema.optional(Schema.Boolean),
  icon: Schema.optional(Schema.NullOr(ProjectIconSetting)),
  /** A sidebar group's representative: every project grouped under it, itself included. */
  groupMembers: Schema.optional(Schema.Array(ScopedProjectRef)),
  /** The other members whose icons stand in, in order, when the representative has none. */
  groupIconFallbacks: Schema.optional(
    Schema.Array(
      Schema.Struct({
        environmentId: EnvironmentId,
        id: ProjectId,
        workspaceRoot: Schema.String,
        faviconPath: Schema.optional(Schema.NullOr(Schema.String)),
        icon: Schema.optional(Schema.NullOr(ProjectIconSetting)),
      }),
    ),
  ),
  /**
   * The keys apps/web keeps this row's sidebar choices under: its group's (the filter), each
   * one a folder's open state may be under, and its members' manual-order keys.
   */
  layoutKeys: Schema.optional(
    Schema.Struct({
      project: Schema.String,
      expansion: Schema.Array(Schema.String),
      order: Schema.Array(Schema.String),
    }),
  ),
});
export type ProjectItem = typeof ProjectItem.Type;

export const ThreadItem = Schema.Struct({
  id: ThreadId,
  /** Its thread group, while its machine has Labs → Thread groups on. */
  group: Schema.optional(ThreadGroup),
  environmentId: EnvironmentId,
  environmentLabel: Schema.optional(Schema.NullOr(Schema.String)),
  projectId: ProjectId,
  title: Schema.String,
  status: Schema.String,
  provider: ProviderInstanceId,
  /** The provider instances the thread ran on before, for the hover card's "Handed off from". */
  providerInstanceHistory: Schema.optional(Schema.Array(ProviderInstanceId)),
  model: Schema.String,
  interactionMode: Schema.String,
  runtimeMode: Schema.String,
  branch: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
  latestMessagePreview: Schema.NullOr(Schema.String),
  hasPendingApproval: Schema.Boolean,
  lastError: Schema.NullOr(Schema.String),
  pinned: Schema.optional(Schema.Boolean),
  settled: Schema.optional(Schema.Boolean),
  settledAt: Schema.optional(Schema.NullOr(Schema.String)),
  snoozedUntil: Schema.optional(Schema.NullOr(Schema.String)),
  lastVisitedAt: Schema.optional(Schema.NullOr(Schema.String)),
  latestRunCompletedAt: Schema.optional(Schema.NullOr(Schema.String)),
  latestRunRequestedAt: Schema.optional(Schema.NullOr(Schema.String)),
  createdAt: Schema.optional(Schema.String),
  pinOrderKey: Schema.optional(Schema.NullOr(Schema.String)),
  activeOrderKey: Schema.optional(Schema.NullOr(Schema.String)),
  activeOrderAt: Schema.optional(Schema.NullOr(Schema.String)),
  unsettledAt: Schema.optional(Schema.NullOr(Schema.String)),
  snoozedAt: Schema.optional(Schema.NullOr(Schema.String)),
  autoSettleDisabled: Schema.optional(Schema.Boolean),
  worktreePath: Schema.optional(Schema.NullOr(Schema.String)),
  /** A move to another machine is under way, so the thread stays where it is meanwhile. */
  handoffActive: Schema.optional(Schema.Boolean),
  /** client-runtime threadCanMoveNow: the host would accept a move started now. */
  canMoveNow: Schema.optional(Schema.Boolean),
  /** The thread's move to a linked machine, for its composer's notice; absent without one. */
  handoff: Schema.optional(OrchestrationV2ThreadHandoff),
  /** The thread on a linked machine this one continues, if it was moved here. */
  movedFrom: Schema.optional(OrchestrationV2MovedFrom),
  /** A task a linked environment delegated here; it opens from under its parent there. */
  delegated: Schema.optional(Schema.Boolean),
  /** Its delegating thread moved away, so search finds it on its own (client-runtime's `parentMoved`). */
  parentMoved: Schema.optional(Schema.Boolean),
  /** client-runtime threadAwaitsAdoption: moved here over a limited link, not yet taken over. */
  awaitsAdoption: Schema.optional(Schema.Boolean),
  /** The latest run was a scheduled check that said nothing, so it never reads as unread. */
  latestRunQuiet: Schema.optional(Schema.Boolean),
  /** The latest run ended on tool calls the provider blocked. */
  latestRunPermissionDenied: Schema.optional(Schema.Boolean),
  latestUserMessageAt: Schema.optional(Schema.NullOr(Schema.String)),
  /** What the user wrote, not agents posting as the user; absent from older servers. */
  latestUserAuthoredMessageAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  pendingRequestKind: Schema.optional(Schema.NullOr(Schema.String)),
  /** The wait on the user asks no question: only the user can finish the work it waits on. */
  waitsOnUserAction: Schema.optional(Schema.Boolean),
  /** When the newest open question or wait on the user began, so it wakes a snooze once. */
  pendingUserInputAt: Schema.optional(Schema.NullOr(Schema.String)),
  /** What a subagent or side chat under this thread waits on the user for. */
  pendingSubagentRequest: Schema.optional(
    Schema.NullOr(Schema.Literals(["approval", "user_input"])),
  ),
  pendingGuestMessageCount: Schema.optional(Schema.Number),
  /** A side chat of it works while it has no state of its own; only list placement reads it. */
  hasWorkingSideChat: Schema.optional(Schema.Boolean),
  lastErrorClass: Schema.optional(Schema.NullOr(Schema.String)),
  titleRegenerating: Schema.optional(Schema.Boolean),
  goalActive: Schema.optional(Schema.Boolean),
  pullRequest: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        number: Schema.Number,
        url: Schema.String,
        /** Where the reference is read from, for its live summary; older rows lack them. */
        projectId: Schema.optional(ProjectId),
        repository: Schema.optional(Schema.String),
        /** The thread's own link, or the one found for its branch. */
        source: Schema.optional(Schema.Literals(["linked", "branch"])),
      }),
    ),
  ),
  pullRequests: Schema.optional(Schema.Array(ThreadPullRequestLink)),
  issues: Schema.optional(Schema.Array(ThreadIssueLink)),
  /** Subagents still running in the background, for the sidebar row's count. */
  runningSubagents: Schema.optional(Schema.Number),
  /** The linked environment whose agent started this thread, for the header's "From" badge. */
  linkOrigin: Schema.optional(Schema.NullOr(Schema.String)),
  /** The environment that delegated this thread, whose current name the "From" badge shows. */
  delegatedFromEnvironmentId: Schema.optional(EnvironmentId),
  /** The thread there that delegated it, whose tag filter it follows. */
  delegatedFromThreadId: Schema.optional(ThreadId),
  /** A side chat's parent: it shows as that thread's panel tab, not a sidebar row. */
  sideChatParentId: Schema.optional(ThreadId),
});
export type ThreadItem = typeof ThreadItem.Type;

export const threadRefOf = (thread: Pick<ThreadItem, "environmentId" | "id">): ScopedThreadRef => ({
  environmentId: thread.environmentId,
  threadId: thread.id,
});

export const projectRefOf = (
  project: Pick<ProjectItem, "environmentId" | "id">,
): ScopedProjectRef => ({ environmentId: project.environmentId, projectId: project.id });

export const sameThreadRef = (a: ScopedThreadRef | null, b: ScopedThreadRef | null) =>
  a !== null && b !== null && a.environmentId === b.environmentId && a.threadId === b.threadId;

export const sameProjectRef = (a: ScopedProjectRef | null, b: ScopedProjectRef | null) =>
  a !== null && b !== null && a.environmentId === b.environmentId && a.projectId === b.projectId;

export const VcsRefItem = Schema.Struct({
  name: Schema.String,
  current: Schema.Boolean,
  isRemote: Schema.Boolean,
});
export type VcsRefItem = typeof VcsRefItem.Type;

export const ProjectFileEntry = Schema.Struct({
  path: Schema.String,
  kind: Schema.String,
});
export type ProjectFileEntry = typeof ProjectFileEntry.Type;

export const UploadedAttachment = Schema.Struct({
  type: Schema.Literals(["image", "file"]),
  id: ChatAttachmentId,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  /** A desktop capture's window and contents on an image; a long paste's marker on a file. */
  source: Schema.optional(Schema.Union([SnapShotSource, PastedTextAttachmentSource])),
  /** apps/web's uploadEnvironmentId: the machine holding the upload; absent in older drafts. */
  environmentId: Schema.optional(EnvironmentId),
});
export type UploadedAttachment = typeof UploadedAttachment.Type;

export const HostDiagnostics = Schema.Struct({
  cpuUtilization: Schema.NullOr(Schema.Number),
  cpuCount: Schema.Number,
  availableMemoryBytes: Schema.Number,
  totalMemoryBytes: Schema.Number,
});
export type HostDiagnostics = typeof HostDiagnostics.Type;

export const UserInputOption = Schema.Struct({
  label: Schema.String,
  description: Schema.String,
  value: Schema.String,
  /** Markdown shown under the option, as apps/web's option preview. */
  preview: Schema.optional(Schema.String),
});
export type UserInputOption = typeof UserInputOption.Type;

export const UserInputQuestion = Schema.Struct({
  id: OrchestrationV2UserInputQuestion.fields.id,
  header: Schema.String,
  question: Schema.String,
  options: Schema.Array(UserInputOption),
  multiSelect: Schema.Boolean,
  allowCustomAnswer: Schema.Boolean,
  /** An answer the provider proposes, which the prompt starts with and sends as typed. */
  initialAnswer: Schema.optional(Schema.String),
  required: Schema.optional(Schema.Boolean),
  /** The fewest options a non-empty multi-select answer may check. */
  minSelections: Schema.optional(Schema.Number),
  /** The most options a multi-select answer may check. */
  maxSelections: Schema.optional(Schema.Number),
});
export type UserInputQuestion = typeof UserInputQuestion.Type;

export const userInputQuestionOf = (q: OrchestrationV2UserInputQuestion): UserInputQuestion => ({
  id: q.id,
  header: q.header,
  question: q.question,
  options: q.options.map((option) => ({
    label: option.label,
    description: option.description,
    value: option.value ?? option.label,
    ...(option.preview === undefined ? {} : { preview: option.preview }),
  })),
  multiSelect: q.multiSelect ?? false,
  allowCustomAnswer: q.allowCustomAnswer ?? true,
  ...(q.initialAnswer === undefined ? {} : { initialAnswer: q.initialAnswer }),
  ...(q.required === undefined ? {} : { required: q.required }),
  ...(q.minSelections === undefined ? {} : { minSelections: q.minSelections }),
  ...(q.maxSelections === undefined ? {} : { maxSelections: q.maxSelections }),
});

/** An agent question waiting for its answer, which the composer asks. */
export const PendingQuestion = Schema.Struct({
  requestId: RuntimeRequestId,
  questions: Schema.Array(UserInputQuestion),
  /** apps/web: only a message-mode request can be dismissed without an answer. */
  dismissible: Schema.Boolean,
  /** False once the provider that asked can no longer take the answer. */
  canRespond: Schema.Boolean,
  /** The answer goes as a message, which starts a turn when the thread is idle. */
  answersByMessage: Schema.optionalKey(Schema.Boolean),
});
export type PendingQuestion = typeof PendingQuestion.Type;

/** Answers by question id: a choice or typed text, or a multi-select's choices. */
export const QuestionAnswers = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Array(Schema.String)]),
);
export type QuestionAnswers = typeof QuestionAnswers.Type;

/** Files given with the answers, by question id. */
export const QuestionAttachments = Schema.Record(Schema.String, Schema.Array(UploadedAttachment));
export type QuestionAttachments = typeof QuestionAttachments.Type;

export const TimelineItem = UiSchema.TaggedEnum({
  UserMessage: {
    id: TurnItemId,
    text: Schema.String,
    createdAt: Schema.String,
  },
  AssistantMessage: {
    id: TurnItemId,
    text: Schema.String,
    streaming: Schema.Boolean,
    createdAt: Schema.String,
  },
  Reasoning: {
    id: TurnItemId,
    text: Schema.String,
    streaming: Schema.Boolean,
  },
  ProposedPlan: {
    id: TurnItemId,
    markdown: Schema.String,
    streaming: Schema.Boolean,
  },
  CommandExecution: {
    id: TurnItemId,
    input: Schema.String,
    output: Schema.String,
    exitCode: Schema.NullOr(Schema.Number),
    status: Schema.String,
  },
  FileChange: {
    id: TurnItemId,
    fileName: Schema.String,
    additions: Schema.Number,
    deletions: Schema.Number,
    diffStr: Schema.String,
    oldStr: Schema.String,
    newStr: Schema.String,
    status: Schema.String,
  },
  ApprovalRequest: {
    id: TurnItemId,
    requestId: RuntimeRequestId,
    requestKind: Schema.String,
    prompt: Schema.String,
    reason: Schema.String,
    status: Schema.String,
  },
  UserInputRequest: {
    id: TurnItemId,
    requestId: RuntimeRequestId,
    questions: Schema.Array(UserInputQuestion),
    status: Schema.String,
  },
  TodoList: {
    id: TurnItemId,
    explanation: Schema.String,
    steps: Schema.Array(
      Schema.Struct({
        step: Schema.String,
        status: Schema.String,
      }),
    ),
  },
  Checkpoint: {
    id: TurnItemId,
    checkpointId: CheckpointId,
    scopeId: CheckpointScopeId,
    fileCount: Schema.Number,
  },
  ErrorItem: {
    id: TurnItemId,
    message: Schema.String,
  },
  SystemNotice: {
    id: TurnItemId,
    message: Schema.String,
  },
});
export type TimelineItem = typeof TimelineItem.Type;

export const OlderSettledCut = Schema.Struct({
  before: Schema.String,
  count: Schema.Number,
  /** The count by project (`projectKey`), for a sidebar scoped to some projects. */
  byProject: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
  /**
   * Tasks linked environments delegated here, settled below the cut, which the shell counts apart
   * by the environment that delegated them (`projectKey` keys). The counts above leave them out.
   */
  delegatedCounts: Schema.optional(
    Schema.Array(
      Schema.Struct({ environmentId: EnvironmentId, project: Schema.String, count: Schema.Number }),
    ),
  ),
  /** The delegating environments whose tasks `count` and `byProject` include, and pages list. */
  delegatedFrom: Schema.optional(Schema.Array(EnvironmentId)),
});
export type OlderSettledCut = typeof OlderSettledCut.Type;

export const ShellState = Schema.Struct({
  projects: Schema.Array(ProjectItem),
  threads: Schema.Array(ThreadItem),
  archivedThreads: Schema.optional(Schema.Array(ThreadItem)),
  /** Active side chats, subagents and workflow steps, which lists leave out; link pickers offer them. */
  unlistedThreads: Schema.optional(Schema.Array(ThreadItem)),
  /** The settled threads a shell sent with `omitOlderSettled` left out: the cut and their count. */
  olderSettled: Schema.optional(Schema.NullOr(OlderSettledCut)),
  /** What the environment's tag filter hides, which the lists above leave out; absent while it is off. */
  hiddenThreadIds: Schema.optional(Schema.ReadonlySet(ThreadId)),
  /** The event sequence the shell has applied through, which a project removal sends back. */
  snapshotSequence: Schema.optional(Schema.Number),
});
export type ShellState = typeof ShellState.Type;

/**
 * apps/web's hiddenThreadKeysAtom across every shell, with the live thread keys an unlisted or
 * linked thread is judged by, by client-runtime's `threadKey`; absent while no environment hides
 * tags.
 */
export const TagFilter = Schema.Struct({
  hidden: Schema.ReadonlySet(Schema.String),
  live: Schema.ReadonlySet(Schema.String),
});
export type TagFilter = typeof TagFilter.Type;

/**
 * client-runtime's visibleLinkedThreads for one row: a loaded thread shows unless hidden; while
 * any environment hides tags, one the shells do not hold stays out.
 */
export const tagFilterShowsLinked = (filter: TagFilter | null, ref: ScopedThreadRef) =>
  filter === null || (filter.live.has(threadKey(ref)) && !filter.hidden.has(threadKey(ref)));

export const ThreadDetail = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  status: Schema.String,
  provider: ProviderInstanceId,
  model: Schema.String,
  /** The thread's saved provider options, such as its reasoning effort. */
  modelOptions: Schema.optional(
    Schema.Array(
      Schema.Struct({ id: Schema.String, value: Schema.Union([Schema.String, Schema.Boolean]) }),
    ),
  ),
  interactionMode: Schema.String,
  runtimeMode: Schema.String,
  branch: Schema.NullOr(Schema.String),
  items: Schema.Array(TimelineItem),
});
export type ThreadDetail = typeof ThreadDetail.Type;

const formatIso = (value: DateTime.Utc | string | null | undefined): string => {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  return DateTime.formatIso(value);
};

/**
 * The picker's models, as apps/web getAppModelOptionsForInstance: each enabled provider's models
 * in the order Settings gives them, less the ones hidden there. `kept` stays listed though hidden:
 * a started thread keeps a model the user hid after picking it.
 */
export function extractModelOptions(
  config: ServerConfig,
  kept?: { readonly provider: ProviderInstanceId; readonly model: string },
): ReadonlyArray<ProviderModelOption> {
  const options: Array<ProviderModelOption> = [];
  for (const provider of config.providers) {
    if (!provider.enabled) continue;
    // It marks the kept model Settings hides with `isHidden`.
    const models = visibleModelsForProviderInstance<
      (typeof provider.models)[number] & { readonly isHidden?: boolean }
    >(
      provider.models,
      config.settings.providerModelPreferences?.[provider.instanceId],
      kept?.provider === provider.instanceId ? kept.model : null,
    );
    for (const model of models) {
      options.push({
        provider: provider.instanceId,
        providerLabel: provider.displayName ?? provider.driver,
        model: model.slug,
        modelLabel: model.name,
        ...(model.isLegacy ? { isLegacy: true } : {}),
        ...(model.isHidden ? { isHidden: true } : {}),
      });
    }
  }
  return options;
}

const keptOptionsCache = new WeakMap<
  ReadonlyArray<ProviderModelOption>,
  { readonly key: string; readonly options: ReadonlyArray<ProviderModelOption> }
>();

/**
 * apps/web's keepHiddenSelection: `options` with a started thread's model listed even when
 * Settings hides it, so hiding a model never changes a thread already on it.
 */
export function withKeptHiddenModel(
  options: ReadonlyArray<ProviderModelOption>,
  config: ServerConfig | null,
  kept: { readonly provider: ProviderInstanceId; readonly model: string },
): ReadonlyArray<ProviderModelOption> {
  if (
    config === null ||
    options.some((option) => option.provider === kept.provider && option.model === kept.model) ||
    config.settings.providerModelPreferences?.[kept.provider]?.hiddenModels.includes(kept.model) !==
      true
  ) {
    return options;
  }
  const key = `${kept.provider}::${kept.model}`;
  const cached = keptOptionsCache.get(options);
  if (cached?.key === key) return cached.options;
  const withKept = extractModelOptions(config, kept);
  keptOptionsCache.set(options, { key, options: withKept });
  return withKept;
}

const modelNamesByConfig = new WeakMap<ServerConfig, Readonly<Record<string, string>>>();
const NO_MODEL_NAMES: Readonly<Record<string, string>> = {};

/**
 * Each model slug's display name across the environment's providers, enabled or not, so a thread
 * timeline names models an older turn used. One record per config, so props keep their identity.
 */
export function modelNamesOf(config: ServerConfig | null): Readonly<Record<string, string>> {
  if (config === null) return NO_MODEL_NAMES;
  const cached = modelNamesByConfig.get(config);
  if (cached !== undefined) return cached;
  const names: Record<string, string> = {};
  for (const provider of config.providers) {
    for (const model of provider.models) names[model.slug] ??= model.name;
  }
  modelNamesByConfig.set(config, names);
  return names;
}

const instancesByConfig = new WeakMap<
  ServerConfig,
  Readonly<Record<string, { readonly driver: string; readonly displayName: string }>>
>();

/** The environment's provider instances by id, as a handoff divider names its endpoints. */
export function providerInstancesOf(
  config: ServerConfig | null,
): Readonly<Record<string, { readonly driver: string; readonly displayName: string }>> {
  if (config === null) return {};
  const cached = instancesByConfig.get(config);
  if (cached !== undefined) return cached;
  const instances = Object.fromEntries(
    config.providers.map((provider) => [
      provider.instanceId,
      { driver: provider.driver, displayName: provider.displayName ?? provider.driver },
    ]),
  );
  instancesByConfig.set(config, instances);
  return instances;
}

export function extractServerSummary(config: ServerConfig): ServerSummary {
  return {
    cwd: config.cwd,
    environmentId: config.environment.environmentId,
    environmentLabel: config.environment.label,
    providers: config.providers.map((provider) => ({
      instanceId: provider.instanceId,
      driver: provider.driver,
      displayName: provider.displayName ?? provider.driver,
      enabled: provider.enabled,
      status: provider.status,
      modelCount: provider.models.length,
    })),
  };
}

const shellPullRequest = (
  linked: ThreadLinkedPullRequest | null | undefined,
  branch: ThreadLinkedPullRequest | null | undefined,
) => {
  const pr = linked ?? branch;
  return pr == null
    ? null
    : {
        number: pr.number,
        url: pr.url,
        projectId: pr.projectId,
        repository: pr.repository,
        source: linked == null ? ("branch" as const) : ("linked" as const),
      };
};

type ShellProject = OrchestrationV2ShellSnapshot["projects"][number];
type ShellThread = OrchestrationV2ShellSnapshot["threads"][number];

const projectShellProject = (environmentId: EnvironmentId, project: ShellProject): ProjectItem => ({
  id: project.id,
  environmentId,
  title: project.title,
  ...(project.hasCustomTitle === undefined ? {} : { hasCustomTitle: project.hasCustomTitle }),
  repoName: project.repositoryIdentity?.displayName ?? null,
  ...((project.trackedFolders?.length ?? 0) > 0 ? { tracksFolders: true } : {}),
  repositoryIdentity: project.repositoryIdentity ?? null,
  workspaceRoot: project.workspaceRoot,
  ...(project.faviconPath ? { faviconPath: project.faviconPath } : {}),
  defaultProvider: project.defaultModelSelection?.instanceId ?? null,
  defaultModel: project.defaultModelSelection?.model ?? null,
  scripts: project.scripts.map((s) => ({
    id: s.id,
    name: s.name,
    command: s.command,
    ...(s.previewUrl ? { previewUrl: s.previewUrl } : {}),
  })),
  pinned: project.pinnedAt != null,
  archived: project.archivedAt != null,
  icon:
    project.projectIcon == null
      ? null
      : project.projectIcon.kind === "lucide"
        ? { kind: "lucide", value: project.projectIcon.name, color: project.projectIcon.color }
        : project.projectIcon.kind === "emoji"
          ? { kind: "emoji", value: project.projectIcon.emoji }
          : {
              kind: "monogram",
              value: project.projectIcon.text,
              color: project.projectIcon.color,
            },
});

const projectShellThread = (environmentId: EnvironmentId, thread: ShellThread): ThreadItem => ({
  id: thread.id,
  ...(thread.group ? { group: thread.group } : {}),
  ...(thread.lineage.sideChat === true && thread.lineage.parentThreadId !== null
    ? { sideChatParentId: thread.lineage.parentThreadId }
    : {}),
  environmentId,
  projectId: thread.projectId,
  title: thread.title,
  status: shellStatus(thread),
  provider: thread.modelSelection.instanceId,
  model: thread.modelSelection.model,
  interactionMode: thread.interactionMode,
  runtimeMode: thread.runtimeMode,
  branch: thread.branch,
  updatedAt: formatIso(thread.updatedAt),
  latestMessagePreview: thread.latestVisibleMessage?.text ?? null,
  // A wait only the user can finish counts as a question, as apps/web's: it has no card.
  hasPendingApproval:
    thread.pendingRuntimeRequest !== null ||
    backgroundWorkNeedsUserAction(thread.pendingBackgroundTasks ?? []),
  lastError: thread.lastError ?? null,
  pinned: thread.pinnedAt != null,
  settled: thread.settledOverride === "settled",
  settledAt: thread.settledAt != null ? formatIso(thread.settledAt) : null,
  snoozedUntil: thread.snoozedUntil != null ? formatIso(thread.snoozedUntil) : null,
  lastVisitedAt: thread.lastVisitedAt != null ? formatIso(thread.lastVisitedAt) : null,
  latestRunCompletedAt:
    thread.latestRunCompletedAt != null ? formatIso(thread.latestRunCompletedAt) : null,
  latestRunRequestedAt:
    thread.latestRunRequestedAt != null ? formatIso(thread.latestRunRequestedAt) : null,
  createdAt: formatIso(thread.createdAt),
  pinOrderKey: thread.pinOrderKey ?? null,
  activeOrderKey: thread.activeOrderKey ?? null,
  activeOrderAt: thread.activeOrderAt != null ? formatIso(thread.activeOrderAt) : null,
  unsettledAt: thread.unsettledAt != null ? formatIso(thread.unsettledAt) : null,
  snoozedAt: thread.snoozedAt != null ? formatIso(thread.snoozedAt) : null,
  autoSettleDisabled: thread.autoSettleDisabledAt != null,
  worktreePath: thread.worktreePath,
  ...(threadCanStartHandoff(thread.handoff) ? {} : { handoffActive: true }),
  ...(shellThreadCanMoveNow(thread) ? { canMoveNow: true } : {}),
  ...(thread.handoff === undefined ? {} : { handoff: thread.handoff }),
  ...(thread.movedFrom === undefined ? {} : { movedFrom: thread.movedFrom }),
  ...(thread.delegatedFrom == null
    ? {}
    : {
        delegated: true,
        delegatedFromEnvironmentId: thread.delegatedFrom.environmentId,
        delegatedFromThreadId: thread.delegatedFrom.threadId,
      }),
  ...(threadAwaitsAdoption(thread) ? { awaitsAdoption: true } : {}),
  ...(thread.latestRunQuiet === true ? { latestRunQuiet: true } : {}),
  ...(thread.latestRunPermissionDenied === true ? { latestRunPermissionDenied: true } : {}),
  latestUserMessageAt:
    thread.latestUserMessageAt != null ? formatIso(thread.latestUserMessageAt) : null,
  ...(thread.latestUserAuthoredMessageAt === undefined
    ? {}
    : {
        latestUserAuthoredMessageAt:
          thread.latestUserAuthoredMessageAt === null
            ? null
            : formatIso(thread.latestUserAuthoredMessageAt),
      }),
  pendingRequestKind:
    thread.pendingRuntimeRequest?.kind ??
    (backgroundWorkNeedsUserAction(thread.pendingBackgroundTasks ?? []) ? "user_input" : null),
  ...(thread.pendingRuntimeRequest?.kind !== "user_input" &&
  backgroundWorkNeedsUserAction(thread.pendingBackgroundTasks ?? [])
    ? { waitsOnUserAction: true }
    : {}),
  pendingUserInputAt: pendingUserInputAt(thread),
  pendingGuestMessageCount: thread.pendingGuestMessageCount ?? 0,
  lastErrorClass: thread.lastErrorClass ?? null,
  titleRegenerating: thread.titleRegeneration != null,
  goalActive: thread.goal != null,
  pullRequest: shellPullRequest(thread.linkedPullRequest, thread.branchPullRequest),
  ...((thread.providerInstanceHistory?.length ?? 0) > 0
    ? { providerInstanceHistory: thread.providerInstanceHistory }
    : {}),
  pullRequests: thread.pullRequests ?? [],
  issues: thread.issues ?? [],
  // The server's count covers subagents a Working thread runs, which pending tasks leave out.
  runningSubagents:
    thread.runningSubagentCount ??
    (thread.pendingBackgroundTasks ?? []).filter((task) => task.kind === "subagent").length,
  linkOrigin: thread.linkOrigin?.label ?? null,
});

/**
 * apps/web's shellRuntime and list status: a run parked on awaited background work, or one
 * blocked on another thread, is waiting rather than done or working.
 */
/** client-runtime threadCanMoveNow, read from the wire shell; only the run status is consulted. */
const shellThreadCanMoveNow = (thread: ShellThread) =>
  threadCanMoveNow({
    archivedAt: thread.archivedAt === null ? null : formatIso(thread.archivedAt),
    handoff: thread.handoff ?? null,
    pendingBackgroundTasks: thread.pendingBackgroundTasks ?? [],
    source: thread,
    runtime: {
      status: thread.status,
      activeRunId: null,
      providerInstanceId: thread.modelSelection.instanceId,
      providerName: null,
      lastError: null,
      updatedAt: "",
    },
  });

const shellStatus = (thread: ShellThread): string => {
  if (
    backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []) &&
    // These need the user now, whatever still runs.
    thread.status !== "failed" &&
    !hasUnseenPermissionDenial({
      source: thread,
      latestRun: {
        completedAt:
          thread.latestRunCompletedAt != null ? formatIso(thread.latestRunCompletedAt) : null,
      },
      lastVisitedAt: thread.lastVisitedAt != null ? formatIso(thread.lastVisitedAt) : null,
    })
  )
    return "waiting";
  return thread.status === "running" && thread.blockedOnThreadWait === true
    ? "waiting"
    : thread.status;
};

/** apps/web's presentThreadShell: the newest of an open question and every marked wait. */
const pendingUserInputAt = (thread: ShellThread) =>
  (thread.pendingBackgroundTasks ?? []).reduce<string | null>(
    (newest, task) =>
      task.needsUserAction === true &&
      task.needsUserActionAt !== undefined &&
      (newest === null || task.needsUserActionAt > newest)
        ? task.needsUserActionAt
        : newest,
    thread.pendingRuntimeRequest?.kind === "user_input"
      ? formatIso(thread.pendingRuntimeRequest.createdAt)
      : null,
  );

/**
 * client-runtime's isThreadWorking, read from a shell row: a request waiting on someone moves the
 * thread out of Working, and a working side chat holds a parent that has no state of its own.
 */
export function threadItemIsWorking(
  thread: Pick<
    ThreadItem,
    | "status"
    | "hasPendingApproval"
    | "pendingSubagentRequest"
    | "pendingGuestMessageCount"
    | "hasWorkingSideChat"
  >,
): boolean {
  if (thread.hasPendingApproval || thread.pendingSubagentRequest != null) return false;
  if ((thread.pendingGuestMessageCount ?? 0) > 0) return false;
  return thread.hasWorkingSideChat === true || WORKING_STATUSES.has(thread.status);
}

const WORKING_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

/** Parents with a side chat that would sit in Working if it had a row of its own. */
const workingSideChatParents = (unlisted: ReadonlyArray<ThreadItem>): ReadonlySet<ThreadId> =>
  new Set(
    unlisted.flatMap((thread) =>
      thread.sideChatParentId !== undefined && threadItemIsWorking(thread)
        ? [thread.sideChatParentId]
        : [],
    ),
  );

/**
 * client-runtime's shell lists: the thread's own run, background wait, failure or unseen block
 * outranks work in its side chats, and so does a plan waiting for the user.
 */
const hasOwnState = (thread: ShellThread) =>
  WORKING_STATUSES.has(shellStatus(thread)) ||
  thread.status === "failed" ||
  (thread.interactionMode === "plan" && thread.hasActionableProposedPlan === true) ||
  hasUnseenPermissionDenial({
    source: thread,
    latestRun: {
      completedAt:
        thread.latestRunCompletedAt != null ? formatIso(thread.latestRunCompletedAt) : null,
    },
    lastVisitedAt: thread.lastVisitedAt != null ? formatIso(thread.lastVisitedAt) : null,
  });

const byNewest = (a: ThreadItem, b: ThreadItem) => b.updatedAt.localeCompare(a.updatedAt);

/**
 * Projects shells for the sidebar, reusing the row of every project and thread whose source
 * object is unchanged: client-runtime keeps unchanged rows' identity across shell pushes.
 */
const ungroupedThreads = new WeakMap<ShellThread, ShellThread>();

/**
 * client-runtime's environmentThreadsAtom: while a machine has Thread groups off, its threads
 * read as having no group. One copy for each thread, so rows keep their identity.
 */
export function withoutThreadGroups(
  snapshot: OrchestrationV2ShellSnapshot,
): OrchestrationV2ShellSnapshot {
  if (!snapshot.threads.some((thread) => thread.group)) return snapshot;
  return {
    ...snapshot,
    threads: snapshot.threads.map((thread) => {
      if (!thread.group) return thread;
      let copy = ungroupedThreads.get(thread);
      if (!copy) ungroupedThreads.set(thread, (copy = { ...thread, group: null }));
      return copy;
    }),
  };
}

/**
 * client-runtime's hiddenThreadTagsAtom: the tags the server's settings hide, or null while the
 * filter is off. Entries are trimmed, so a hand-edited " private" still matches.
 */
export function hiddenThreadTags(settings: {
  readonly hideTaggedThreads: boolean;
  readonly hiddenThreadTags: ReadonlyArray<string>;
}): ReadonlyArray<string> | null {
  if (!settings.hideTaggedThreads) return null;
  const tags = settings.hiddenThreadTags.map((tag) => tag.trim()).filter((tag) => tag !== "");
  return tags.length > 0 ? tags : null;
}

/**
 * client-runtime's hiddenThreadKeysAtom for one environment, archived threads included. A task
 * delegated from another environment follows a parent only the merged shells can see, so it
 * stays in here and `mergeShells` judges it.
 */
export function tagHiddenThreadIds(
  environmentId: EnvironmentId,
  snapshot: OrchestrationV2ShellSnapshot,
  hiddenTags: ReadonlyArray<string>,
): ReadonlySet<ThreadId> {
  const threads = [...snapshot.threads, ...snapshot.archivedThreads];
  const delegatedFromElsewhere = new Set(
    threads.flatMap((thread) =>
      thread.delegatedFrom != null && thread.delegatedFrom.environmentId !== environmentId
        ? [threadKey(thread.delegatedFrom)]
        : [],
    ),
  );
  const keys = hiddenThreadKeys(
    [{ environmentId, threads, hiddenTags }],
    NO_HIDDEN_THREADS,
    delegatedFromElsewhere,
  );
  return new Set(
    threads.flatMap((thread) =>
      keys.has(threadKey({ environmentId, threadId: thread.id })) ? [thread.id] : [],
    ),
  );
}

/** `hiddenTags`: the environment's tag filter (see `hiddenThreadTags`), null while it is off. */
export function makeShellProjector(
  environmentId: EnvironmentId,
): (
  snapshot: OrchestrationV2ShellSnapshot,
  hiddenTags?: ReadonlyArray<string> | null,
) => ShellState {
  const projects = new WeakMap<ShellProject, ProjectItem>();
  const threads = new WeakMap<ShellThread, ThreadItem>();
  const project = (source: ShellProject) => {
    let row = projects.get(source);
    if (row === undefined) projects.set(source, (row = projectShellProject(environmentId, source)));
    return row;
  };
  // client-runtime's optimistic thread lifecycle: a branch pull request another thread on the
  // same shared checkout linked is left to that thread.
  const released = new WeakMap<ShellThread, ThreadItem>();
  const thread = (source: ShellThread, live: ReadonlyArray<ShellThread> | null) => {
    const branch = source.branchPullRequest;
    if (live !== null && branch && isBranchPullRequestLinkedElsewhere(live, source, branch)) {
      let row = released.get(source);
      if (row === undefined) {
        released.set(
          source,
          (row = projectShellThread(environmentId, { ...source, branchPullRequest: null })),
        );
      }
      return row;
    }
    let row = threads.get(source);
    if (row === undefined) threads.set(source, (row = projectShellThread(environmentId, source)));
    return row;
  };
  // A parent flagged for a child's request gets its own copy, kept while the flag holds.
  const flagged = new WeakMap<ThreadItem, ThreadItem>();
  const withRequest = (row: ThreadItem, request: "approval" | "user_input" | undefined) => {
    if (request === undefined) return row;
    let copy = flagged.get(row);
    if (copy?.pendingSubagentRequest !== request) {
      copy = { ...row, pendingSubagentRequest: request };
      flagged.set(row, copy);
    }
    return copy;
  };
  // A parent held in Working by a side chat gets its own copy, kept while that holds.
  const heldBySideChat = new WeakMap<ThreadItem, ThreadItem>();
  const withSideChatWork = (row: ThreadItem, held: boolean) => {
    if (!held) return row;
    let copy = heldBySideChat.get(row);
    if (copy === undefined) heldBySideChat.set(row, (copy = { ...row, hasWorkingSideChat: true }));
    return copy;
  };
  const mapThreads = (
    list: ReadonlyArray<ShellThread>,
    live: ReadonlyArray<ShellThread> | null,
    listed = true,
    requests: ReturnType<typeof pendingSubagentRequestsByThread> = new Map(),
    sideChatWork: ReadonlySet<ThreadId> = new Set(),
  ) =>
    list
      .filter((source) => isListedThreadLineage(source.lineage) === listed)
      .map((source) => {
        const request = requests.get(source.id);
        return withSideChatWork(
          withRequest(thread(source, live), request === "user_only_input" ? "user_input" : request),
          sideChatWork.has(source.id) && !hasOwnState(source),
        );
      })
      .toSorted(byNewest);
  return (snapshot, hiddenTags = null) => {
    const hidden =
      hiddenTags === null ? null : tagHiddenThreadIds(environmentId, snapshot, hiddenTags);
    const shown = (list: ReadonlyArray<ShellThread>) =>
      hidden === null || hidden.size === 0 ? list : list.filter((thread) => !hidden.has(thread.id));
    const live = shown(snapshot.threads);
    const requests = pendingSubagentRequestsByThread(live);
    const unlistedThreads = mapThreads(live, snapshot.threads, false, requests);
    return {
      projects: snapshot.projects.map(project),
      threads: mapThreads(
        live,
        snapshot.threads,
        true,
        requests,
        workingSideChatParents(unlistedThreads),
      ),
      archivedThreads: mapThreads(shown(snapshot.archivedThreads), null),
      unlistedThreads,
      ...(hidden === null ? {} : { hiddenThreadIds: hidden }),
      snapshotSequence: snapshot.snapshotSequence,
      olderSettled:
        snapshot.olderSettled === undefined
          ? null
          : {
              before: snapshot.olderSettled.before,
              count: snapshot.olderSettled.counts.reduce((sum, entry) => sum + entry.count, 0),
              byProject: Object.fromEntries(
                snapshot.olderSettled.counts.map((entry) => [
                  projectKey({ environmentId, projectId: entry.projectId }),
                  entry.count,
                ]),
              ),
              ...(snapshot.olderSettled.delegatedCounts === undefined
                ? {}
                : {
                    delegatedCounts: snapshot.olderSettled.delegatedCounts.map((entry) => ({
                      environmentId: entry.environmentId,
                      project: projectKey({ environmentId, projectId: entry.projectId }),
                      count: entry.count,
                    })),
                  }),
            },
    };
  };
}

export const projectShellSnapshot = (
  environmentId: EnvironmentId,
  snapshot: OrchestrationV2ShellSnapshot,
): ShellState => makeShellProjector(environmentId)(snapshot);

function projectTurnItem(
  item: OrchestrationV2TurnItem,
  messageTextById: ReadonlyMap<MessageId, string>,
  pendingRequestIds: ReadonlySet<RuntimeRequestId>,
): TimelineItem | null {
  switch (item.type) {
    case "user_message":
      return TimelineItem.UserMessage({
        id: item.id,
        text: item.text || messageTextById.get(item.messageId) || "",
        createdAt: formatIso(item.startedAt),
      });
    case "assistant_message":
      return TimelineItem.AssistantMessage({
        id: item.id,
        text: item.text || messageTextById.get(item.messageId) || "",
        streaming: item.streaming,
        createdAt: formatIso(item.startedAt),
      });
    case "reasoning":
      return TimelineItem.Reasoning({
        id: item.id,
        text: item.text,
        streaming: item.streaming,
      });
    case "proposed_plan":
      return TimelineItem.ProposedPlan({
        id: item.id,
        markdown: item.markdown,
        streaming: item.streaming,
      });
    case "command_execution":
      return TimelineItem.CommandExecution({
        id: item.id,
        input: item.input,
        output: item.output ?? "",
        exitCode: item.exitCode ?? null,
        status: item.status,
      });
    case "file_change": {
      const diffStr = loneFileOperationPatch(item.diffStr ?? "", item.operation, item.changes);
      const oldStr = item.oldStr ?? "";
      const newStr = item.newStr ?? "";
      return TimelineItem.FileChange({
        id: item.id,
        fileName: item.fileName,
        // apps/web shows the server's counts as they are, without re-parsing the patch.
        additions: item.additions ?? 0,
        deletions: item.deletions ?? 0,
        diffStr,
        oldStr,
        newStr,
        status: item.status,
      });
    }
    case "approval_request":
      return TimelineItem.ApprovalRequest({
        id: item.id,
        requestId: item.requestId,
        requestKind: item.requestKind,
        prompt: item.prompt ?? "",
        reason: item.reason ?? "",
        status: pendingRequestIds.has(item.requestId) ? "pending" : item.status,
      });
    case "user_input_request":
      return TimelineItem.UserInputRequest({
        id: item.id,
        requestId: item.requestId,
        questions: item.questions.map(userInputQuestionOf),
        status: pendingRequestIds.has(item.requestId) ? "pending" : item.status,
      });
    case "todo_list":
      return TimelineItem.TodoList({
        id: item.id,
        explanation: item.explanation ?? "",
        steps: item.steps.map((step) => ({ step: step.text, status: step.status })),
      });
    case "checkpoint":
      return TimelineItem.Checkpoint({
        id: item.id,
        checkpointId: item.checkpointId,
        scopeId: item.scopeId,
        fileCount: item.filesTotal?.count ?? item.files.length,
      });
    case "error":
      return TimelineItem.ErrorItem({
        id: item.id,
        message: item.failure.message,
      });
    case "system_notice":
      return TimelineItem.SystemNotice({
        id: item.id,
        message: item.message,
      });
    case "file_search":
      return TimelineItem.CommandExecution({
        id: item.id,
        input: `Search files: ${item.pattern ?? "*"}`,
        output: (item.results ?? []).map((r) => r.fileName).join("\n"),
        exitCode: 0,
        status: item.status,
      });
    case "web_search":
      return TimelineItem.CommandExecution({
        id: item.id,
        input: `Web search: ${(item.patterns ?? []).join(", ") || "query"}`,
        output: (item.results ?? [])
          .map((r) => `${r.title ?? r.url}${r.url ? ` (${r.url})` : ""}`)
          .join("\n"),
        exitCode: 0,
        status: item.status,
      });
    case "dynamic_tool": {
      const inputStr =
        typeof item.input === "string"
          ? item.input
          : item.input != null
            ? JSON.stringify(item.input, null, 2)
            : "";
      const outputStr =
        typeof item.output === "string"
          ? item.output
          : item.output != null
            ? JSON.stringify(item.output, null, 2)
            : "";
      return TimelineItem.CommandExecution({
        id: item.id,
        input: `${item.toolName ?? "Tool"}${inputStr ? ` · ${inputStr.slice(0, 120)}` : ""}`,
        output: outputStr,
        exitCode: item.status === "failed" ? 1 : 0,
        status: item.status,
      });
    }
    case "subagent":
      return TimelineItem.CommandExecution({
        id: item.id,
        input: `Subagent (${item.driver}): ${item.prompt.slice(0, 100)}`,
        output: item.result ?? item.progress ?? "",
        exitCode: item.status === "failed" ? 1 : 0,
        status: item.status,
      });
    case "compaction":
      return TimelineItem.SystemNotice({
        id: item.id,
        message: contextCompactionLabel(item, storedMessages),
      });
    case "handoff":
      return TimelineItem.SystemNotice({ id: item.id, message: msg("Context handoff") });
    case "run_interrupt_request":
    case "run_interrupt_result":
      return TimelineItem.SystemNotice({
        id: item.id,
        message: item.message,
      });
    case "fork":
      return TimelineItem.SystemNotice({
        id: item.id,
        message:
          item.source.type === "run" ? msg("Forked from conversation") : msg("Conversation fork"),
      });
    case "thread_created":
      return TimelineItem.SystemNotice({
        id: item.id,
        message: item.title
          ? asText(msg`Created thread · ${{ title: item.title }}`)
          : msg("Created thread"),
      });
    default:
      return null;
  }
}

export function projectThreadDetail(
  projection: OrchestrationV2ThreadProjection,
  keepItem: (item: OrchestrationV2TurnItem) => boolean = () => true,
): ThreadDetail {
  const messageTextById = new Map<MessageId, string>();
  for (const message of projection.messages) {
    messageTextById.set(message.id, message.text);
  }
  const pendingRequestIds = new Set<RuntimeRequestId>();
  for (const req of projection.runtimeRequests) {
    if (req.status === "pending") {
      pendingRequestIds.add(req.id);
    }
  }

  const items: Array<TimelineItem> = [];
  for (const visible of projection.visibleTurnItems) {
    const item = visible.item as OrchestrationV2TurnItem;
    if (!keepItem(item)) continue;
    const mapped = projectTurnItem(item, messageTextById, pendingRequestIds);
    if (mapped !== null) {
      items.push(mapped);
    }
  }

  const activeRun = projection.runs.find(
    (run) =>
      run.status === "preparing" ||
      run.status === "queued" ||
      run.status === "starting" ||
      run.status === "running" ||
      run.status === "waiting",
  );
  const latestRun = projection.runs.at(-1);

  return {
    threadId: projection.thread.id,
    title: projection.thread.title,
    status: activeRun?.status ?? latestRun?.status ?? "idle",
    provider: projection.thread.modelSelection.instanceId,
    model: projection.thread.modelSelection.model,
    modelOptions: projection.thread.modelSelection.options ?? [],
    interactionMode: projection.thread.interactionMode,
    runtimeMode: projection.thread.runtimeMode,
    branch: projection.thread.branch,
    items,
  };
}

export function isThreadActiveStatus(status: string): boolean {
  return (
    status === "preparing" ||
    status === "queued" ||
    status === "starting" ||
    status === "running" ||
    status === "waiting"
  );
}

export function hasUnseenCompletion(
  thread: Pick<ThreadItem, "latestRunCompletedAt" | "status" | "lastVisitedAt">,
): boolean {
  if (!thread.latestRunCompletedAt) return false;
  if (thread.status === "interrupted" || thread.status === "cancelled") return false;
  const completedAt = Date.parse(thread.latestRunCompletedAt);
  if (Number.isNaN(completedAt)) return false;
  if (!thread.lastVisitedAt) return false;
  const lastVisitedAt = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(lastVisitedAt)) return true;
  return completedAt > lastVisitedAt;
}
