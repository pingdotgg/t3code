import {
  BOT_ROUTER_INBOX_KIND_PRIORITY,
  BotLaneEnsureError,
  type BotLaneEnsureInput,
  type BotLaneEnsureResult,
  type BotRouterActOnTriageInput,
  type BotRouterActOnTriageResult,
  type BotRouterConfirmIssueCreateResult,
  type BotRouterDismissInboxItemResult,
  type BotRouterDismissInboxItemsResult,
  type BotRouterInboxApprovalPayload,
  type BotRouterInboxDeliveryPayload,
  BotRouterInboxIssueCreatePayload,
  type BotRouterInboxItem,
  BotRouterInboxItemKind,
  type BotRouterInboxUserInputPayload,
  BotRouterInboxWatchdogPayload,
  type BotRouterOverviewSnapshot,
  type BotSupervisionLaneSummary,
  type BranchIssueRef,
  type IssueSource,
  type ModelSelection,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ShellThreadStatus,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type ProviderInstanceId,
  RuntimeRequestId,
  type RunId,
  type ServerProvider,
  type ServerSettings,
  ThreadId,
  CommandId,
  WorkItemError,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
  botLaneTargetThreadId,
  botLaneThreadIdFor,
  isBotLaneThreadId,
  isMeituanServiceEnabled,
  parseBranchIssueUrl,
} from "@t3tools/contracts";
import { modelSelectionCommandType, modelSelectionsEqual } from "@t3tools/shared/model";
import {
  backgroundWorkHoldsCompletion,
  backgroundWorkNeedsUserAction,
  monitorHoldsWakeCompletion,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";

import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as DeliveryAutomation from "../work-items/DeliveryAutomationService.ts";
import * as TrackerIssues from "../issue/IssueService.ts";
import * as RequirementIssues from "../sourceControl/IssueService.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as WorkItems from "../work-items/WorkItemService.ts";
import { BotIssueTriageService, canonicalizeIssueUrl } from "./BotIssueTriageService.ts";
import { BotLaneStateStore } from "./BotLaneStateStore.ts";
import { deriveDeliveryAttention } from "./botDeliveryDerivation.ts";
import { resolveBotModelSelection, resolveRuntimeModeForProvider } from "./BotService.ts";
import { resolveBotWorkspaceDir } from "./botCharter.ts";

const MAX_INBOX_ITEMS = 100;
const MAX_DELIVERY_BLOCKERS = 20;
const MAX_DELIVERY_PREVIEW_ITEMS = 6;
const MAX_LANE_ESCALATION_TOKENS = 500;
const INBOX_STATE_VERSION = 1;
const APPROVAL_PROMPT_MAX_CHARS = 1_600;
const APPROVAL_REASON_MAX_CHARS = 600;

const PersistedInboxEntry = Schema.Struct({
  id: Schema.String,
  kind: BotRouterInboxItemKind,
  dedupeKey: Schema.String,
  targetThreadId: Schema.NullOr(ThreadId),
  targetTitle: Schema.String,
  laneThreadId: Schema.NullOr(ThreadId),
  summary: Schema.String,
  detail: Schema.NullOr(Schema.String),
  requestId: Schema.NullOr(RuntimeRequestId),
  createdAtMs: Schema.Number,
  resolvedAtMs: Schema.NullOr(Schema.Number),
  updatedSeq: Schema.Number,
  issueCreate: Schema.optional(BotRouterInboxIssueCreatePayload),
  watchdog: Schema.optional(BotRouterInboxWatchdogPayload),
});
type PersistedInboxEntry = typeof PersistedInboxEntry.Type;

const InboxState = Schema.Struct({
  version: Schema.Literal(INBOX_STATE_VERSION),
  entries: Schema.Array(PersistedInboxEntry),
});
type InboxState = typeof InboxState.Type;

const decodeInboxState = Schema.decodeUnknownOption(Schema.fromJsonString(InboxState));
const encodeInboxState = Schema.encodeSync(fromJsonStringPretty(InboxState));
const emptyInboxState = (): InboxState => ({ version: INBOX_STATE_VERSION, entries: [] });

const boundedOptionalText = (value: string | undefined, maxChars: number): string | undefined => {
  const trimmed = value?.trim();
  if (trimmed === undefined || trimmed.length === 0) return undefined;
  return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars - 1)}…`;
};

const sameWatchdogPayload = (
  left: BotRouterInboxWatchdogPayload | undefined,
  right: BotRouterInboxWatchdogPayload | undefined,
): boolean =>
  left === right ||
  (left !== undefined &&
    right !== undefined &&
    left.faultKind === right.faultKind &&
    left.recoveryCount === right.recoveryCount &&
    left.maxRecoveryAttempts === right.maxRecoveryAttempts &&
    left.tier2Stagnant === right.tier2Stagnant &&
    left.withheldReason === right.withheldReason &&
    left.fingerprint === right.fingerprint);

export const botLaneDispatchFailedDedupeKey = (targetThreadId: ThreadId): string =>
  `${String(targetThreadId)}\0lane_dispatch_failed`;

interface LaneState {
  readonly targetThreadId: ThreadId;
  laneThreadId: ThreadId;
  targetTitle: string;
  bypassedEventCount: number;
  escalatedEventCount: number;
  lastEventAtMs: number | null;
  lastEventSummary: string | null;
  lanePath: string | null;
  updatedSeq: number;
}

interface InboxEntry {
  readonly id: string;
  readonly kind: BotRouterInboxItemKind;
  readonly dedupeKey: string;
  readonly targetThreadId: ThreadId | null;
  targetTitle: string;
  readonly laneThreadId: ThreadId | null;
  summary: string;
  detail: string | null;
  readonly requestId: RuntimeRequestId | null;
  createdAtMs: number;
  resolvedAtMs: number | null;
  updatedSeq: number;
  readonly delivery?: BotRouterInboxDeliveryPayload | undefined;
  issueCreate?: BotRouterInboxIssueCreatePayload | undefined;
  watchdog?: BotRouterInboxWatchdogPayload | undefined;
}

export interface BotSupervisionLaneDispatchInput {
  readonly targetThreadId: ThreadId;
  readonly text: string;
  readonly summary: string;
  readonly outcome: "failed" | "updated" | "completed";
  /** Defaults to `settings.botAutoRemediate`; an explicit value mirrors the caller's settings read. */
  readonly autoRemediate?: boolean | undefined;
  readonly completedRun?: { readonly threadId: ThreadId; readonly runId: RunId } | undefined;
}

export interface BotSupervisionRecordEscalationInput {
  readonly kind: BotRouterInboxItemKind;
  readonly targetThreadId: ThreadId;
  readonly targetTitle: string;
  readonly summary: string;
  readonly detail?: string | null | undefined;
  readonly requestId?: RuntimeRequestId | null | undefined;
  readonly dedupeKey?: string | undefined;
  readonly watchdog?: BotRouterInboxWatchdogPayload | undefined;
}

export interface BotSupervisionResolveInboxInput {
  readonly targetThreadId: ThreadId;
  readonly kinds?: ReadonlyArray<BotRouterInboxItemKind> | undefined;
  readonly requestId?: RuntimeRequestId | undefined;
  readonly dedupeKey?: string | undefined;
  readonly detail?: string | undefined;
  readonly excludeDetail?: string | undefined;
  readonly excludeDedupeKeys?: ReadonlyArray<string> | undefined;
  readonly createdAtOrBeforeMs?: number | undefined;
  readonly terminalPullRequestRefs?: ReadonlyArray<string> | undefined;
  readonly excludeDedupeKeyPrefixes?: ReadonlyArray<string> | undefined;
  readonly dedupeKeyPrefixes?: ReadonlyArray<string> | undefined;
}

export interface BotLaneEscalateInput {
  readonly laneThreadId: ThreadId;
  readonly kind: "milestone_ready" | "blocker";
  readonly summary: string;
  readonly detail?: string | undefined;
  readonly sourceRunId?: RunId | undefined;
}

export interface BotLaneEscalateResult {
  readonly escalated: boolean;
  readonly reason:
    | "escalated"
    | "duplicate"
    | "superseded"
    | "invalid_lane"
    | "disabled"
    | "not_supervised"
    | "unavailable"
    | "dispatch_failed";
  readonly targetThreadId: ThreadId | null;
  readonly message: string;
}

export class BotSupervisionLaneService extends Context.Service<
  BotSupervisionLaneService,
  {
    readonly ensureLane: (
      input: BotLaneEnsureInput,
    ) => Effect.Effect<BotLaneEnsureResult, BotLaneEnsureError>;
    /** Returns whether the event was actually delivered to the lane (creation included). */
    readonly dispatchToLane: (input: BotSupervisionLaneDispatchInput) => Effect.Effect<boolean>;
    readonly escalateFromLane: (
      input: BotLaneEscalateInput,
    ) => Effect.Effect<BotLaneEscalateResult>;
    readonly recordBypassedEvent: (input: {
      readonly targetThreadId: ThreadId;
      readonly summary: string;
    }) => Effect.Effect<void>;
    readonly recordEscalation: (input: BotSupervisionRecordEscalationInput) => Effect.Effect<void>;
    readonly resolveInboxItems: (input: BotSupervisionResolveInboxInput) => Effect.Effect<void>;
    readonly dismissInboxItem: (itemId: string) => Effect.Effect<BotRouterDismissInboxItemResult>;
    readonly dismissInboxItems: (
      itemIds: ReadonlyArray<string>,
    ) => Effect.Effect<BotRouterDismissInboxItemsResult>;
    readonly getRouterOverview: () => Effect.Effect<BotRouterOverviewSnapshot>;
    /** Put a proposed external issue in the Router inbox for explicit confirmation. */
    readonly proposeIssueCreate: (
      input: BotRouterInboxIssueCreatePayload,
    ) => Effect.Effect<BotRouterInboxItem>;
    /** Claim and execute one `issue_create_confirm` card, idempotently. */
    readonly confirmIssueCreate: (
      itemId: string,
    ) => Effect.Effect<BotRouterConfirmIssueCreateResult>;
    /** Execute an explicitly confirmed proposal, resolving any matching pending card. */
    readonly executeIssueCreateProposal: (
      payload: BotRouterInboxIssueCreatePayload,
    ) => Effect.Effect<BotRouterConfirmIssueCreateResult>;
    /** Act on one read-only pre-triage card; `start_lane` also binds that thread's lane. */
    readonly actOnTriageProposal: (
      input: BotRouterActOnTriageInput,
    ) => Effect.Effect<BotRouterActOnTriageResult>;
    /** Aligns existing supervision lanes to the Bot thread's current healthy model selection. */
    readonly syncLaneModels: (targetThreadId?: ThreadId) => Effect.Effect<void>;
    readonly notifyOverviewChanged: () => Effect.Effect<void>;
    readonly subscribeOverviewRefreshes: Stream.Stream<typeof NonNegativeInt.Type>;
  }
>()("t3/assistant/BotSupervisionLaneService") {}

function isSettledTarget(
  shell: Pick<OrchestrationV2ThreadShell, "settledOverride" | "settledAt">,
): boolean {
  return (
    shell.settledOverride === "settled" ||
    (shell.settledOverride !== "active" && shell.settledAt !== null)
  );
}

function detailMatchesTerminalPullRequestRefs(
  detail: string | null,
  terminalRefs: ReadonlyArray<string>,
): boolean {
  if (detail === null || terminalRefs.length === 0) return false;
  const terminalSet = new Set(terminalRefs.map((ref) => ref.trim().toLowerCase()));
  const parts = detail
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);
  return parts.length > 0 && parts.every((part) => terminalSet.has(part));
}

function usesLiveThreadTitle(kind: BotRouterInboxItemKind): boolean {
  return (
    kind !== "issue_create_confirm" && kind !== "delivery_attention" && kind !== "triage_proposal"
  );
}

function isSupervisedTarget(
  shell: Pick<
    OrchestrationV2ThreadShell,
    "id" | "deletedAt" | "archivedAt" | "lineage" | "workflowRun"
  >,
  settings: Pick<
    ServerSettings,
    "botThreadId" | "botGlobalSupervision" | "botWatchedThreadIds" | "botExcludedThreadIds"
  >,
): boolean {
  if (settings.botThreadId === null) return false;
  if (shell.id === settings.botThreadId) return false;
  if (isBotLaneThreadId(shell.id)) return false;
  if (shell.deletedAt !== null || shell.archivedAt !== null) return false;
  if (shell.workflowRun !== undefined) return false;
  if (shell.lineage.relationshipToParent === "subagent" || shell.lineage.sideChat === true) {
    return false;
  }
  if (settings.botExcludedThreadIds.includes(shell.id)) return false;
  return settings.botGlobalSupervision || settings.botWatchedThreadIds.includes(shell.id);
}

/** A lane thread's events belong to the thread it supervises. */
function targetThreadIdOf(threadId: ThreadId): ThreadId {
  return isBotLaneThreadId(threadId) ? (botLaneTargetThreadId(threadId) ?? threadId) : threadId;
}

function truncate(value: string, max: number): string {
  const normalized = value.trim().replace(/\s+/gu, " ");
  return normalized.length <= max ? normalized : `${normalized.slice(0, max)}…`;
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const laneStore = yield* BotLaneStateStore;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const workItems = yield* Effect.serviceOption(WorkItems.WorkItemService);
  const deliveryAutomation = yield* Effect.serviceOption(
    DeliveryAutomation.DeliveryAutomationService,
  );
  const trackerIssues = yield* Effect.serviceOption(TrackerIssues.IssueService);
  const requirementIssues = yield* Effect.serviceOption(RequirementIssues.IssueService);
  const threadIssues = yield* Effect.serviceOption(ThreadIssueService.ThreadIssueService);
  const triage = yield* Effect.serviceOption(BotIssueTriageService);
  const serverEnvironment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const projectService = yield* Effect.serviceOption(ProjectService.ProjectService);

  // Serializes async lane launch/bind I/O only; pure in-memory inbox/lane mutations execute inside
  // synchronous steps so streamDomainEvents and overview reads never stall behind lane launches.
  const serviceScope = yield* Effect.scope;
  const laneEnsureMutex = yield* Semaphore.make(1);
  const inboxLoadMutex = yield* Semaphore.make(1);
  const inboxPersistMutex = yield* Semaphore.make(1);
  const lanes = new Map<ThreadId, LaneState>();
  const lastEscalatedByKey = new Map<string, string>();
  const laneEscalationsInFlight = new Set<string>();
  const inbox: Array<InboxEntry> = [];
  let inboxLoaded = false;
  let inboxPersistDirty = false;
  let inboxPersistRunning = false;
  let inboxMutationSeq = 0;
  let totalBypassedEventCount = 0;
  let totalEscalatedEventCount = 0;
  const pendingLaneSyncs = new Map<ThreadId, ThreadId>();
  const laneSyncInFlight = new Set<ThreadId>();
  const overviewRefreshes = yield* PubSub.sliding<typeof NonNegativeInt.Type>(1);
  let overviewRefreshRevision = 0;

  const notifyOverviewChanged = Effect.sync(() => {
    overviewRefreshRevision += 1;
    return NonNegativeInt.make(overviewRefreshRevision);
  }).pipe(
    Effect.flatMap((revision) => PubSub.publish(overviewRefreshes, revision)),
    Effect.asVoid,
  );

  const nowMs = Effect.fnUntraced(function* () {
    return DateTime.toEpochMillis(yield* DateTime.now);
  });

  const randomId = Effect.fnUntraced(function* () {
    return yield* random.uuidV4().pipe(Effect.orElseSucceed(() => "fallback"));
  });

  const nextInboxId = Effect.fnUntraced(function* () {
    return `bot-router-inbox:${yield* randomId()}`;
  });

  const inboxStatePath = Effect.fnUntraced(function* () {
    const scratchRoot = yield* managedFolders.scratchRoot;
    const botWorkspaceDir = resolveBotWorkspaceDir({
      path,
      scratchRoot: Option.getOrNull(scratchRoot),
      baseDir: config.baseDir,
    });
    return path.join(botWorkspaceDir, "router-inbox-state.json");
  });

  const loadInbox = Effect.fnUntraced(function* () {
    if (inboxLoaded) return;
    yield* inboxLoadMutex.withPermit(
      Effect.gen(function* () {
        if (inboxLoaded) return;
        const filePath = yield* inboxStatePath();
        const contents = yield* fileSystem
          .readFileString(filePath)
          .pipe(Effect.orElseSucceed(() => null));
        const decoded =
          contents === null
            ? emptyInboxState()
            : Option.getOrElse(decodeInboxState(contents), emptyInboxState);
        const entries: Array<InboxEntry> = decoded.entries
          .filter((entry) => entry.kind !== "approval" && entry.kind !== "user_input")
          .map((entry) => ({
            id: entry.id,
            kind: entry.kind,
            dedupeKey: entry.dedupeKey,
            targetThreadId: entry.targetThreadId,
            targetTitle: entry.targetTitle,
            laneThreadId: entry.laneThreadId,
            summary: entry.summary,
            detail: entry.detail,
            requestId: entry.requestId,
            createdAtMs: entry.createdAtMs,
            resolvedAtMs: entry.resolvedAtMs,
            updatedSeq: entry.updatedSeq,
            ...(entry.issueCreate === undefined ? {} : { issueCreate: entry.issueCreate }),
            ...(entry.watchdog === undefined ? {} : { watchdog: entry.watchdog }),
          }));
        inbox.splice(0, inbox.length, ...entries);
        for (const entry of entries) {
          inboxMutationSeq = Math.max(inboxMutationSeq, entry.updatedSeq);
        }
        inboxLoaded = true;
      }),
    );
  });

  const persistInboxNow = Effect.fnUntraced(function* () {
    yield* loadInbox();
    yield* inboxPersistMutex.withPermit(
      Effect.gen(function* () {
        const filePath = yield* inboxStatePath();
        const entries: Array<PersistedInboxEntry> = inbox
          .filter(
            (entry) =>
              entry.resolvedAtMs === null &&
              entry.kind !== "approval" &&
              entry.kind !== "user_input",
          )
          .map((entry) => ({
            id: entry.id,
            kind: entry.kind,
            dedupeKey: entry.dedupeKey,
            targetThreadId: entry.targetThreadId,
            targetTitle: entry.targetTitle,
            laneThreadId: entry.laneThreadId,
            summary: entry.summary,
            detail: entry.detail,
            requestId: entry.requestId,
            createdAtMs: entry.createdAtMs,
            resolvedAtMs: entry.resolvedAtMs,
            updatedSeq: entry.updatedSeq,
            ...(entry.issueCreate === undefined ? {} : { issueCreate: entry.issueCreate }),
            ...(entry.watchdog === undefined ? {} : { watchdog: entry.watchdog }),
          }));
        yield* writeFileStringAtomically({
          filePath,
          contents: `${encodeInboxState({ version: INBOX_STATE_VERSION, entries })}\n`,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot router inbox state write failed", { filePath, cause }),
          ),
        );
      }),
    );
  });

  // Coalesces disk writes off the event path; every mutation marks the snapshot dirty.
  const schedulePersistInbox = Effect.fnUntraced(function* () {
    inboxPersistDirty = true;
    if (inboxPersistRunning) return;
    inboxPersistRunning = true;
    yield* Effect.gen(function* () {
      while (true) {
        if (!inboxPersistDirty) {
          inboxPersistRunning = false;
          if (!inboxPersistDirty) return;
          if (inboxPersistRunning) return;
          inboxPersistRunning = true;
        }
        inboxPersistDirty = false;
        yield* persistInboxNow();
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Bot router inbox background persist failed", { cause }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          inboxPersistRunning = false;
        }),
      ),
      Effect.forkIn(serviceScope, { startImmediately: true }),
    );
  });

  /** Proposal dedupe keys whose external creation is running, so both entry points share one claim. */
  const issueCreateInFlight = new Set<string>();

  const issueDedupeKey = (payload: BotRouterInboxIssueCreatePayload): string =>
    [
      "issue_create",
      payload.projectId,
      payload.tracker,
      payload.scope ?? "",
      payload.host ?? "",
      payload.sourceThreadId ?? "",
      payload.workItemId ?? "",
      payload.title,
    ].join("\0");

  const supervisedLaneThreadId = (
    threadId: ThreadId | null,
    settings: Pick<
      ServerSettings,
      "botThreadId" | "botGlobalSupervision" | "botWatchedThreadIds" | "botExcludedThreadIds"
    > | null,
    byId: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
  ): ThreadId | null => {
    if (threadId === null || settings === null) return null;
    const shell = byId.get(threadId);
    return shell !== undefined && isSupervisedTarget(shell, settings)
      ? botLaneThreadIdFor(threadId)
      : null;
  };

  const isSupervisedThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings === null) return false;
    const shell = yield* projections
      .getThreadShell(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    return shell !== null && isSupervisedTarget(shell, settings);
  });

  const failedIssueCreate = (message: string): BotRouterConfirmIssueCreateResult => ({
    ok: false,
    workItemId: null,
    issueUrl: null,
    threadId: null,
    sideChatThreadId: null,
    message,
  });

  const failureMessage = (error: unknown): string =>
    typeof (error as { readonly message?: unknown } | null)?.message === "string"
      ? String((error as { readonly message: string }).message)
      : "Could not create the issue.";

  const attachGithubIssue = Effect.fnUntraced(function* (
    payload: BotRouterInboxIssueCreatePayload,
    issue: BranchIssueRef,
  ) {
    if (Option.isNone(workItems)) return null;
    const service = workItems.value;
    if (payload.workItemId !== undefined) {
      const item = yield* service.get(payload.workItemId);
      if (item.projectId !== payload.projectId)
        return yield* new WorkItemError({
          code: "invalid_request",
          message: "The chosen task belongs to another project.",
        });
      yield* service.mutate({
        type: "link_issue",
        commandId: CommandId.make(`bot-issue-link:${item.id}:${issue.id}:${yield* randomId()}`),
        id: item.id,
        expectedVersion: item.version,
        issue,
      });
      return item.id;
    }
    if (payload.sourceThreadId !== undefined) {
      const thread = yield* threadManagement.getThreadShell(payload.sourceThreadId);
      if (thread !== null && thread.projectId === payload.projectId) {
        const linked = yield* service.associateIssue({
          projectId: payload.projectId,
          threadId: payload.sourceThreadId,
          issue,
          title: payload.title,
        });
        return linked.id;
      }
    }
    const created = (yield* service.mutate({
      type: "create",
      commandId: CommandId.make(`bot-issue-work-item:${yield* randomId()}`),
      projectId: payload.projectId,
      title: payload.title,
      description: payload.body ?? "",
      constraints: [],
      acceptanceCriteria: [],
      priority: "P2",
      sources: [],
    })).item;
    yield* service.mutate({
      type: "link_issue",
      commandId: CommandId.make(`bot-issue-link:${created.id}:${issue.id}:${yield* randomId()}`),
      id: created.id,
      expectedVersion: created.version,
      issue,
    });
    return created.id;
  });

  const runIssueCreateProposal = (
    payload: BotRouterInboxIssueCreatePayload,
  ): Effect.Effect<BotRouterConfirmIssueCreateResult> =>
    Effect.result(
      Effect.gen(function* () {
        const commandId = CommandId.make(`bot-issue-create:${yield* randomId()}`);
        if (payload.tracker === "meituan") {
          if (Option.isNone(requirementIssues) || Option.isNone(deliveryAutomation))
            return failedIssueCreate("Issue creation is unavailable in this environment.");
          const resolved = yield* requirementIssues.value.sources({
            projectIds: [payload.projectId],
          });
          const source = (resolved[0]?.sources ?? []).find(
            (candidate: IssueSource) =>
              candidate.provider === "meituan" &&
              (payload.scope === undefined || candidate.scope === payload.scope) &&
              (payload.host === undefined || candidate.host === payload.host),
          );
          if (source === undefined)
            return failedIssueCreate("Choose a Meituan issue source configured for this project.");
          const created = yield* deliveryAutomation.value.createIssueFromProposal({
            commandId,
            projectId: payload.projectId,
            source,
            title: payload.title,
            body: payload.body,
            sourceThreadId: payload.sourceThreadId,
          });
          return {
            ok: true,
            workItemId: created.item.id,
            issueUrl: created.item.delivery?.issue.url ?? null,
            threadId: null,
            sideChatThreadId: created.threadId,
            message: "Creating the Meituan issue in its assigned side chat.",
          } satisfies BotRouterConfirmIssueCreateResult;
        }

        if (Option.isNone(trackerIssues))
          return failedIssueCreate("Issue creation is unavailable in this environment.");
        const resolved = yield* trackerIssues.value.projectScope(
          payload.projectId,
          payload.scope === undefined ? undefined : { scope: payload.scope },
        );
        if (payload.tracker !== resolved.tracker)
          return failedIssueCreate(`This project is not bound to the ${payload.tracker} tracker.`);
        const created = yield* trackerIssues.value.create({
          projectId: payload.projectId,
          tracker: resolved.tracker,
          host: resolved.host,
          scope: resolved.scope,
          title: payload.title,
          body: payload.body ?? "",
          labels: payload.labels ?? [],
          assignees: payload.assignees ?? [],
        });
        // The external issue already exists, so resolving its card and the best-effort local
        // association must finish even if this fiber is interrupted: otherwise a retry could
        // create a duplicate external issue.
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            yield* resolveIssueCreateCards(payload);
            const parsed = parseBranchIssueUrl(created.url);
            if (parsed !== null) {
              const attached = yield* Effect.result(attachGithubIssue(payload, parsed));
              const warning = attached._tag === "Failure" ? failureMessage(attached.failure) : null;
              return {
                ok: true,
                workItemId: attached._tag === "Success" ? attached.success : null,
                issueUrl: created.url,
                threadId: payload.sourceThreadId ?? null,
                sideChatThreadId: null,
                message:
                  warning === null
                    ? `Created issue ${created.url}.`
                    : `Created issue ${created.url}, but linking it locally failed: ${warning}`,
              } satisfies BotRouterConfirmIssueCreateResult;
            }
            let warning: string | null = null;
            if (payload.sourceThreadId !== undefined && Option.isSome(threadIssues)) {
              const linked = yield* Effect.result(
                threadIssues.value.link({
                  threadId: payload.sourceThreadId,
                  ref: {
                    projectId: payload.projectId,
                    tracker: resolved.tracker,
                    host: resolved.host,
                    scope: resolved.scope,
                    key: created.key,
                  },
                  url: created.url,
                  displayKey: created.displayKey,
                  title: payload.title,
                  source: "agent",
                }),
              );
              if (linked._tag === "Failure") warning = failureMessage(linked.failure);
            }
            return {
              ok: true,
              workItemId: null,
              issueUrl: created.url,
              threadId: payload.sourceThreadId ?? null,
              sideChatThreadId: null,
              message:
                warning === null
                  ? `Created issue ${created.url}.`
                  : `Created issue ${created.url}, but linking it locally failed: ${warning}`,
            } satisfies BotRouterConfirmIssueCreateResult;
          }),
        );
      }),
    ).pipe(
      Effect.map((result) =>
        result._tag === "Success"
          ? result.success
          : failedIssueCreate(failureMessage(result.failure)),
      ),
    );

  const resolveIssueCreateCards = Effect.fnUntraced(function* (
    payload: BotRouterInboxIssueCreatePayload,
  ) {
    const dedupeKey = issueDedupeKey(payload);
    const atMs = yield* nowMs();
    yield* loadInbox();
    // Resolution must complete even when the creating fiber is being interrupted: otherwise a
    // created issue could leave its card pending and invite a duplicate retry.
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const resolved = yield* Effect.sync(() => {
          let changed = false;
          for (const entry of inbox) {
            if (entry.dedupeKey === dedupeKey && entry.resolvedAtMs === null) {
              entry.resolvedAtMs = atMs;
              changed = true;
            }
          }
          return changed;
        });
        if (!resolved) return;
        yield* notifyOverviewChanged;
        yield* persistInboxNow();
      }),
    );
  });

  const releaseIssueCreate = (dedupeKey: string) =>
    Effect.sync(() => {
      issueCreateInFlight.delete(dedupeKey);
    });

  const executeIssueCreateProposal: BotSupervisionLaneService["Service"]["executeIssueCreateProposal"] =
    Effect.fn("BotSupervisionLaneService.executeIssueCreateProposal")(function* (payload) {
      yield* loadInbox();
      const dedupeKey = issueDedupeKey(payload);
      const claimed = yield* Effect.sync(() => {
        if (issueCreateInFlight.has(dedupeKey)) return false;
        issueCreateInFlight.add(dedupeKey);
        return true;
      });
      if (!claimed) return failedIssueCreate("This issue proposal is already being created.");
      const result = yield* runIssueCreateProposal(payload).pipe(
        Effect.tap((value) => (value.ok ? resolveIssueCreateCards(payload) : Effect.void)),
        Effect.ensuring(releaseIssueCreate(dedupeKey)),
      );
      return result;
    });

  const proposeIssueCreate: BotSupervisionLaneService["Service"]["proposeIssueCreate"] = Effect.fn(
    "BotSupervisionLaneService.proposeIssueCreate",
  )(function* (input) {
    const dedupeKey = issueDedupeKey(input);
    let resolvedInput = input;
    if (input.projectTitle === undefined && Option.isSome(projectService)) {
      const project = yield* Effect.suspend(() =>
        projectService.value.getById(input.projectId),
      ).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeedNone,
        ),
        Effect.orElseSucceed(() => Option.none()),
      );
      if (Option.isSome(project)) {
        resolvedInput = { ...input, projectTitle: project.value.title };
      }
    }
    const laneThreadId =
      input.sourceThreadId !== undefined && (yield* isSupervisedThread(input.sourceThreadId))
        ? botLaneThreadIdFor(input.sourceThreadId)
        : null;
    yield* loadInbox();
    const atMs = yield* nowMs();
    const newId = yield* nextInboxId();
    const item = yield* Effect.sync(() => {
      const existing = inbox.find(
        (entry) => entry.dedupeKey === dedupeKey && entry.resolvedAtMs === null,
      );
      inboxMutationSeq += 1;
      if (existing !== undefined) {
        existing.targetTitle = resolvedInput.title;
        existing.summary = `Create ${resolvedInput.tracker} issue: ${resolvedInput.title}`;
        existing.detail =
          resolvedInput.body === undefined ? null : truncate(resolvedInput.body, 280);
        existing.issueCreate = resolvedInput;
        existing.updatedSeq = inboxMutationSeq;
        return toInboxItemOf(existing);
      }
      const entry: InboxEntry = {
        id: newId,
        kind: "issue_create_confirm",
        dedupeKey,
        targetThreadId: resolvedInput.sourceThreadId ?? null,
        targetTitle: resolvedInput.title,
        laneThreadId,
        summary: `Create ${resolvedInput.tracker} issue: ${resolvedInput.title}`,
        detail: resolvedInput.body === undefined ? null : truncate(resolvedInput.body, 280),
        requestId: null,
        createdAtMs: atMs,
        resolvedAtMs: null,
        updatedSeq: inboxMutationSeq,
        issueCreate: resolvedInput,
      };
      inbox.push(entry);
      trimInbox();
      return toInboxItemOf(entry);
    });
    yield* notifyOverviewChanged;
    yield* persistInboxNow();
    return item;
  });

  const confirmIssueCreate: BotSupervisionLaneService["Service"]["confirmIssueCreate"] = Effect.fn(
    "BotSupervisionLaneService.confirmIssueCreate",
  )(function* (itemId) {
    yield* loadInbox();
    const claimed = yield* Effect.sync(() => {
      const entry = inbox.find((candidate) => candidate.id === itemId);
      if (
        entry === undefined ||
        entry.kind !== "issue_create_confirm" ||
        entry.resolvedAtMs !== null ||
        entry.issueCreate === undefined
      )
        return { tag: "missing" as const };
      if (issueCreateInFlight.has(entry.dedupeKey)) return { tag: "busy" as const };
      issueCreateInFlight.add(entry.dedupeKey);
      return { tag: "claimed" as const, dedupeKey: entry.dedupeKey, payload: entry.issueCreate };
    });
    if (claimed.tag !== "claimed")
      return failedIssueCreate(
        claimed.tag === "busy"
          ? "This issue proposal is already being created."
          : "This issue proposal is no longer pending.",
      );
    const result = yield* runIssueCreateProposal(claimed.payload).pipe(
      Effect.tap((value) => (value.ok ? resolveIssueCreateCards(claimed.payload) : Effect.void)),
      Effect.ensuring(releaseIssueCreate(claimed.dedupeKey)),
    );
    return result;
  });

  const stateFor = (targetThreadId: ThreadId, targetTitle: string): LaneState => {
    inboxMutationSeq += 1;
    const existing = lanes.get(targetThreadId);
    if (existing !== undefined) {
      existing.targetTitle = targetTitle;
      existing.updatedSeq = inboxMutationSeq;
      return existing;
    }
    const created: LaneState = {
      targetThreadId,
      laneThreadId: botLaneThreadIdFor(targetThreadId),
      targetTitle,
      bypassedEventCount: 0,
      escalatedEventCount: 0,
      lastEventAtMs: null,
      lastEventSummary: null,
      lanePath: null,
      updatedSeq: inboxMutationSeq,
    };
    lanes.set(targetThreadId, created);
    return created;
  };

  const laneWorkspace = Effect.fnUntraced(function* (botShell: OrchestrationV2ThreadShell) {
    if (botShell.worktreePath !== null) {
      return {
        projectId: botShell.projectId,
        workspaceDir: botShell.worktreePath,
        strategy: {
          type: "existing_worktree",
          worktreePath: botShell.worktreePath,
        } satisfies ThreadLaunchService.ThreadLaunchWorkspaceStrategy,
      };
    }
    const scratchRoot = yield* managedFolders.scratchRoot;
    const workspaceDir = resolveBotWorkspaceDir({
      path,
      scratchRoot: Option.getOrNull(scratchRoot),
      baseDir: config.baseDir,
    });
    return {
      projectId: botShell.projectId,
      workspaceDir,
      strategy: { type: "root" } satisfies ThreadLaunchService.ThreadLaunchWorkspaceStrategy,
    };
  });

  const dispatchThreadCommand = Effect.fnUntraced(function* (
    threadId: ThreadId,
    prefix: string,
    build: (commandId: CommandId) => OrchestrationV2ServerCommand,
  ) {
    const suffix = yield* randomId();
    return yield* threadManagement.dispatch(build(CommandId.make(`${prefix}:${suffix}`))).pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Bot supervision lane command failed", {
              threadId,
              prefix,
              cause,
            }).pipe(Effect.as(false)),
      ),
    );
  });

  const laneIntro = (input: {
    readonly targetThreadId: ThreadId;
    readonly targetTitle: string;
    readonly anchor: string | null;
    readonly autoRemediate: boolean;
  }): string =>
    [
      "You are the dedicated supervision lane for exactly one thread.",
      "",
      `- Supervised thread: ${String(input.targetThreadId)} ("${input.targetTitle}")`,
      "- Scope: only diagnose, repair, and report on this thread and its linked pull requests. Never supervise or message any other thread from this lane.",
      "- You own this single thread's completion gate checks, failure remediation, and watched-PR follow-up.",
      "- Stay silent during intermediate work: do not report progress or routine outcomes to the main Router.",
      '- Report to the main Router only through `t3_bot_lane_escalate` when the delivery gates are verified (`kind: "milestone_ready"`) or when a blocker needs a human decision (`kind: "blocker"`). Never message the main Router directly with `t3_thread_send`.',
      input.autoRemediate
        ? "- Remediation is enabled: verify delivery gates with `t3_thread_read` (tests/checks, code review, PR creation, and `watch_pull_request` coverage), diagnose with `pull_request_read`, then drive the coding thread with `t3_thread_send` (or launch a worktree fix thread on its branch) to fix and push. Never edit application code directly in this coordination workspace."
        : "- Remediation is disabled: verify and summarize outcomes only. Wait for the user's confirmation before changing code, pushing, or driving any remediation.",
      "- Read the lane state below before repeating any action with side effects.",
      "",
      input.anchor ?? "<lane_state_anchor>\n(no lane state was available)\n</lane_state_anchor>",
    ].join("\n");

  const laneEventText = (input: {
    readonly targetThreadId: ThreadId;
    readonly targetTitle: string;
    readonly summary: string;
    readonly outcome: "failed" | "updated" | "completed";
    readonly text: string;
    readonly autoRemediate: boolean;
  }): string =>
    [
      "[Supervision Lane] Event for your assigned thread only:",
      `- Thread: ${String(input.targetThreadId)} ("${input.targetTitle}")`,
      `- Outcome: ${input.outcome}`,
      `- Summary: ${input.summary}`,
      "",
      input.text,
      "",
      input.autoRemediate
        ? "Verify this one thread's delivery gates and drive remediation or follow-up as the outcome requires. Stay silent on intermediate progress; use `t3_bot_lane_escalate` once only for a verified `milestone_ready` or a `blocker` needing human confirmation. Do not supervise any other thread."
        : "Verify this one thread's outcome and summarize it only. Wait for the user's confirmation before any remediation; use `t3_bot_lane_escalate` once only for a verified `milestone_ready` or a `blocker` needing user confirmation. Do not supervise any other thread.",
    ].join("\n");

  const dispatchText = (input: {
    readonly targetThreadId: ThreadId;
    readonly targetTitle: string;
    readonly summary: string;
    readonly outcome: "failed" | "updated" | "completed";
    readonly text: string;
    readonly anchor: string | null;
    readonly autoRemediate: boolean;
  }): string =>
    input.anchor === null
      ? laneEventText(input)
      : [input.anchor, "", laneEventText(input)].join("\n");

  // Coalesces per-target lane file writes so router escalations never block MilestoneHub.
  const scheduleLaneSync = Effect.fnUntraced(function* (
    targetThreadId: ThreadId,
    laneThreadId: ThreadId,
  ) {
    pendingLaneSyncs.set(targetThreadId, laneThreadId);
    if (laneSyncInFlight.has(targetThreadId)) return;
    laneSyncInFlight.add(targetThreadId);
    yield* Effect.gen(function* () {
      while (true) {
        const nextLaneThreadId = pendingLaneSyncs.get(targetThreadId);
        if (nextLaneThreadId === undefined) {
          laneSyncInFlight.delete(targetThreadId);
          if (!pendingLaneSyncs.has(targetThreadId)) return;
          if (laneSyncInFlight.has(targetThreadId)) return;
          laneSyncInFlight.add(targetThreadId);
          continue;
        }
        pendingLaneSyncs.delete(targetThreadId);
        yield* laneStore
          .syncLane({
            threadId: targetThreadId,
            laneThreadId: nextLaneThreadId,
            flushReason: "router_escalation",
          })
          .pipe(Effect.ignore);
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Bot supervision lane background sync failed", {
              targetThreadId,
              cause,
            }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          laneSyncInFlight.delete(targetThreadId);
        }),
      ),
      Effect.forkIn(serviceScope, { startImmediately: true }),
    );
  });

  const readLaneShell = Effect.fnUntraced(function* (threadId: ThreadId) {
    return yield* projections
      .getThreadShell(threadId)
      .pipe(Effect.mapError((cause) => new BotLaneEnsureError({ reason: "launch_failed", cause })));
  });

  const alignExistingLaneModel = Effect.fnUntraced(function* (input: {
    readonly laneShell: OrchestrationV2ThreadShell;
    readonly botShell: OrchestrationV2ThreadShell;
    readonly settings: ServerSettings;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly projectId: ProjectId;
    readonly now: number;
  }) {
    const { laneShell, botShell, settings, providers, projectId, now } = input;
    const healthySelection: ModelSelection | null = resolveBotModelSelection({
      settings,
      providers,
      projectId,
      now,
      preferredSelection: settings.botLaneModelSelection ?? botShell.modelSelection,
    });
    if (
      healthySelection === null ||
      laneShell.activeRunId !== null ||
      (laneShell.activityRunStatus ?? null) !== null
    )
      return;
    const needsModelSwitch = !modelSelectionsEqual(laneShell.modelSelection, healthySelection);
    let modelSwitched = false;
    if (needsModelSwitch) {
      modelSwitched = yield* dispatchThreadCommand(laneShell.id, "bot-lane-model", (commandId) => ({
        type: modelSelectionCommandType(
          laneShell.providerInstanceId as ProviderInstanceId,
          healthySelection,
        ),
        commandId,
        threadId: laneShell.id,
        modelSelection: healthySelection,
      }));
      if (!modelSwitched) return;
      const targetRuntimeMode = resolveRuntimeModeForProvider(
        laneShell.runtimeMode,
        providers,
        healthySelection,
      );
      if (targetRuntimeMode !== laneShell.runtimeMode) {
        yield* dispatchThreadCommand(laneShell.id, "bot-lane-runtime-mode", (commandId) => ({
          type: "thread.runtime-mode.set",
          commandId,
          threadId: laneShell.id,
          runtimeMode: targetRuntimeMode,
        }));
      }
    }
    if (typeof projections.getThreadRecords === "function") {
      const runRecords = yield* projections
        .getThreadRecords(laneShell.id, ["runs"], {
          runStatuses: ["queued"],
          includeLatestExecutedRun: true,
        })
        .pipe(Effect.orElseSucceed(() => null));
      const hasHeldQueuedRun =
        runRecords !== null &&
        runRecords.runs.some((run) => run.status === "queued" && run.queueHeld === true);
      if (hasHeldQueuedRun) {
        const latestExecuted = latestExecutedRun(runRecords.runs);
        const canResumeFailureHold =
          latestExecuted?.status === "failed" &&
          (modelSwitched || latestExecuted.providerInstanceId !== healthySelection.instanceId);
        const canResumePreStartProviderHold =
          latestExecuted === null &&
          modelSwitched &&
          laneShell.providerInstanceId !== healthySelection.instanceId;
        if (canResumeFailureHold || canResumePreStartProviderHold) {
          yield* dispatchThreadCommand(laneShell.id, "bot-lane-queue-resume", (commandId) => ({
            type: "queue.resume",
            commandId,
            threadId: laneShell.id,
          }));
        }
      }
    }
  });

  const ensureLaneInternal = Effect.fn("BotSupervisionLaneService.ensureLaneInternal")(function* (
    input: BotLaneEnsureInput & {
      readonly sendPromptIfExisting?: boolean;
      readonly autoRemediate?: boolean;
    },
  ) {
    return yield* laneEnsureMutex.withPermit(
      Effect.gen(function* () {
        const settings = yield* serverSettings.getSettings.pipe(
          Effect.mapError((cause) => new BotLaneEnsureError({ reason: "launch_failed", cause })),
        );
        if (!settings.botEnabled) {
          return yield* new BotLaneEnsureError({ reason: "disabled" });
        }
        const botThreadId = settings.botThreadId;
        if (botThreadId === null) {
          return yield* new BotLaneEnsureError({ reason: "not_supervised" });
        }
        const targetShell = yield* readLaneShell(input.targetThreadId);
        if (targetShell === null || targetShell.deletedAt !== null) {
          return yield* new BotLaneEnsureError({ reason: "not_found" });
        }
        if (!isSupervisedTarget(targetShell, settings)) {
          return yield* new BotLaneEnsureError({ reason: "not_supervised" });
        }
        const botShell = yield* readLaneShell(botThreadId);
        if (botShell === null || botShell.deletedAt !== null || botShell.archivedAt !== null) {
          return yield* new BotLaneEnsureError({ reason: "unavailable" });
        }

        const state = stateFor(input.targetThreadId, targetShell.title);
        const laneThreadId = state.laneThreadId;
        const laneShell = yield* readLaneShell(laneThreadId);
        const exists = laneShell !== null && laneShell.deletedAt === null;
        const workspace = yield* laneWorkspace(botShell).pipe(
          Effect.mapError((cause) => new BotLaneEnsureError({ reason: "launch_failed", cause })),
        );
        yield* fileSystem
          .makeDirectory(workspace.workspaceDir, { recursive: true })
          .pipe(
            Effect.mapError((cause) => new BotLaneEnsureError({ reason: "launch_failed", cause })),
          );

        const lanePath = yield* laneStore
          .lanePathFor(input.targetThreadId)
          .pipe(
            Effect.mapError((cause) => new BotLaneEnsureError({ reason: "launch_failed", cause })),
          );
        inboxMutationSeq += 1;
        state.lanePath = lanePath;
        state.updatedSeq = inboxMutationSeq;
        lanes.set(input.targetThreadId, state);
        yield* laneStore.syncLane({
          threadId: input.targetThreadId,
          shell: targetShell,
          laneThreadId,
          flushReason: "lane_bind",
        });

        const providers = yield* providerRegistry.getProviders.pipe(
          Effect.mapError((cause) => new BotLaneEnsureError({ reason: "launch_failed", cause })),
        );
        const { settings: projectSettings } = resolveProjectSettings(settings, workspace.projectId);

        if (!exists) {
          const modelSelection = resolveBotModelSelection({
            settings,
            providers,
            projectId: workspace.projectId,
            now: yield* nowMs(),
            preferredSelection: settings.botLaneModelSelection ?? botShell.modelSelection,
          });
          if (modelSelection === null) {
            return yield* new BotLaneEnsureError({ reason: "unavailable" });
          }
          const runtimeMode = resolveRuntimeModeForProvider(
            projectSettings.defaultRuntimeMode,
            providers,
            modelSelection,
          );
          const anchor = yield* laneStore
            .buildRecoveryAnchor(input.targetThreadId)
            .pipe(Effect.orElseSucceed(() => null));
          // A prompt never replaces the charter: the lane must keep its binding, scope, and
          // recovery anchor before the first instruction it receives.
          const intro = laneIntro({
            targetThreadId: input.targetThreadId,
            targetTitle: targetShell.title,
            anchor,
            autoRemediate: input.autoRemediate ?? settings.botAutoRemediate,
          });
          const text =
            input.prompt === undefined
              ? intro
              : [intro, "", "## Instruction", "", input.prompt].join("\n");
          const launchId = yield* randomId();
          yield* threadLaunch
            .launch({
              commandId: CommandId.make(`bot-lane-launch:${launchId}`),
              threadId: laneThreadId,
              projectId: workspace.projectId,
              title: `Lane: ${targetShell.title}`.slice(0, 200),
              titleRenamed: true,
              modelSelection,
              runtimeMode,
              interactionMode: "default",
              workspaceStrategy: workspace.strategy,
              initialMessage: {
                messageId: MessageId.make(`bot-lane-init:${launchId}`),
                text,
                attachments: [],
              },
              createdBy: "agent",
              creationSource: "server",
            })
            .pipe(
              Effect.mapError(
                (cause) => new BotLaneEnsureError({ reason: "launch_failed", cause }),
              ),
            );
          yield* dispatchThreadCommand(laneThreadId, "bot-lane-auto-settle", (commandId) => ({
            type: "thread.auto-settle.set",
            commandId,
            threadId: laneThreadId,
            enabled: false,
          }));
          return {
            projectId: workspace.projectId,
            targetThreadId: input.targetThreadId,
            laneThreadId,
            created: true,
            lanePath,
          } satisfies BotLaneEnsureResult;
        }

        if (laneShell.archivedAt !== null) {
          yield* dispatchThreadCommand(laneThreadId, "bot-lane-unarchive", (commandId) => ({
            type: "thread.unarchive",
            commandId,
            threadId: laneThreadId,
          }));
        }
        if (laneShell.settledOverride === "settled") {
          yield* dispatchThreadCommand(laneThreadId, "bot-lane-unsettle", (commandId) => ({
            type: "thread.unsettle",
            commandId,
            threadId: laneThreadId,
            reason: "user",
          }));
        }
        const expectedTitle = `Lane: ${targetShell.title}`.slice(0, 200);
        if (laneShell.title !== expectedTitle) {
          yield* dispatchThreadCommand(laneThreadId, "bot-lane-title", (commandId) => ({
            type: "thread.metadata.update",
            commandId,
            threadId: laneThreadId,
            title: expectedTitle,
          }));
        }

        yield* alignExistingLaneModel({
          laneShell,
          botShell,
          settings,
          providers,
          projectId: workspace.projectId,
          now: yield* nowMs(),
        });

        if (input.prompt !== undefined && input.sendPromptIfExisting !== false) {
          const sendId = yield* randomId();
          yield* threadManagement
            .sendToThread({
              projectId: workspace.projectId,
              threadId: laneThreadId,
              commandId: CommandId.make(`bot-lane-send:${sendId}`),
              messageId: MessageId.make(`bot-lane-msg:${sendId}`),
              text: input.prompt,
              attachments: [],
              mode: "queue",
              createdBy: "agent",
              creationSource: "server",
            })
            .pipe(
              Effect.mapError(
                (cause) => new BotLaneEnsureError({ reason: "launch_failed", cause }),
              ),
            );
        }

        return {
          projectId: workspace.projectId,
          targetThreadId: input.targetThreadId,
          laneThreadId,
          created: false,
          lanePath,
        } satisfies BotLaneEnsureResult;
      }),
    );
  });

  const ensureLane: BotSupervisionLaneService["Service"]["ensureLane"] = Effect.fn(
    "BotSupervisionLaneService.ensureLane",
  )(function* (input) {
    return yield* ensureLaneInternal({ ...input, sendPromptIfExisting: true });
  });

  const syncLaneModels: BotSupervisionLaneService["Service"]["syncLaneModels"] = Effect.fn(
    "BotSupervisionLaneService.syncLaneModels",
  )(function* (targetThreadId) {
    yield* laneEnsureMutex.withPermit(
      Effect.gen(function* () {
        const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
        if (!settings?.botEnabled || settings.botThreadId === null) return;
        const botShell = yield* projections
          .getThreadShell(settings.botThreadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (botShell === null || botShell.deletedAt !== null || botShell.archivedAt !== null) {
          return;
        }
        const providers = yield* providerRegistry.getProviders.pipe(
          Effect.orElseSucceed(() => null),
        );
        if (providers === null) return;
        const now = yield* nowMs();
        if (targetThreadId !== undefined) {
          const targetShell = yield* projections
            .getThreadShell(targetThreadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (
            targetShell === null ||
            !isSupervisedTarget(targetShell, settings) ||
            isSettledTarget(targetShell)
          ) {
            return;
          }
          const laneShell = yield* projections
            .getThreadShell(botLaneThreadIdFor(targetThreadId))
            .pipe(Effect.orElseSucceed(() => null));
          if (
            laneShell === null ||
            laneShell.deletedAt !== null ||
            laneShell.archivedAt !== null ||
            isSettledTarget(laneShell)
          ) {
            return;
          }
          yield* alignExistingLaneModel({
            laneShell,
            botShell,
            settings,
            providers,
            projectId: botShell.projectId,
            now,
          });
          return;
        }
        const snapshot = yield* projections
          .getShellSnapshot({ location: "active" })
          .pipe(Effect.orElseSucceed(() => null));
        if (snapshot === null) return;
        const byId = new Map(snapshot.threads.map((shell) => [shell.id, shell]));
        for (const shell of snapshot.threads) {
          if (
            !isBotLaneThreadId(shell.id) ||
            shell.deletedAt !== null ||
            shell.archivedAt !== null ||
            isSettledTarget(shell)
          ) {
            continue;
          }
          const targetId = botLaneTargetThreadId(shell.id);
          if (targetId === null) continue;
          const targetShell = byId.get(targetId);
          if (
            targetShell === undefined ||
            !isSupervisedTarget(targetShell, settings) ||
            isSettledTarget(targetShell)
          ) {
            continue;
          }
          yield* alignExistingLaneModel({
            laneShell: shell,
            botShell,
            settings,
            providers,
            projectId: botShell.projectId,
            now,
          });
        }
      }),
    );
  });

  const bumpBypassed = Effect.fnUntraced(function* (input: {
    readonly targetThreadId: ThreadId;
    readonly targetTitle: string;
    readonly summary: string;
  }) {
    const atMs = yield* nowMs();
    yield* Effect.sync(() => {
      const state = stateFor(input.targetThreadId, input.targetTitle);
      state.bypassedEventCount += 1;
      state.lastEventAtMs = atMs;
      state.lastEventSummary = truncate(input.summary, 280);
      totalBypassedEventCount += 1;
    });
  });

  const dispatchToLane: BotSupervisionLaneService["Service"]["dispatchToLane"] = Effect.fn(
    "BotSupervisionLaneService.dispatchToLane",
  )(function* (input) {
    const targetThreadId = targetThreadIdOf(input.targetThreadId);
    const shell = yield* projections
      .getThreadShell(targetThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell === null || shell.deletedAt !== null) return false;

    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (settings === null) return false;
    const autoRemediate = input.autoRemediate ?? settings.botAutoRemediate;

    const eventText = laneEventText({
      targetThreadId,
      targetTitle: shell.title,
      summary: input.summary,
      outcome: input.outcome,
      text: input.text,
      autoRemediate,
    });
    // A launch delivers the event as its single initial message; an existing lane gets a queued
    // follow-up instead. This keeps lazy creation to exactly one LLM run.
    const ensured = yield* ensureLaneInternal({
      targetThreadId,
      prompt: eventText,
      sendPromptIfExisting: false,
      autoRemediate,
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Bot supervision lane ensure failed", {
          targetThreadId,
          reason: error.reason,
        }).pipe(Effect.as(null)),
      ),
    );
    if (ensured === null) return false;

    if (ensured.created) {
      // The event rode along with lane creation.
      yield* bumpBypassed({
        targetThreadId,
        targetTitle: shell.title,
        summary: input.summary,
      });
      yield* resolveInboxItems({
        targetThreadId,
        kinds: ["lane_attention"],
        dedupeKeyPrefixes: [botLaneDispatchFailedDedupeKey(targetThreadId)],
      });
      return true;
    }

    // The lane is a persistent session; the recovery anchor is delivered on creation and after
    // compaction/watchdog recovery, never repeated on routine follow-ups.
    const text = dispatchText({
      targetThreadId,
      targetTitle: shell.title,
      summary: input.summary,
      outcome: input.outcome,
      text: input.text,
      anchor: null,
      autoRemediate,
    });
    const sendId = yield* randomId();
    return yield* threadManagement
      .sendToThread({
        projectId: ensured.projectId,
        threadId: ensured.laneThreadId,
        commandId: CommandId.make(`bot-lane-dispatch:${ensured.laneThreadId}:${sendId}`),
        messageId: MessageId.make(`bot-lane-dispatch-msg:${ensured.laneThreadId}:${sendId}`),
        text,
        attachments: [],
        notification: {
          source: {
            kind: "monitor",
            ...(input.completedRun === undefined ? {} : { completedRuns: [input.completedRun] }),
          },
          outcome: input.outcome,
          summary: TrimmedNonEmptyString.make(truncate(input.summary, 280)),
        },
        mode: "queue",
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Bot supervision lane dispatch failed", {
                targetThreadId,
                laneThreadId: ensured.laneThreadId,
                cause,
              }).pipe(Effect.as(false)),
        ),
        Effect.tap((delivered) =>
          delivered
            ? bumpBypassed({
                targetThreadId,
                targetTitle: shell.title,
                summary: input.summary,
              }).pipe(
                Effect.andThen(
                  resolveInboxItems({
                    targetThreadId,
                    kinds: ["lane_attention"],
                    dedupeKeyPrefixes: [botLaneDispatchFailedDedupeKey(targetThreadId)],
                  }),
                ),
              )
            : Effect.void,
        ),
      );
  });

  const recordBypassedEvent: BotSupervisionLaneService["Service"]["recordBypassedEvent"] =
    Effect.fn("BotSupervisionLaneService.recordBypassedEvent")(function* (input) {
      const targetThreadId = targetThreadIdOf(input.targetThreadId);
      const shell = yield* projections
        .getThreadShell(targetThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      yield* bumpBypassed({
        targetThreadId,
        targetTitle: shell?.title ?? String(targetThreadId),
        summary: input.summary,
      });
    });

  const trimInbox = () => {
    if (inbox.length <= MAX_INBOX_ITEMS) return;
    let excess = inbox.length - MAX_INBOX_ITEMS;
    const remove = new Set<string>();
    for (const entry of inbox) {
      if (excess <= 0) break;
      if (entry.resolvedAtMs !== null) {
        remove.add(entry.id);
        excess -= 1;
      }
    }
    if (excess > 0) {
      const unresolvedByLowestPriority = inbox
        .filter((entry) => !remove.has(entry.id) && entry.resolvedAtMs === null)
        .toSorted(
          (left, right) =>
            BOT_ROUTER_INBOX_KIND_PRIORITY[right.kind] -
              BOT_ROUTER_INBOX_KIND_PRIORITY[left.kind] ||
            left.createdAtMs - right.createdAtMs ||
            left.updatedSeq - right.updatedSeq,
        );
      for (const entry of unresolvedByLowestPriority) {
        if (excess <= 0) break;
        remove.add(entry.id);
        excess -= 1;
      }
    }
    if (excess > 0) {
      for (const entry of inbox) {
        if (excess <= 0) break;
        if (remove.has(entry.id)) continue;
        remove.add(entry.id);
        excess -= 1;
      }
    }
    for (let index = inbox.length - 1; index >= 0; index -= 1) {
      const entry = inbox[index]!;
      if (remove.has(entry.id)) inbox.splice(index, 1);
    }
  };

  const recordEscalation: BotSupervisionLaneService["Service"]["recordEscalation"] = Effect.fn(
    "BotSupervisionLaneService.recordEscalation",
  )(function* (input) {
    const targetThreadId = targetThreadIdOf(input.targetThreadId);
    // Approvals and questions are derived live from pending runtime requests; this call only
    // signals connected clients to refresh the Router overview.
    if (input.kind === "approval" || input.kind === "user_input") {
      yield* notifyOverviewChanged;
      return;
    }
    yield* loadInbox();
    const atMs = yield* nowMs();
    const newId = yield* nextInboxId();
    const syncLaneThreadId = yield* Effect.sync(() => {
      const dedupeKey =
        input.dedupeKey ??
        `${input.kind}\0${String(targetThreadId)}\0${String(input.requestId ?? input.summary)}`;
      const existing = inbox.find(
        (entry) => entry.dedupeKey === dedupeKey && entry.resolvedAtMs === null,
      );
      const nextDetail = input.detail ?? null;
      if (
        existing !== undefined &&
        existing.targetTitle === input.targetTitle &&
        existing.summary === input.summary &&
        existing.detail === nextDetail &&
        sameWatchdogPayload(existing.watchdog, input.watchdog)
      ) {
        return null;
      }
      const state = stateFor(targetThreadId, input.targetTitle);
      state.escalatedEventCount += 1;
      totalEscalatedEventCount += 1;
      state.lastEventAtMs = atMs;
      state.lastEventSummary = truncate(input.summary, 280);
      if (existing !== undefined) {
        existing.targetTitle = input.targetTitle;
        existing.summary = input.summary;
        existing.detail = nextDetail;
        existing.watchdog = input.watchdog;
        existing.createdAtMs = atMs;
        existing.updatedSeq = state.updatedSeq;
        return state.laneThreadId;
      }
      inbox.push({
        id: newId,
        kind: input.kind,
        dedupeKey,
        targetThreadId,
        targetTitle: input.targetTitle,
        laneThreadId: state.laneThreadId,
        summary: input.summary,
        detail: nextDetail,
        requestId: input.requestId ?? null,
        createdAtMs: atMs,
        resolvedAtMs: null,
        updatedSeq: state.updatedSeq,
        ...(input.watchdog === undefined ? {} : { watchdog: input.watchdog }),
      });
      trimInbox();
      return state.laneThreadId;
    });
    if (syncLaneThreadId === null) return;
    yield* notifyOverviewChanged;
    yield* schedulePersistInbox();
    // A milestone or escalation is worth flushing so a later recovery anchor sees it.
    yield* scheduleLaneSync(targetThreadId, syncLaneThreadId);
  });

  const rememberLaneEscalation = (key: string, token: string) => {
    lastEscalatedByKey.delete(key);
    lastEscalatedByKey.set(key, token);
    if (lastEscalatedByKey.size > MAX_LANE_ESCALATION_TOKENS) {
      const oldest = lastEscalatedByKey.keys().next().value;
      if (oldest !== undefined) lastEscalatedByKey.delete(oldest);
    }
  };

  const escalateFromLane: BotSupervisionLaneService["Service"]["escalateFromLane"] = Effect.fn(
    "BotSupervisionLaneService.escalateFromLane",
  )(function* (input) {
    if (!isBotLaneThreadId(input.laneThreadId)) {
      return {
        escalated: false,
        reason: "invalid_lane",
        targetThreadId: null,
        message: "Only a supervision lane can escalate to the Bot router.",
      } satisfies BotLaneEscalateResult;
    }
    const targetThreadId = botLaneTargetThreadId(input.laneThreadId);
    if (targetThreadId === null) {
      return {
        escalated: false,
        reason: "invalid_lane",
        targetThreadId: null,
        message: "Only a supervision lane can escalate to the Bot router.",
      } satisfies BotLaneEscalateResult;
    }

    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!settings?.botEnabled) {
      return {
        escalated: false,
        reason: "disabled",
        targetThreadId,
        message: "Bot is turned off on this machine.",
      } satisfies BotLaneEscalateResult;
    }
    if (settings.botThreadId === null) {
      return {
        escalated: false,
        reason: "unavailable",
        targetThreadId,
        message: "The Bot router is unavailable.",
      } satisfies BotLaneEscalateResult;
    }
    const botThreadId = settings.botThreadId;

    const targetShell = yield* projections
      .getThreadShell(targetThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (targetShell === null || !isSupervisedTarget(targetShell, settings)) {
      return {
        escalated: false,
        reason: "not_supervised",
        targetThreadId,
        message: `Thread "${String(targetThreadId)}" is not supervised by the Bot.`,
      } satisfies BotLaneEscalateResult;
    }
    if (isSettledTarget(targetShell)) {
      return {
        escalated: false,
        reason: "superseded",
        targetThreadId,
        message: `Thread "${targetShell.title}" is already settled; this escalation is outdated.`,
      } satisfies BotLaneEscalateResult;
    }
    const botShell = yield* projections
      .getThreadShell(botThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (botShell === null || botShell.deletedAt !== null || botShell.archivedAt !== null) {
      return {
        escalated: false,
        reason: "unavailable",
        targetThreadId,
        message: "The Bot router thread is unavailable.",
      } satisfies BotLaneEscalateResult;
    }

    const effectiveRunId = input.sourceRunId ?? targetShell.activeRunId ?? targetShell.latestRunId;
    if (input.kind === "milestone_ready") {
      const superseded =
        targetShell.activeRunId !== null ||
        (effectiveRunId !== null &&
          targetShell.latestRunId !== null &&
          targetShell.latestRunId !== effectiveRunId) ||
        backgroundWorkHoldsCompletion(targetShell.pendingBackgroundTasks ?? []) ||
        monitorHoldsWakeCompletion(targetShell) ||
        (targetShell.runningSubagentCount ?? 0) > 0 ||
        targetShell.blockedOnThreadWait === true;
      if (superseded) {
        return {
          escalated: false,
          reason: "superseded",
          targetThreadId,
          message: `Thread "${targetShell.title}" has newer or active work; this milestone is outdated.`,
        } satisfies BotLaneEscalateResult;
      }
    }

    const summaryText = truncate(input.summary, 280) || `Update on "${targetShell.title}"`;
    const dedupeBase = `${String(targetThreadId)}\0${input.kind}`;
    const token = effectiveRunId !== null ? String(effectiveRunId) : truncate(summaryText, 120);
    const inFlightKey = `${dedupeBase}\0${token}`;
    const duplicate = yield* Effect.sync(() => {
      if (
        lastEscalatedByKey.get(dedupeBase) === token ||
        laneEscalationsInFlight.has(inFlightKey)
      ) {
        return true;
      }
      laneEscalationsInFlight.add(inFlightKey);
      return false;
    });
    if (duplicate) {
      return {
        escalated: false,
        reason: "duplicate",
        targetThreadId,
        message: "This escalation was already sent for the current run.",
      } satisfies BotLaneEscalateResult;
    }

    if (input.kind === "milestone_ready") {
      return yield* Effect.gen(function* () {
        rememberLaneEscalation(dedupeBase, token);
        // A verified milestone supersedes stale lane-attention cards for this target.
        yield* resolveInboxItems({
          targetThreadId,
          kinds: ["lane_attention"],
        });
        yield* recordEscalation({
          kind: "milestone_ready",
          targetThreadId,
          targetTitle: targetShell.title,
          summary: summaryText,
          detail:
            effectiveRunId !== null
              ? String(effectiveRunId)
              : input.detail
                ? truncate(input.detail, 600)
                : null,
          dedupeKey: `${String(targetThreadId)}\0milestone_ready`,
        });
        return {
          escalated: true,
          reason: "escalated",
          targetThreadId,
          message: "Recorded the verified milestone in the Bot router inbox.",
        } satisfies BotLaneEscalateResult;
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            laneEscalationsInFlight.delete(inFlightKey);
          }),
        ),
      );
    }

    return yield* Effect.gen(function* () {
      const environmentId = Option.isSome(serverEnvironment)
        ? yield* serverEnvironment.value.getEnvironmentId
        : null;
      const threadLink = formatThreadLink(
        { environmentId, threadId: targetThreadId },
        targetShell.title,
      );
      const lines = [
        "Supervision lane blocker:",
        "",
        `- Thread: ${threadLink} (${String(targetThreadId)})`,
        `- Summary: ${summaryText}`,
        ...(input.detail ? [`- Detail: ${truncate(input.detail, 600)}`] : []),
        "",
        "Present this blocker to the user immediately with the thread link and ask for direction. Do not wake or message the supervision lane again.",
      ];
      const suffix = yield* randomId();
      const dispatched = yield* threadManagement
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`server:bot-lane-escalate:${targetThreadId}:${suffix}`),
          threadId: botThreadId,
          messageId: MessageId.make(`message:bot-lane-escalate:${targetThreadId}:${suffix}`),
          text: lines.join("\n"),
          notification: {
            source: { kind: "monitor" },
            outcome: "failed",
            summary: TrimmedNonEmptyString.make(summaryText),
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.as(true),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot lane escalation dispatch failed", {
                  targetThreadId,
                  kind: input.kind,
                  cause,
                }).pipe(Effect.as(false)),
          ),
        );
      if (!dispatched) {
        return {
          escalated: false,
          reason: "dispatch_failed",
          targetThreadId,
          message: "Could not deliver the escalation to the Bot router.",
        } satisfies BotLaneEscalateResult;
      }
      rememberLaneEscalation(dedupeBase, token);
      yield* resolveInboxItems({
        targetThreadId,
        kinds: ["lane_attention"],
        dedupeKeyPrefixes: [botLaneDispatchFailedDedupeKey(targetThreadId)],
      });
      yield* recordEscalation({
        kind: "lane_attention",
        targetThreadId,
        targetTitle: targetShell.title,
        summary: summaryText,
        detail: input.detail
          ? truncate(input.detail, 600)
          : effectiveRunId !== null
            ? String(effectiveRunId)
            : null,
        dedupeKey: `${String(targetThreadId)}\0lane_blocker\0${token}`,
      });
      return {
        escalated: true,
        reason: "escalated",
        targetThreadId,
        message: "Reported the blocker to the Bot router.",
      } satisfies BotLaneEscalateResult;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          laneEscalationsInFlight.delete(inFlightKey);
        }),
      ),
    );
  });

  const resolveInboxItems: BotSupervisionLaneService["Service"]["resolveInboxItems"] = Effect.fn(
    "BotSupervisionLaneService.resolveInboxItems",
  )(function* (input) {
    const targetThreadId = targetThreadIdOf(input.targetThreadId);
    const matches = (entry: InboxEntry) =>
      entry.resolvedAtMs === null &&
      entry.targetThreadId === targetThreadId &&
      (input.kinds === undefined || input.kinds.includes(entry.kind)) &&
      (input.requestId === undefined || entry.requestId === input.requestId) &&
      (input.dedupeKey === undefined || entry.dedupeKey === input.dedupeKey) &&
      (input.detail === undefined || entry.detail === input.detail) &&
      (input.excludeDetail === undefined || entry.detail !== input.excludeDetail) &&
      (input.excludeDedupeKeys === undefined ||
        !input.excludeDedupeKeys.includes(entry.dedupeKey)) &&
      (input.createdAtOrBeforeMs === undefined || entry.createdAtMs <= input.createdAtOrBeforeMs) &&
      (input.terminalPullRequestRefs === undefined ||
        detailMatchesTerminalPullRequestRefs(entry.detail, input.terminalPullRequestRefs)) &&
      (input.excludeDedupeKeyPrefixes === undefined ||
        !input.excludeDedupeKeyPrefixes.some((prefix) => entry.dedupeKey.startsWith(prefix))) &&
      (input.dedupeKeyPrefixes === undefined ||
        input.dedupeKeyPrefixes.some((prefix) => entry.dedupeKey.startsWith(prefix)));
    yield* loadInbox();
    const liveDerivedKinds = input.kinds?.some(
      (kind) => kind === "approval" || kind === "user_input",
    );
    if (!inbox.some(matches)) {
      if (liveDerivedKinds === true) yield* notifyOverviewChanged;
      return;
    }
    const resolvedAtMs = yield* nowMs();
    for (const entry of inbox) {
      if (matches(entry)) entry.resolvedAtMs = resolvedAtMs;
    }
    yield* notifyOverviewChanged;
    yield* schedulePersistInbox();
  });

  const dismissInboxItem: BotSupervisionLaneService["Service"]["dismissInboxItem"] = Effect.fn(
    "BotSupervisionLaneService.dismissInboxItem",
  )(function* (itemId) {
    // A triage card lives in the persisted triage state, so dismissing it must be as permanent as
    // its Ignore button; otherwise the next sweep would put the same card back.
    if (itemId.startsWith("triage:")) {
      const result = Option.isSome(triage)
        ? yield* triage.value.ignoreProposal(itemId)
        : ({ ok: false } satisfies BotRouterDismissInboxItemResult);
      if (result.ok) yield* notifyOverviewChanged;
      return result;
    }
    yield* loadInbox();
    const atMs = yield* nowMs();
    const result = yield* Effect.sync(() => {
      const entry = inbox.find((candidate) => candidate.id === itemId);
      if (entry === undefined || entry.resolvedAtMs !== null) {
        return { ok: false } satisfies BotRouterDismissInboxItemResult;
      }
      entry.resolvedAtMs = atMs;
      return { ok: true } satisfies BotRouterDismissInboxItemResult;
    });
    if (result.ok) {
      yield* notifyOverviewChanged;
      yield* persistInboxNow();
    }
    return result;
  });

  const dismissInboxItems: BotSupervisionLaneService["Service"]["dismissInboxItems"] = Effect.fn(
    "BotSupervisionLaneService.dismissInboxItems",
  )(function* (itemIds) {
    yield* loadInbox();
    const uniqueIds = [...new Set(itemIds)];
    const dismissedIds: Array<typeof TrimmedNonEmptyString.Type> = [];
    const failedIds: Array<typeof TrimmedNonEmptyString.Type> = [];
    const atMs = yield* nowMs();
    let persistedInboxChanged = false;
    for (const itemId of uniqueIds) {
      if (itemId.startsWith("triage:")) {
        if (Option.isSome(triage)) {
          const outcome = yield* triage.value.ignoreProposal(itemId).pipe(
            Effect.map((result) => ({ ok: result.ok, failed: false })),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("Bot batch dismiss failed for triage proposal", {
                    itemId,
                    cause,
                  }).pipe(Effect.as({ ok: false, failed: true })),
            ),
          );
          if (outcome.ok) {
            dismissedIds.push(TrimmedNonEmptyString.make(itemId));
          } else if (outcome.failed) {
            failedIds.push(TrimmedNonEmptyString.make(itemId));
          }
        }
        continue;
      }
      const entry = inbox.find((candidate) => candidate.id === itemId);
      if (entry !== undefined && entry.resolvedAtMs === null) {
        entry.resolvedAtMs = atMs;
        dismissedIds.push(TrimmedNonEmptyString.make(itemId));
        persistedInboxChanged = true;
      }
    }
    if (dismissedIds.length > 0) yield* notifyOverviewChanged;
    if (persistedInboxChanged) yield* persistInboxNow();
    return {
      ok: dismissedIds.length > 0 && failedIds.length === 0,
      dismissedCount: NonNegativeInt.make(dismissedIds.length),
      dismissedIds,
      ...(failedIds.length > 0 ? { failedIds } : {}),
    } satisfies BotRouterDismissInboxItemsResult;
  });

  const actOnTriageProposal: BotSupervisionLaneService["Service"]["actOnTriageProposal"] =
    Effect.fn("BotSupervisionLaneService.actOnTriageProposal")(function* (input) {
      if (Option.isNone(triage)) {
        return {
          ok: false,
          action: input.action,
          threadId: null,
          laneThreadId: null,
          workItemId: null,
          clarificationPrompt: null,
          message: "Issue triage is unavailable in this environment.",
        } satisfies BotRouterActOnTriageResult;
      }
      const result = yield* triage.value.actOnProposal(input.itemId, input.action, {
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
        ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
      });
      if (!result.ok) return result;
      yield* notifyOverviewChanged;
      if (
        (result.action !== "start_lane" && result.action !== "continue_thread") ||
        result.threadId === null
      )
        return result;
      const ensured = yield* ensureLane({ targetThreadId: result.threadId }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Bot triage lane ensure failed", {
            threadId: result.threadId,
            reason: error.reason,
          }).pipe(Effect.as(null)),
        ),
      );
      return ensured === null ? result : { ...result, laneThreadId: ensured.laneThreadId };
    });

  const toInboxItemOf = (
    entry: InboxEntry,
    byId?: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
  ): BotRouterInboxItem => {
    const liveTitle =
      byId !== undefined && entry.targetThreadId !== null && usesLiveThreadTitle(entry.kind)
        ? byId.get(entry.targetThreadId)?.title.trim()
        : undefined;
    const targetTitle =
      liveTitle !== undefined && liveTitle.length > 0 ? liveTitle : entry.targetTitle;
    return {
      id: entry.id,
      kind: entry.kind,
      targetThreadId: entry.targetThreadId,
      targetTitle,
      laneThreadId: entry.laneThreadId,
      summary: entry.summary,
      detail: entry.detail,
      requestId: entry.requestId,
      createdAt: IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(entry.createdAtMs))),
      resolvedAt:
        entry.resolvedAtMs === null
          ? null
          : IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(entry.resolvedAtMs))),
      ...(entry.delivery === undefined ? {} : { delivery: entry.delivery }),
      ...(entry.issueCreate === undefined ? {} : { issueCreate: entry.issueCreate }),
      ...(entry.watchdog === undefined ? {} : { watchdog: entry.watchdog }),
    };
  };

  const laneSummaryFor = Effect.fnUntraced(function* (
    shell: OrchestrationV2ThreadShell,
    byId: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
    laneSnapshots: ReadonlyMap<ThreadId, Readonly<LaneState>>,
  ) {
    const laneThreadId = botLaneThreadIdFor(shell.id);
    const laneShell =
      byId.get(laneThreadId) ??
      (yield* projections.getThreadShell(laneThreadId).pipe(Effect.orElseSucceed(() => null)));
    const state = laneSnapshots.get(shell.id);
    const lanePath =
      state?.lanePath ??
      (yield* laneStore.lanePathFor(shell.id).pipe(Effect.orElseSucceed(() => null)));
    const pendingBackgroundTasks = shell.pendingBackgroundTasks ?? [];
    const targetHasPendingApprovals =
      shell.pendingRuntimeRequest !== null &&
      shell.pendingRuntimeRequest.kind !== "user_input" &&
      shell.pendingRuntimeRequest.kind !== "auth_refresh";
    const targetHasPendingUserInput =
      shell.pendingRuntimeRequest?.kind === "user_input" ||
      backgroundWorkNeedsUserAction(pendingBackgroundTasks);
    const targetStatus =
      shell.activityRunStatus ??
      (backgroundWorkHoldsCompletion(pendingBackgroundTasks) && shell.status !== "failed"
        ? "waiting"
        : shell.status);
    const laneExists = laneShell !== null && laneShell.deletedAt === null;
    return {
      targetThreadId: shell.id,
      laneThreadId,
      targetTitle: shell.title,
      laneStatus: (laneExists
        ? (laneShell.activityRunStatus ?? laneShell.status)
        : null) as OrchestrationV2ShellThreadStatus | null,
      laneExists,
      bypassedEventCount: NonNegativeInt.make(state?.bypassedEventCount ?? 0),
      escalatedEventCount: NonNegativeInt.make(state?.escalatedEventCount ?? 0),
      lastEventAt:
        state?.lastEventAtMs === null || state?.lastEventAtMs === undefined
          ? null
          : IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(state.lastEventAtMs))),
      lastEventSummary: state?.lastEventSummary ?? null,
      lanePath,
      targetStatus,
      targetHasPendingApprovals,
      targetHasPendingUserInput,
    } satisfies BotSupervisionLaneSummary;
  });

  const derivePendingRequestItem = Effect.fnUntraced(function* (input: {
    readonly supervisedShell: OrchestrationV2ThreadShell;
    readonly requestThreadId: ThreadId;
    readonly pending: NonNullable<OrchestrationV2ThreadShell["pendingRuntimeRequest"]>;
    readonly laneThreadId: ThreadId;
  }) {
    const { supervisedShell, requestThreadId, pending, laneThreadId } = input;
    if (pending.kind === "auth_refresh" || pending.kind === "dynamic_tool_call") return null;
    const records = yield* projections
      .getThreadRecords(requestThreadId, ["runtimeRequests", "turnItems"], {
        runtimeRequestStatuses: ["pending"],
        turnItemRequestIds: [pending.id],
        turnItemTypes: ["approval_request", "user_input_request"],
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (records === null) return null;
    const request = records.runtimeRequests.find((candidate) => candidate.id === pending.id);
    if (request === undefined || request.status !== "pending") return null;
    const requestId = request.id;
    const createdAt = IsoDateTime.make(DateTime.formatIso(request.createdAt));
    if (request.kind === "user_input") {
      const item = records.turnItems.findLast(
        (candidate) => candidate.type === "user_input_request" && candidate.requestId === requestId,
      );
      if (item === undefined || item.type !== "user_input_request") return null;
      const questions = item.questions.map((question) => ({
        id: question.id,
        header: question.header,
        question: question.question,
        options: question.options.map((option) => ({
          label: option.label,
          description: option.description,
          ...(option.value === undefined ? {} : { value: option.value }),
        })),
        ...(question.allowCustomAnswer === undefined
          ? {}
          : { allowCustomAnswer: question.allowCustomAnswer }),
        ...(question.initialAnswer === undefined ? {} : { initialAnswer: question.initialAnswer }),
        multiSelect: question.multiSelect ?? false,
      }));
      const userInput: BotRouterInboxUserInputPayload = {
        requestId,
        questions,
        responseCapability: request.responseCapability.type,
      };
      return {
        id: `pending:${String(requestThreadId)}:${String(requestId)}`,
        kind: "user_input",
        targetThreadId: supervisedShell.id,
        targetTitle: supervisedShell.title,
        laneThreadId,
        summary: `Asked a question on "${supervisedShell.title}"`,
        detail: null,
        requestId,
        createdAt,
        resolvedAt: null,
        requestThreadId,
        userInput,
      } satisfies BotRouterInboxItem;
    }
    if (request.kind === "auth_refresh" || request.kind === "dynamic_tool_call") return null;
    const item = records.turnItems.findLast(
      (candidate) => candidate.type === "approval_request" && candidate.requestId === requestId,
    );
    const approvalItem = item?.type === "approval_request" ? item : undefined;
    const prompt = boundedOptionalText(approvalItem?.prompt, APPROVAL_PROMPT_MAX_CHARS);
    const reason = boundedOptionalText(approvalItem?.reason, APPROVAL_REASON_MAX_CHARS);
    const appNameRaw = approvalItem?.appName?.trim();
    const appName =
      appNameRaw !== undefined && appNameRaw.length > 0
        ? TrimmedNonEmptyString.make(appNameRaw)
        : undefined;
    const approval: BotRouterInboxApprovalPayload = {
      requestId,
      requestKind: request.kind,
      ...(prompt === undefined ? {} : { prompt }),
      ...(reason === undefined ? {} : { reason }),
      ...(appName === undefined ? {} : { appName }),
      responseCapability: request.responseCapability.type === "live" ? "live" : "not_resumable",
      ...(approvalItem?.options === undefined ? {} : { options: approvalItem.options }),
    };
    return {
      id: `pending:${String(requestThreadId)}:${String(requestId)}`,
      kind: "approval",
      targetThreadId: supervisedShell.id,
      targetTitle: supervisedShell.title,
      laneThreadId,
      summary: `Waiting for human approval on "${supervisedShell.title}"`,
      detail: prompt ?? reason ?? null,
      requestId,
      createdAt,
      resolvedAt: null,
      requestThreadId,
      approval,
    } satisfies BotRouterInboxItem;
  });

  const getRouterOverview: BotSupervisionLaneService["Service"]["getRouterOverview"] = Effect.fn(
    "BotSupervisionLaneService.getRouterOverview",
  )(function* () {
    yield* loadInbox();
    const snapshotSeq = inboxMutationSeq;
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    const now = yield* DateTime.now;
    const nowEpochMs = DateTime.toEpochMillis(now);
    const botThreadId = settings?.botThreadId ?? null;
    const persisted =
      Option.isSome(workItems) && settings !== null
        ? yield* workItems.value.listActiveFull(100).pipe(Effect.orElseSucceed(() => []))
        : [];
    const deliveryCandidates: Array<{
      readonly item: (typeof persisted)[number];
      readonly attention: NonNullable<ReturnType<typeof deriveDeliveryAttention>>;
      readonly targetThreadId: ThreadId | null;
    }> = [];
    for (const item of persisted) {
      if (deliveryCandidates.length >= MAX_DELIVERY_BLOCKERS) break;
      const attention = deriveDeliveryAttention(item);
      if (attention === null) continue;
      deliveryCandidates.push({
        item,
        attention,
        targetThreadId: item.sources.at(-1)?.threadId ?? null,
      });
    }

    let snapshotLoaded = false;
    let threads: ReadonlyArray<OrchestrationV2ThreadShell> = [];
    const byId = new Map<ThreadId, OrchestrationV2ThreadShell>();
    if (settings !== null) {
      if (!settings.botGlobalSupervision) {
        const excludedIds = new Set(settings.botExcludedThreadIds);
        const candidateIds = new Set<ThreadId>();
        for (const id of settings.botWatchedThreadIds) {
          if (id === botThreadId || isBotLaneThreadId(id) || excludedIds.has(id)) continue;
          candidateIds.add(id);
          candidateIds.add(botLaneThreadIdFor(id));
        }
        if (botThreadId !== null) {
          for (const entry of inbox) {
            if (
              entry.resolvedAtMs === null &&
              entry.targetThreadId === botThreadId &&
              usesLiveThreadTitle(entry.kind)
            ) {
              candidateIds.add(botThreadId);
              break;
            }
          }
        }
        if (candidateIds.size === 0) {
          snapshotLoaded = true;
        } else {
          const snapshot = yield* projections
            .getShellSnapshot({ location: "active", threadIds: [...candidateIds] })
            .pipe(Effect.orElseSucceed(() => null));
          if (snapshot !== null) {
            snapshotLoaded = true;
            threads = snapshot.threads;
            for (const shell of threads) {
              byId.set(shell.id, shell);
            }
          }
        }
      } else {
        const snapshot = yield* projections
          .getShellSnapshot({ location: "active", listedOnly: true, unsettledOnly: true })
          .pipe(Effect.orElseSucceed(() => null));
        if (snapshot !== null) {
          snapshotLoaded = true;
          threads = snapshot.threads;
          for (const shell of threads) {
            byId.set(shell.id, shell);
          }
          const missingLookupIds = new Set<ThreadId>();
          for (const candidate of deliveryCandidates) {
            if (candidate.targetThreadId !== null && !byId.has(candidate.targetThreadId)) {
              missingLookupIds.add(candidate.targetThreadId);
            }
          }
          if (
            botThreadId !== null &&
            !byId.has(botThreadId) &&
            inbox.some(
              (entry) =>
                entry.resolvedAtMs === null &&
                entry.targetThreadId === botThreadId &&
                usesLiveThreadTitle(entry.kind),
            )
          ) {
            missingLookupIds.add(botThreadId);
          }
          if (missingLookupIds.size > 0) {
            const extraSnapshot = yield* projections
              .getShellSnapshot({ location: "active", threadIds: [...missingLookupIds] })
              .pipe(Effect.orElseSucceed(() => null));
            if (extraSnapshot !== null) {
              for (const shell of extraSnapshot.threads) {
                byId.set(shell.id, shell);
              }
            }
          }
        }
      }
    }

    // A snapshot is authoritative for active supervision: drop in-memory states recorded at or
    // before the snapshot for threads that were deleted, archived, unwatched, or excluded.
    const activeTargetIds =
      snapshotLoaded && settings !== null
        ? new Set(
            threads
              .filter((shell) => isSupervisedTarget(shell, settings) && !isSettledTarget(shell))
              .map((shell) => String(shell.id)),
          )
        : null;
    const { laneSnapshots, bypassedTotal, escalatedTotal } = yield* Effect.sync(() => {
      if (activeTargetIds !== null) {
        for (const [targetThreadId, state] of lanes) {
          if (state.updatedSeq <= snapshotSeq && !activeTargetIds.has(String(targetThreadId))) {
            lanes.delete(targetThreadId);
          }
        }
      }
      const copied = new Map<ThreadId, Readonly<LaneState>>();
      for (const [targetThreadId, state] of lanes) {
        copied.set(targetThreadId, { ...state });
      }
      return {
        laneSnapshots: copied,
        bypassedTotal: totalBypassedEventCount,
        escalatedTotal: totalEscalatedEventCount,
      };
    });

    let routerContextTokens: number | null = null;
    let routerContextWindowTokens: number | null = null;
    if (botThreadId !== null) {
      const records = yield* projections
        .getThreadRecords(botThreadId, ["providerTurns"], {
          latestProviderTurnUsageOnly: true,
        })
        .pipe(Effect.orElseSucceed(() => null));
      const usage = records?.providerTurns[0]?.tokenUsage;
      if (usage !== undefined) {
        routerContextTokens = usage.usedTokens;
        const maxTokens = usage.maxTokens ?? null;
        routerContextWindowTokens = maxTokens !== null && maxTokens > 0 ? maxTokens : null;
      }
    }

    const lanesOut: Array<BotSupervisionLaneSummary> =
      settings === null
        ? []
        : yield* Effect.forEach(
            threads.filter(
              (shell) => isSupervisedTarget(shell, settings) && !isSettledTarget(shell),
            ),
            (shell) => laneSummaryFor(shell, byId, laneSnapshots),
            { concurrency: 1 },
          );

    // Delivery blockers are derived live from persisted tasks rather than held in memory, so a
    // restart, a confirmation, or a sync never leaves a stale card behind.
    const deliveryItems: Array<BotRouterInboxItem> = [];
    const trackedDeliveryUrls = new Set<string>();
    if (settings !== null) {
      for (const item of persisted) {
        const issueUrl = item.delivery?.issue.url;
        if (issueUrl !== undefined) trackedDeliveryUrls.add(canonicalizeIssueUrl(issueUrl));
      }
      for (const { item, attention, targetThreadId } of deliveryCandidates) {
        const meituanRequirementsEnabled =
          item.delivery!.issue.provider !== "meituan" ||
          isMeituanServiceEnabled(settings, "requirements");
        deliveryItems.push({
          id: `delivery:${item.id}:v${item.version}:${attention.reason}`,
          kind: "delivery_attention",
          targetThreadId,
          targetTitle: item.title,
          laneThreadId: supervisedLaneThreadId(targetThreadId, settings, byId),
          summary: attention.summary,
          detail: null,
          requestId: null,
          createdAt: item.updatedAt,
          resolvedAt: null,
          delivery: {
            workItemId: item.id,
            projectId: item.projectId,
            workItemVersion: item.version,
            scopeRevision: item.delivery!.scope.revision,
            provider: item.delivery!.issue.provider,
            issueId: item.delivery!.issue.id,
            issueUrl: item.delivery!.issue.url,
            repository: item.delivery!.issue.repository,
            reason: attention.reason,
            progress: attention.progress,
            requiredPullRequests: NonNegativeInt.make(attention.requiredPullRequests),
            mergedPullRequests: NonNegativeInt.make(attention.mergedPullRequests),
            changedServices: NonNegativeInt.make(attention.changedServices),
            releasedServices: NonNegativeInt.make(attention.releasedServices),
            canConfirmScope: attention.canConfirmScope,
            canRefreshDelivery: attention.canRefreshDelivery,
            canCreateMcm: meituanRequirementsEnabled && attention.canCreateMcm,
            canSkipRelease: meituanRequirementsEnabled && attention.canSkipRelease,
            ...(attention.activeMcmThreadId === undefined
              ? {}
              : { activeMcmThreadId: attention.activeMcmThreadId }),
            pullRequests: item
              .delivery!.scope.requiredPullRequests.slice(0, MAX_DELIVERY_PREVIEW_ITEMS)
              .map((url) => ({
                url,
                merged: item.delivery!.evidence.pullRequests.some(
                  (pr) => pr.url === url && pr.merged,
                ),
              })),
            ...(item.delivery!.issue.provider === "meituan"
              ? {
                  services: item
                    .delivery!.scope.changedServices.slice(0, MAX_DELIVERY_PREVIEW_ITEMS)
                    .map((service) => ({
                      appkey: service.appkey,
                      target: service.target,
                      released: item.delivery!.evidence.releases.some(
                        (release) =>
                          release.completed &&
                          release.appkey === service.appkey &&
                          release.target === service.target &&
                          release.revision === service.revision,
                      ),
                    })),
                }
              : {}),
            errorDetail: item.delivery!.evidence.anomaly ?? item.delivery!.syncError ?? null,
          } satisfies BotRouterInboxDeliveryPayload,
        } satisfies BotRouterInboxItem);
      }
    }

    // Pre-triage cards are persisted, so they survive a restart. A proposal whose issue has since
    // entered an active delivery is dropped rather than shown beside its delivery card.
    const triageItems =
      Option.isSome(triage) && settings !== null
        ? yield* triage.value
            .listPendingInboxItems(trackedDeliveryUrls)
            .pipe(Effect.orElseSucceed(() => []))
        : [];

    // Pending approvals and questions are derived live from active runtime requests so a restart
    // or a resolution never leaves stale or duplicate cards.
    const pendingRequestItems: Array<BotRouterInboxItem> = [];
    if (settings !== null) {
      for (const shell of threads) {
        if (!isSupervisedTarget(shell, settings) || isSettledTarget(shell)) continue;
        const laneThreadId = botLaneThreadIdFor(shell.id);
        const laneShell = byId.get(laneThreadId);
        const candidates: Array<{
          readonly requestThreadId: ThreadId;
          readonly pending: NonNullable<OrchestrationV2ThreadShell["pendingRuntimeRequest"]>;
        }> = [];
        if (shell.pendingRuntimeRequest !== null) {
          candidates.push({ requestThreadId: shell.id, pending: shell.pendingRuntimeRequest });
        }
        if (
          laneShell !== undefined &&
          laneShell.deletedAt === null &&
          laneShell.archivedAt === null &&
          !isSettledTarget(laneShell) &&
          laneShell.pendingRuntimeRequest !== null
        ) {
          candidates.push({
            requestThreadId: laneShell.id,
            pending: laneShell.pendingRuntimeRequest,
          });
        }
        for (const candidate of candidates) {
          const item = yield* derivePendingRequestItem({
            supervisedShell: shell,
            requestThreadId: candidate.requestThreadId,
            pending: candidate.pending,
            laneThreadId,
          });
          if (item !== null) pendingRequestItems.push(item);
        }
      }
    }

    const { activeInboxEntries, resolvedStale } = yield* Effect.sync(() => {
      let resolved = false;
      if (activeTargetIds !== null) {
        for (const entry of inbox) {
          if (
            entry.resolvedAtMs === null &&
            entry.updatedSeq <= snapshotSeq &&
            entry.kind !== "issue_create_confirm" &&
            entry.targetThreadId !== null &&
            // BotWatchdogService records bot_router self-health cards against botThreadId, which
            // isSupervisedTarget intentionally excludes and may be missing/archived when unhealthy.
            (botThreadId === null || entry.targetThreadId !== botThreadId) &&
            !activeTargetIds.has(String(entry.targetThreadId))
          ) {
            entry.resolvedAtMs = nowEpochMs;
            resolved = true;
          }
        }
      }
      return {
        activeInboxEntries: inbox
          .filter((entry) => entry.resolvedAtMs === null)
          .map((entry) => toInboxItemOf(entry, byId)),
        resolvedStale: resolved,
      };
    });
    if (resolvedStale) {
      yield* schedulePersistInbox();
    }

    const inboxItems = [
      ...activeInboxEntries,
      ...pendingRequestItems,
      ...deliveryItems,
      ...triageItems,
    ].toSorted(
      (left, right) =>
        BOT_ROUTER_INBOX_KIND_PRIORITY[left.kind] - BOT_ROUTER_INBOX_KIND_PRIORITY[right.kind] ||
        right.createdAt.localeCompare(left.createdAt),
    );

    return {
      enabled: settings?.botEnabled ?? false,
      botThreadId,
      routerContextTokens:
        routerContextTokens === null ? null : NonNegativeInt.make(routerContextTokens),
      routerContextWindowTokens:
        routerContextWindowTokens === null ? null : PositiveInt.make(routerContextWindowTokens),
      totalBypassedEventCount: NonNegativeInt.make(bypassedTotal),
      totalEscalatedEventCount: NonNegativeInt.make(escalatedTotal),
      inboxItems,
      lanes: lanesOut,
      updatedAt: IsoDateTime.make(DateTime.formatIso(now)),
    } satisfies BotRouterOverviewSnapshot;
  });

  // Warm persisted inbox entries on startup so the first hot-path escalation never stalls on fs I/O.
  yield* loadInbox();

  return BotSupervisionLaneService.of({
    ensureLane,
    dispatchToLane,
    escalateFromLane,
    recordBypassedEvent,
    recordEscalation,
    resolveInboxItems,
    dismissInboxItem,
    dismissInboxItems,
    getRouterOverview,
    proposeIssueCreate,
    confirmIssueCreate,
    executeIssueCreateProposal,
    actOnTriageProposal,
    syncLaneModels,
    notifyOverviewChanged: Effect.fn("BotSupervisionLaneService.notifyOverviewChanged")(
      function* () {
        yield* notifyOverviewChanged;
      },
    ),
    subscribeOverviewRefreshes: Stream.fromPubSub(overviewRefreshes),
  });
});

export const layer = Layer.effect(BotSupervisionLaneService, make);
