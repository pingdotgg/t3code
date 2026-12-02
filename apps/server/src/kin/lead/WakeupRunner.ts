// @effect-diagnostics-next-line nodeBuiltinImport:off -- a pure, synchronous diagnostic hash; Digest would add a service.
import * as NodeCrypto from "node:crypto";

import {
  CommandId,
  DEFAULT_KIN_BACKGROUND_MODEL_SELECTION,
  KinAgentId,
  KinEventId,
  type KinEvent,
  KinLead,
  KinDeferralCard,
  type KinMemoryItemId,
  KinMessageId,
  KinOrgId,
  type KinPersonId,
  type MemoryItemHead,
  KinWakeupId,
  KinChatId,
  MessageId,
  ModelSelection,
  NodeId,
  type OrchestrationV2Run,
  ProjectId,
  RunAttemptId,
  RunId,
  ThreadId,
  type TurnTokenUsage,
  kinCharacterSeat,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import { isSqlError } from "effect/sql/SqlError";

import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { toPersistenceSqlError } from "../../persistence/Errors.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { noticeState } from "./TaskWake.ts";
import * as KinIdentity from "../chat/KinIdentity.ts";
import { KinRefreshHub, KinRefreshObserver } from "../chat/KinRefreshHub.ts";
import { KinChatService } from "../chat/KinChatService.ts";
import * as HostBackup from "../hostBackup.ts";
import { ServerConfig } from "../../config.ts";
import { KinDevClock } from "../DevClock.ts";
import * as Floor from "../floor/KinFloor.ts";
import * as Writer from "../memory/MemoryWriter.ts";
import * as Memory from "../memory/Memory.ts";
import * as Routines from "../triggers/routines.ts";
import * as OwnerCheck from "../triggers/ownerCheck.ts";
import * as KinSchedules from "../triggers/kinSchedules.ts";
import { feedTurn } from "../numbers/feeds.ts";
import { ghApiLayer, KinGitHubApi } from "../github/GitHubWatch.ts";
import { askedReviewMayStart } from "../github/reviewAsk.ts";
import { reviewStillDue } from "../pulse/reviewWake.ts";
import { offTurnTexts } from "../pulse/senses/numbers.ts";
import { isPrepareWake, prepareWakeText, wakeHeldUntil } from "../pulse/prepareWake.ts";
import { reportRuleWordingChanged } from "../arrivals/ruleWake.ts";
import { holdRuleWake } from "../arrivals/ruleRunStore.ts";
import { draftWakeGone, isDraftWake } from "../pulse/draftWake.ts";
import { feedOf } from "../numbers/numberRows.ts";
import { askTurnText } from "../questions/KinAsks.ts";
import { dueTurnText } from "../questions/openQuestions.ts";
import { dismissalGone } from "../questions/dismissed.ts";
import { writeQueuedApproval } from "../questions/sentUpDraft.ts";
import * as Bills from "../work/bills.ts";
import { KinRecords } from "../work/KinRecords.ts";
import * as KinEventQueue from "./KinEventQueue.ts";
import * as KinBudget from "./KinBudget.ts";
import * as KinLeadRegistry from "./KinLeadRegistry.ts";
import {
  SHARED_THREAD_PREFIX,
  ownerAlone,
  aborted,
  audienceChanged,
  effectiveAudience,
  recordedAudience,
  turnAudience,
  turnChat,
} from "./Audience.ts";
import { TRIAGE_THREAD_PREFIX, outsideTriage } from "./outsideTriage.ts";
import { REVIEW_THREAD_PREFIX, outsideReview } from "./outsideReview.ts";
import { BILLS_THREAD_PREFIX, billsOnly } from "./billsOnly.ts";
import { leadListsTool } from "./seatHome.ts";
import {
  KinLeadPrompt,
  renderSessionChanges,
  renderStandingRuleChanges,
  snapshotSignatures,
  summaryNote,
  SESSION_CONTEXT_CHARS,
  STEER_CLOSING,
  stillJoined,
  withSessionChanges,
  type KinLeadPromptInput,
} from "./LeadPrompt.ts";
import { billPhotoMode, KinTurnContent, shownAsPicture } from "./turn/content.ts";
import {
  backgroundWake,
  chooseLeadModel,
  companyDefaultModel,
  isDevServer,
  leadModelProblem,
  driverOf,
  findProviderModel,
  leadProviderProblem,
  modelNotOffered,
} from "./leadModels.ts";
import { KinRefusedModels } from "./refusedModels.ts";
import { leadThreadInstructions } from "./turn/session.ts";
import { isEngineeringDomain } from "./t3Tools.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import { bootstrapLeadProject } from "./leadProject.ts";
import * as RoutineContent from "./RoutineContent.ts";
import * as LeadDelivery from "./LeadDelivery.ts";
import { trackedCardTapIds } from "./cardTapDeliveries.ts";
import { PAUSE_POLL_INTERVAL_MS } from "./KinStop.ts";
import { isOrgPaused } from "./orgState.ts";
import { RoutineHasNowState } from "../pulse/nowState.ts";
import { isEveningCheckIn, isMorningCheckIn } from "../pulse/weekly.ts";
import { KinDeferralGithubReader } from "../triggers/deferralGithub.ts";
import { dayIn } from "../work/money.ts";
import { ownerZone } from "../work/recordRows.ts";
import { textLocale } from "../work/companyProfile.ts";
import * as Repository from "../chat/KinChatRepository.ts";
import { wakeupOfRuns } from "../chat/wakeupRuns.ts";
import { KinChatHub } from "../chat/KinChatHub.ts";
import {
  DeferralSnapshot,
  deferralFingerprint,
  deferralOpen,
  makeDeferralRedraw,
} from "../triggers/deferrals.ts";

const decodeDeferralSnapshot = Schema.decodeUnknownEffect(Schema.fromJsonString(DeferralSnapshot));
const decodeOnDue = Schema.decodeUnknownEffect(KinDeferralCard.fields.onDue);
import { KinReplyBridge } from "../reply/KinReplyBridge.ts";
import { isPersonTag, PERSON_TAGS } from "../reply/turnVoice.ts";
import { setupFailureIn, type SetupFailure } from "../reply/classify.ts";
import { HOLD_MS, KinHostCare } from "../host/KinHostCare.ts";
import {
  HELD_CAUSES,
  providerFailureIn,
  providerResetAt,
  troubleCause,
  troubleDetail,
} from "../host/troubleCauses.ts";
import { ownerLevelPeople } from "../people/KinAccess.ts";
import { KinTeam } from "../team/KinTeam.ts";
import { KinHandoff } from "./Handoff.ts";
import * as WorkFor from "./workFor.ts";
import { noticeRecords, runsFrom, turnRecords } from "./wakeupRuns.ts";
import { RUN_SILENCE_MS, activityAt, waitAsking } from "./runSilence.ts";
import { KinAgentSessions } from "../mcp/KinAgentSessions.ts";
import {
  captureChatCursor,
  readCursor,
  sessionChanges,
  standingRuleChanges,
  type Cursor,
} from "./sessionChanges.ts";
import { readSessionDefinitions, type SessionDefinitions } from "./sessionDefinitions.ts";
import {
  MIXED_WAKE_THREAD_PREFIX,
  OWNER_CHAT_THREAD_PREFIX,
  OWNER_FORK_THREAD_PREFIX,
  ownerSessionAudience,
  ownerSessionWake,
  sessionAudience,
  singleChatWake,
} from "./sessionAudience.ts";
import { KinSessionContext, type SessionSnapshot } from "./turn/sessionContext.ts";
import { claude } from "./turn/providers/claude.ts";
import {
  KinCacheSessions,
  recordCopyRequest,
  recordTurn as recordCachePartTurn,
} from "../host/cacheSessions.ts";
import type { CachePart } from "../host/cacheParts.ts";
import { savedScope, verifyRoster } from "../host/sessionRoster.ts";
import { KinWorkspace } from "../gendocs/workspace.ts";
import {
  FORK_MAX_CONTEXT_TOKENS,
  KinBoot,
  carryFacts,
  decideCarry,
  ulid,
  type PromptFingerprint,
} from "./sessionCarry.ts";
import { closeQuietRunCards, postQuietRunCard } from "./quietRunCard.ts";
import { inheritSession, markFileRead, outsideRead } from "./OutsideContent.ts";
import { turnSensitive } from "../work/sensitiveReads.ts";

const isSteerRun = (wakeupId: KinWakeupId, run: { readonly userMessageId: string }) =>
  KinIdentity.isSteerMessage(wakeupId, run.userMessageId);
/** A running lead never shortens the org loop's wait; its finish wakes the loop instead. */
const orgLoopWaitMs = (
  ready: ReadonlyArray<{ readonly agentId: KinAgentId; readonly readyAt: number }>,
  active: ReadonlySet<KinAgentId>,
  now: number,
) => {
  const next = ready.find((candidate) => !active.has(candidate.agentId));
  return next === undefined ? 60_000 : Math.min(60_000, Math.max(1, next.readyAt - now));
};

export class KinWakeupError extends Schema.TaggedError<KinWakeupError>()("KinWakeupError", {
  orgId: KinOrgId,
  agentId: KinAgentId,
  cause: Schema.Defect(),
}) {}

export class KinWakeupHooks extends Context.Service<
  KinWakeupHooks,
  {
    readonly memoryCheckoutInvalid: (error: Memory.MemoryCheckoutInvalid) => Effect.Effect<void>;
    readonly orgWake?: (source: "queue" | "activity" | "finished" | "timer") => void;
  }
>()("t3/kin/lead/WakeupRunner/KinWakeupHooks") {}

export class WakeupRunner extends Context.Service<
  WakeupRunner,
  {
    readonly runOnce: (orgId: KinOrgId, agentId: KinAgentId) => Effect.Effect<void, KinWakeupError>;
    /** Stops a wake-up `abortChatTurns` marked: its line and draft go, then its run. */
    readonly abort: (orgId: KinOrgId, wakeupId: KinWakeupId) => Effect.Effect<void>;
    readonly recover: Effect.Effect<void, KinWakeupError>;
    readonly start: Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/kin/lead/WakeupRunner") {}

const runnerCause = (cause: unknown) =>
  isSqlError(cause) ? toPersistenceSqlError("WakeupRunner")(cause) : cause;
const isWakeupError = Schema.is(KinWakeupError);
const LeadRow = Schema.Struct({
  orgId: KinOrgId,
  agentId: KinAgentId,
  name: Schema.String,
  level: KinLead.fields.level,
  threadId: Schema.NullOr(ThreadId),
  model: Schema.fromJsonString(ModelSelection),
  orgName: Schema.String,
  retiredAt: Schema.NullOr(Schema.String),
});
const RunningRow = Schema.Struct({
  orgId: KinOrgId,
  agentId: KinAgentId,
  wakeupId: KinWakeupId,
  threadId: Schema.NullOr(ThreadId),
  runId: Schema.NullOr(RunId),
  startedAt: Schema.Number,
});
const encodeShadowJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
type PendingSnapshot = Pick<
  SessionSnapshot,
  "sections" | "index" | "seen" | "standing" | "audience"
>;
const decodeLead = Schema.decodeUnknownEffect(LeadRow);
const decodeRunning = Schema.decodeUnknownEffect(RunningRow);
const decodeTaskIds = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

const make = Effect.gen(function* () {
  const boot = yield* Effect.serviceOption(KinBoot);
  const bootId = Option.isSome(boot) ? boot.value : yield* ulid;
  const sessionContext = Option.getOrUndefined(yield* Effect.serviceOption(KinSessionContext));
  const cacheSessions = Option.getOrUndefined(yield* Effect.serviceOption(KinCacheSessions));
  const clock = Option.getOrUndefined(yield* Effect.serviceOption(KinDevClock));
  const wallMillis = clock?.wallMillis ?? Clock.currentTimeMillis;
  const carryClocks = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    return { now, wallNow: wallMillis === Clock.currentTimeMillis ? now : yield* wallMillis };
  });
  const workspace = Option.getOrUndefined(yield* Effect.serviceOption(KinWorkspace));
  const agentSessions = Option.getOrUndefined(yield* Effect.serviceOption(KinAgentSessions));
  const refreshHub = Option.getOrUndefined(yield* Effect.serviceOption(KinRefreshHub));
  // A held mail rule run shows in Settings; a turn's own fiber may not carry the observer.
  const refresh = yield* KinRefreshObserver;
  const ownerCheck = yield* Effect.serviceOption(OwnerCheck.OwnerCheck);
  const care = yield* Effect.serviceOption(KinHostCare);
  const refusals = yield* Effect.serviceOption(KinRefusedModels);
  const claimedEvents = Effect.fn("WakeupRunner.claimedEvents")(function* (
    row: typeof RunningRow.Type,
  ) {
    const [wakeup] = yield* sql<{ eventIds: string }>`SELECT event_ids AS "eventIds"
      FROM kin_wakeups WHERE org_id = ${row.orgId} AND wakeup_id = ${row.wakeupId}`;
    return Option.getOrElse(
      Option.flatMap(Option.fromNullishOr(wakeup?.eventIds), decodeTaskIds),
      () => [],
    ).map((id) => KinEventId.make(id));
  });
  const bridge = yield* Effect.serviceOption(KinReplyBridge);
  const team = yield* Effect.serviceOption(KinTeam);
  const handoff = yield* Effect.serviceOption(KinHandoff);
  const deliveries = yield* Effect.serviceOption(LeadDelivery.KinLeadDelivery);
  const cardTapsOf = (orgId: KinOrgId, eventIds: ReadonlyArray<KinEventId>) =>
    trackedCardTapIds(orgId, eventIds).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.orElseSucceed((): ReadonlyArray<KinEventId> => []),
    );
  const settleCardTaps = (orgId: KinOrgId, eventIds: ReadonlyArray<KinEventId>) =>
    Option.isNone(deliveries)
      ? Effect.void
      : deliveries.value
          .settleCardTaps(orgId, eventIds)
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Kin card tap settlement failed", { orgId, cause }),
            ),
          );
  const endReply = (row: {
    readonly orgId: KinOrgId;
    readonly agentId: KinAgentId;
    readonly wakeupId: KinWakeupId;
  }) => (Option.isSome(bridge) ? bridge.value.end(row) : Effect.void);
  const finishWakeup = Effect.fn("WakeupRunner.finishWakeup")(function* (
    row: typeof RunningRow.Type,
    status: "completed" | "failed" | "interrupted" | "timed_out",
    setup: SetupFailure | null = null,
    failure: unknown = null,
    forced = false,
  ) {
    // Read first: finishing returns retried events to the queue, which drops their lane.
    const lane =
      status === "completed" || Option.isNone(bridge)
        ? Option.none()
        : yield* bridge.value.lane(row);
    const owed = status !== "completed" || Option.isNone(handoff) ? [] : yield* workOwed(row);
    // Why it failed, from the error itself; a time-out has none and keeps the plain retries.
    const cause =
      status !== "failed" || Option.isNone(care) ? undefined : (setup ?? troubleCause(failure));
    const claimed = cause === undefined && Option.isNone(lane) ? [] : yield* claimedEvents(row);
    const now = yield* Clock.currentTimeMillis;
    let holdUntil: number | undefined;
    // A full disk: the trouble's one automatic clean, then one more try at once, telling nobody.
    let quiet = false;
    if (
      cause === "space" &&
      Option.isSome(care) &&
      (yield* care.value.spaceFailed(row.orgId, row.agentId))
    ) {
      holdUntil = yield* Clock.currentTimeMillis;
      quiet = true;
    }
    const resetAt = providerResetAt(failure);
    if (holdUntil === undefined && cause !== undefined && HELD_CAUSES.has(cause))
      holdUntil =
        cause === "usage_limit" && resetAt !== undefined
          ? Math.max(now + 60_000, Date.parse(resetAt) + 60_000)
          : now + (HOLD_MS[cause] ?? KinEventQueue.LAST_RETRY_MS);
    const finished = yield* queue.finish({
      orgId: row.orgId,
      wakeupId: row.wakeupId,
      status,
      ...(holdUntil === undefined ? {} : { holdUntil }),
      ...(forced ? { final: true } : {}),
    });
    // Its bills left unanswered are told as unread once the turn is over for good.
    if (Option.isSome(chatRepository) && Option.isSome(chatHub) && Option.isSome(billFiles))
      yield* Bills.turnEnded(row.orgId, row.wakeupId).pipe(
        Effect.provideService(KinEventQueue.KinEventQueue, queue),
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.provideService(Repository.KinChatRepository, chatRepository.value),
        Effect.provideService(KinChatHub, chatHub.value),
        Effect.provide(billFiles.value),
        Effect.provideService(KinRefreshObserver, refresh),
        Effect.catchCause((cause) =>
          Effect.logWarning("Kin couldn't settle a bills turn", { cause }),
        ),
      );
    // Quiet only when the turn really went back to wait, untouched: after something visible,
    // its unanswered events stopped instead, and that is said.
    if (quiet && (finished.stranded > 0 || finished.replied > 0)) quiet = false;
    let told = false;
    if (Option.isSome(care)) {
      if (status === "completed") yield* care.value.succeeded(row.orgId, row.agentId);
      const held = finished.heldEventIds ?? [];
      // Kin holds the turns of a cause it waits out; others tell once their first retry failed too.
      const tell =
        cause !== undefined &&
        !quiet &&
        (finished.stranded > 0 ||
          (HELD_CAUSES.has(cause)
            ? held.length > 0
            : finished.failedEventIds.length > 0 ||
              finished.retryInMs > KinEventQueue.FIRST_RETRY_MS));
      if (tell)
        told = yield* care.value.failed({
          orgId: row.orgId,
          agentId: row.agentId,
          cause,
          eventIds: held.length > 0 ? held : claimed,
          detail: troubleDetail(failure),
          resetAt,
        });
    }
    // A Team-room turn that said nothing passed; a hand-off's answer goes back to who asked.
    if (Option.isSome(team)) yield* team.value.wakeupEnded(row);
    if (Option.isSome(handoff)) {
      yield* handoff.value.reportBack(row);
      if (owed.length > 0) yield* handoff.value.workDone({ ...row, owed });
    }
    if (Option.isNone(bridge) || Option.isNone(lane)) return;
    const cardTaps = yield* cardTapsOf(row.orgId, claimed);
    yield* settleCardTaps(row.orgId, cardTaps);
    // A tap given back says so itself; one whose turn showed something hears it here.
    if (
      cardTaps.length > 0 &&
      cardTaps.length === claimed.length &&
      finished.stranded === 0 &&
      finished.replied === 0
    )
      return;
    // Something visible already happened, so a silent retry could repeat it; say so instead.
    // Otherwise the person waiting hears at once that it is retrying, or has stopped. A run
    // nobody waits on (a check-in, a reminder) retries quietly, but never fails silently.
    // Every message already replied to: one message, one answer, unless the reply's promise broke.
    const outcome = quiet
      ? undefined
      : forced && (finished.stranded > 0 || finished.failedEventIds.length > 0)
        ? "stopped"
        : finished.stranded > 0
          ? "partway"
          : finished.replied > 0
            ? "replied"
            : (finished.heldEventIds?.length ?? 0) > 0
              ? lane.value.owed
                ? "held"
                : undefined
              : setup !== null
                ? setup
                : finished.failedEventIds.length > 0
                  ? "gave_up"
                  : finished.retried > 0 && lane.value.owed
                    ? finished.retryInMs >= KinEventQueue.LAST_RETRY_MS
                      ? "retrying_later"
                      : "retrying"
                    : undefined;
    if (outcome !== undefined)
      yield* bridge.value.failed({
        orgId: row.orgId,
        wakeupId: row.wakeupId,
        lane: lane.value,
        outcome,
        told,
        ...(cause === undefined ? {} : { cause }),
      });
  });
  const routineContent = yield* Effect.serviceOption(RoutineContent.KinRoutineContent);
  const sql = yield* SqlClient.SqlClient;
  const queue = yield* KinEventQueue.KinEventQueue;
  const budget = yield* KinBudget.KinBudget;
  /**
   * The budget's say on claimed events, by priority and by who asked: a teammate's request
   * counts against the teammates' limit, never as the owner's.
   */
  const admitEvents = Effect.fn("WakeupRunner.admitEvents")(function* <
    E extends KinEvent & { readonly priority: "P0" | "P1" | "P2" | "P3" },
  >(orgId: KinOrgId, agentId: KinAgentId, events: ReadonlyArray<E>) {
    const [agent] = yield* sql<{ owner: string }>`SELECT owner_person_id AS owner
      FROM kin_agents WHERE org_id = ${orgId} AND agent_id = ${agentId} ORDER BY agent_id`;
    const ownerLevel = new Set(
      yield* ownerLevelPeople(orgId).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
    );
    if (agent !== undefined) ownerLevel.add(agent.owner);
    const groups = new Map<string, Array<E>>();
    for (const event of events) {
      const asker = KinBudget.askedByTeammate(event, ownerLevel) ? "teammate" : "owner";
      const key = `${event.priority}:${asker}`;
      groups.set(key, [...(groups.get(key) ?? []), event]);
    }
    const atLimit: Array<boolean> = [];
    const held: Array<{
      readonly events: ReadonlyArray<E>;
      readonly heldBy: KinBudget.HeldBy;
      readonly nextReset: number;
    }> = [];
    for (const [key, group] of groups) {
      const [priority, asker] = key.split(":") as ["P0" | "P1" | "P2" | "P3", "owner" | "teammate"];
      const admission = yield* budget.admit(orgId, priority, asker);
      if (admission.allowed) atLimit.push(admission.atLimit);
      else
        held.push({
          events: group,
          heldBy: admission.heldBy ?? "org",
          nextReset: admission.nextReset,
        });
    }
    // At the limit only when all its work is: a teammate's spending never counts as the owner's.
    return { atLimit: atLimit.length > 0 && atLimit.every(Boolean), held };
  });
  const memory = yield* Memory.Memory;
  const writer = yield* Effect.serviceOption(Writer.MemoryWriter);
  const hooks = yield* Effect.serviceOption(KinWakeupHooks);
  const chat = yield* Effect.serviceOption(KinChatService);
  const records = yield* Effect.serviceOption(KinRecords);
  const chatRepository = yield* Effect.serviceOption(Repository.KinChatRepository);
  const chatHub = yield* Effect.serviceOption(KinChatHub);
  /** A batch's card redrawn (`work/bills.ts`); a card that can't be is no reason to stop a turn. */
  const onCards = <E>(
    effect: Effect.Effect<void, E, SqlClient.SqlClient | Repository.KinChatRepository | KinChatHub>,
  ) =>
    Option.isNone(chatRepository) || Option.isNone(chatHub)
      ? Effect.void
      : effect.pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.provideService(Repository.KinChatRepository, chatRepository.value),
          Effect.provideService(KinChatHub, chatHub.value),
          Effect.catchCause((cause) =>
            Effect.logWarning("Kin couldn't redraw a bills card", { cause }),
          ),
        );
  const scope = yield* Effect.scope;
  const spaceChecks = new Set<KinOrgId>();
  const config = yield* Effect.serviceOption(ServerConfig);
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const billFiles = Option.map(Option.all([config, fileSystem]), ([config, fileSystem]) =>
    Context.make(ServerConfig, config).pipe(Context.add(FileSystem.FileSystem, fileSystem)),
  );
  const spaceFolders = Option.map(config, (config) => HostBackup.spaceFolders(config.baseDir));
  // Before it is full: agents' commands fail one by one for a while before a wake-up does, so a
  // low disk is cleared at once and the owner hears only when that was not enough.
  const lowOnSpace = (orgId: KinOrgId) =>
    Option.isNone(spaceFolders) || Option.isNone(chat)
      ? Effect.void
      : HostBackup.warnIfLowOnSpace(
          orgId,
          spaceFolders.value,
          HostBackup.readSpace,
          Option.isSome(care) ? care.value.clean("low_on_space") : undefined,
        ).pipe(
          Effect.provideService(KinChatService, chat.value),
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.catchCause((cause) =>
            Effect.logWarning("Kin host space notice failed", { orgId, cause }),
          ),
        );
  // While the out-of-space notice stands, it is the one word on space.
  const warnIfLowOnSpace = Effect.fn("WakeupRunner.warnIfLowOnSpace")(function* (orgId: KinOrgId) {
    if (spaceChecks.has(orgId)) return;
    spaceChecks.add(orgId);
    yield* Effect.gen(function* () {
      if (Option.isSome(care) && (yield* care.value.troubleOpen(orgId, "space"))) return;
      yield* lowOnSpace(orgId);
    }).pipe(Effect.ensuring(Effect.sync(() => spaceChecks.delete(orgId))), Effect.forkIn(scope));
  }, Effect.uninterruptible);
  const prompt = yield* KinLeadPrompt;
  const github = yield* KinGitHubApi;
  const linkReader = yield* KinDeferralGithubReader;
  const turnContent = yield* KinTurnContent;
  const identity = yield* KinIdentity.KinIdentity;
  const floor = yield* Floor.KinFloor;
  const registry = yield* KinLeadRegistry.KinLeadRegistry;
  const projects = yield* ProjectService.ProjectService;
  const launch = yield* ThreadLaunchService.ThreadLaunchService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  /** What on a lead's thread can free it or change what it is owed: a run update, a turn's end. */
  const isLeadActivity = (event: Stream.Success<typeof threads.streamDomainEvents>) =>
    event.type === "run.updated" ||
    (event.type === "provider-turn.updated" && event.payload.completedAt !== null);
  // One subscription to T3's events serves every wait below; each would otherwise open its own.
  const runActivity = yield* PubSub.unbounded<string>();
  /** When the provider last worked on each waited-on wake-up's thread, by the event's own time. */
  const lastWork = new Map<string, number>();
  yield* threads.streamDomainEvents.pipe(
    Stream.runForEach((event) => {
      if (event.type === "thread.deleted")
        return sessionContext?.forget(event.threadId).pipe(provideSql) ?? Effect.void;
      const at = lastWork.has(event.threadId) ? activityAt(event) : undefined;
      if (at !== undefined)
        lastWork.set(event.threadId, Math.max(at, lastWork.get(event.threadId) ?? at));
      return isLeadActivity(event) ? PubSub.publish(runActivity, event.threadId) : Effect.void;
    }),
    Effect.catchCause((cause) =>
      Effect.logError("Kin run activity watch failed", { cause }).pipe(
        Effect.andThen(Effect.sleep("1 second")),
      ),
    ),
    Effect.forever,
    Effect.forkScoped,
  );
  /** Whether a turn's files left out are named to `bills_add`: only where the turn can call it. */
  const offersBillsAdd = Effect.fn("WakeupRunner.offersBillsAdd")(function* (
    turn: { readonly orgId: KinOrgId; readonly agentId: KinAgentId; readonly wakeupId: string },
    shared: boolean,
  ) {
    if (shared || (yield* billsOnly(turn).pipe(Effect.provideService(SqlClient.SqlClient, sql))))
      return false;
    return yield* leadListsTool(turn.orgId, turn.agentId, "bills_add").pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
  });
  const inheritTaken = Effect.fn("WakeupRunner.inheritTaken")(function* (
    row: typeof RunningRow.Type,
    run: OrchestrationV2Run,
  ) {
    if (run.freshContext === true) return;
    const earlier = yield* wakeupOfRuns(
      sql,
      sql`SELECT run_id, thread_id, ordinal, payload_json
        FROM orchestration_v2_projection_runs
        WHERE thread_id = ${row.threadId} AND ordinal < ${run.ordinal}
          AND ordinal >= COALESCE((
            SELECT MAX(ordinal) FROM orchestration_v2_projection_runs
            WHERE thread_id = ${row.threadId} AND ordinal <= ${run.ordinal}
              AND json_extract(payload_json, '$.freshContext') = 1
              AND json_extract(payload_json, '$.startedAt') IS NOT NULL
          ), 0)`,
      sql`w.org_id = ${row.orgId} AND w.agent_id = ${row.agentId}
        AND w.wakeup_id <> ${row.wakeupId}`,
      "all",
    );
    yield* inheritSession({
      orgId: row.orgId,
      wakeupId: row.wakeupId,
      fromWakeupIds: earlier.map((wake) => wake.wakeupId),
    }).pipe(provideSql);
  });
  const deferEvents = Effect.fn("WakeupRunner.deferEvents")(function* (
    input: Parameters<KinBudget.KinBudget["Service"]["defer"]>[0],
  ) {
    yield* budget.defer(input);
    yield* settleCardTaps(
      input.orgId,
      input.events.filter((event) => event._tag === "widget.action").map((event) => event.eventId),
    );
  });

  /** Who each finished-task event's work was for (`WorkFor.workFor`), by event id. */
  const finishedFor = Effect.fn("WakeupRunner.finishedFor")(function* (
    orgId: KinOrgId,
    agentId: KinAgentId,
    events: ReadonlyArray<{
      readonly eventId: string;
      readonly threadId: ThreadId;
      readonly taskIds: ReadonlyArray<string>;
    }>,
  ) {
    const found = new Map<string, ReadonlyArray<{ personId: KinPersonId; name: string }>>();
    for (const event of events) {
      const { subagents } = yield* threads.getThreadRecords(event.threadId, ["subagents"], {
        subagentIds: event.taskIds.map((taskId) => NodeId.make(taskId)),
      });
      const runIds = subagents.flatMap((task) =>
        event.taskIds.includes(task.id) && task.runId !== null ? [task.runId] : [],
      );
      const people = yield* WorkFor.workFor({ orgId, agentId, runIds }).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
      if (people.length > 0) found.set(event.eventId, people);
    }
    return found;
  });
  /** The people a completed wake-up's finished work was for, each by the event that brought it. */
  const workOwed = Effect.fn("WakeupRunner.workOwed")(
    function* (row: typeof RunningRow.Type) {
      const rows = yield* sql<{ eventId: string; threadId: string; taskIds: string }>`SELECT
          event_id AS "eventId", json_extract(json, '$.threadId') AS "threadId",
          json_extract(json, '$.taskIds') AS "taskIds"
        FROM kin_events WHERE org_id = ${row.orgId} AND agent_id = ${row.agentId}
          AND wakeup_id = ${row.wakeupId} AND tag = 'task.finished'
        ORDER BY event_id`;
      const found = yield* finishedFor(
        row.orgId,
        row.agentId,
        rows.map((one) => ({
          eventId: one.eventId,
          threadId: ThreadId.make(one.threadId),
          taskIds: Option.getOrElse(decodeTaskIds(one.taskIds), () => []),
        })),
      );
      return [...found].flatMap(([eventId, people]) =>
        people.map((one) => ({ eventId, personId: one.personId })),
      );
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Kin finished-work owners unavailable", { cause }).pipe(
        Effect.as<ReadonlyArray<{ eventId: string; personId: KinPersonId }>>([]),
      ),
    ),
  );
  /**
   * A queued start whose item is gone, closed or changed since its card was drawn: the work it
   * would read is no longer what was started, so it runs no turn and its card asks again.
   */
  const staleStart = Effect.fn("WakeupRunner.staleStart")(function* (
    orgId: KinOrgId,
    itemId: KinMemoryItemId,
  ) {
    const [run] = yield* sql<{
      state: string;
      dueAt: number | null;
      onDue: string;
      snapshot: string;
    }>`SELECT state, due_at AS "dueAt", on_due AS "onDue", snapshot_json AS snapshot
      FROM kin_deferral_runs WHERE org_id = ${orgId} AND item_id = ${itemId} ORDER BY item_id`;
    if (run === undefined || run.state !== "started" || run.dueAt === null) return false;
    const snapshot = yield* decodeDeferralSnapshot(run.snapshot);
    if (snapshot.drawn === undefined) return false;
    const item = yield* memory.readItemQuietly(orgId, itemId, "triggers").pipe(
      Effect.map((found): { head: MemoryItemHead; body: string } | undefined => found),
      Effect.catchTags({ MemoryNotFound: () => Effect.undefined }),
    );
    if (
      item !== undefined &&
      deferralOpen(item.head) &&
      deferralFingerprint(item) === snapshot.drawn.fingerprint
    )
      return false;
    if (Option.isNone(chatRepository)) return false;
    const dueAt = run.dueAt;
    const onDue = yield* decodeOnDue(run.onDue);
    const now = yield* Clock.currentTimeMillis;
    const clock = { zone: yield* ownerZone(orgId), locale: yield* textLocale(orgId) };
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const redraw = yield* makeDeferralRedraw;
        yield* redraw({
          orgId,
          itemId,
          run: { state: "started", dueAt, onDue, snapshot },
          item,
          why: ["it changed before the work began"],
          clock,
          now,
        });
      }).pipe(
        Effect.provideService(Repository.KinChatRepository, chatRepository.value),
        Option.isSome(chatHub)
          ? Effect.provideService(KinChatHub, chatHub.value)
          : (effect) => effect,
      ),
    );
    return true;
  });
  /**
   * A due run of a scheduled task that no longer exists, a question with nothing left to take, or
   * a task an agent was put on and is off now or closed: no prompt shows it (`KinLeadPrompt`), so
   * it starts no turn. A failed read keeps the event for the turn.
   */
  const goneBeforeTurn = Effect.fn("WakeupRunner.goneBeforeTurn")(
    function* (orgId: KinOrgId, wakeupId: KinWakeupId, event: KinEvent) {
      if (event._tag === "record.changed" && event.reason === "joined")
        return !(yield* stillJoined(orgId, event.agentId, event.recordId));
      // A number's crossing whose episode ended, was handled or went quiet since it was queued.
      if (
        event._tag === "pulse" &&
        event.factKeys.length > 0 &&
        event.factKeys.every((key) => key.startsWith("number_off:"))
      )
        return (
          (yield* offTurnTexts(orgId, event.factKeys, yield* Clock.currentTimeMillis)).length === 0
        );
      // A review whose messages were all read or taken back since it was queued.
      if (event._tag === "pulse" && event.review === true)
        return !(yield* reviewStillDue(orgId, event));
      // A person's own task: no longer theirs and due, or this agent may no longer draft it.
      if (event._tag === "pulse" && isDraftWake(event)) return yield* draftWakeGone(orgId, event);
      // Bills someone added, every one answered or taken back since they were queued.
      if (event._tag === "bills.read")
        return !(yield* Bills.stillToRead(orgId, event.bills).pipe(provideSql));
      // A head start Kin woke it for, on a fact handled or no longer true since it was queued.
      if (isPrepareWake(event))
        return (
          (yield* prepareWakeText(orgId, event.factKeys, yield* Clock.currentTimeMillis)) ===
          undefined
        );
      if (event._tag !== "deferral.due") return false;
      const subject = event.subject;
      if (subject.type === "ask")
        return (
          event.chatId === undefined ||
          (yield* askTurnText({
            orgId,
            agentId: event.agentId,
            chatId: event.chatId,
            askId: subject.askId,
            ending: subject.ending,
          })) === undefined
        );
      if (subject.type === "deferral") return yield* staleStart(orgId, subject.itemId);
      if (subject.type === "scheduled_task") {
        const schedule = yield* KinSchedules.readSchedule(sql, orgId, subject.itemId);
        if (schedule !== undefined) {
          // Paused, or its setter gone, since it was queued: the run is dropped.
          const task = yield* KinSchedules.readNativeTask(sql, schedule.taskId);
          if (task === undefined || !(yield* KinSchedules.runnable(sql, schedule, task)))
            return true;
          // A feed with every number already recorded for the period has nothing to fetch.
          return (
            (yield* feedOf(orgId, schedule.scheduleId)) !== undefined &&
            (yield* feedTurn(orgId, schedule.scheduleId, yield* Clock.currentTimeMillis)) ===
              undefined
          );
        }
        return yield* memory
          .readItemQuietly(orgId, subject.itemId, "triggers")
          .pipe(Effect.as(false), Effect.catchTags({ MemoryNotFound: () => Effect.succeed(true) }));
      }
      // A proposal or client terms approved before Kin wrote them itself: written now, no turn.
      if (
        subject.type === "question" &&
        subject.approved === true &&
        Option.isSome(records) &&
        Option.isSome(chat)
      )
        return yield* writeQueuedApproval(
          { orgId, agentId: event.agentId, wakeupId },
          chat.value,
        ).pipe(Effect.provideService(KinRecords, records.value));
      if (
        subject.type !== "question" ||
        subject.undone === true ||
        subject.answered === true ||
        subject.lapsed === true
      )
        return false;
      if (subject.dismissed === true) return yield* dismissalGone(orgId, subject);
      const due = yield* dueTurnText(orgId, subject.questionId, yield* Clock.currentTimeMillis);
      return due === undefined;
    },
    (effect) =>
      effect.pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.orElseSucceed(() => false),
      ),
  );
  const settings = yield* ServerSettingsService;
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry);
  const paused = (orgId: KinOrgId) =>
    isOrgPaused(orgId).pipe(Effect.provideService(SqlClient.SqlClient, sql));
  const provideSql = Effect.provideService(SqlClient.SqlClient, sql);
  const wasStopped = (row: typeof RunningRow.Type) =>
    KinEventQueue.wasPersonStopped(row).pipe(provideSql);
  const sharedTurn = (row: typeof RunningRow.Type) =>
    effectiveAudience(row).pipe(
      provideSql,
      Effect.map((audience) => audience === "shared"),
    );
  const isAborted = (row: {
    readonly orgId: KinOrgId;
    readonly agentId: KinAgentId;
    readonly wakeupId: KinWakeupId;
  }) => aborted(row).pipe(provideSql);
  const leadThreadIds = Effect.fn("WakeupRunner.leadThreadIds")(function* (orgId: KinOrgId) {
    const rows = yield* sql<{
      threadId: string;
    }>`SELECT thread_id AS "threadId" FROM kin_leads WHERE org_id = ${orgId} AND thread_id IS NOT NULL ORDER BY thread_id`;
    return new Set(rows.map((row) => row.threadId));
  });
  const threadActivity = Effect.fn("WakeupRunner.threadActivity")(function* (orgId: KinOrgId) {
    const leadThreads = yield* leadThreadIds(orgId);
    return yield* Stream.fromPubSub(runActivity).pipe(
      Stream.filter((threadId) => leadThreads.has(threadId)),
      Stream.runHead,
    );
  });

  const lead = Effect.fn("WakeupRunner.lead")(function* (orgId: KinOrgId, agentId: KinAgentId) {
    const [row] = yield* sql`SELECT l.org_id AS "orgId", l.agent_id AS "agentId", l.name,
      l.level, l.thread_id AS "threadId", l.models_json AS model, o.name AS "orgName", a.retired_at AS "retiredAt"
      FROM kin_leads l JOIN kin_agents a ON a.org_id = l.org_id AND a.agent_id = l.agent_id
      JOIN kin_orgs o ON o.org_id = l.org_id WHERE l.org_id = ${orgId} AND l.agent_id = ${agentId}`;
    return yield* decodeLead(row);
  });
  // One pass per retirement; a lead restored and retired again gets another.
  const retired = new Set<string>();
  const retire = Effect.fn("WakeupRunner.retire")(function* (record: typeof LeadRow.Type) {
    if (record.retiredAt === null) return;
    const pass = `${record.agentId}:${record.retiredAt}`;
    if (retired.has(pass)) return;
    yield* queue.expireAgent(record.orgId, record.agentId);
    // The owner's thread and every chat's.
    const live = yield* sql<{ threadId: ThreadId }>`SELECT thread_id AS "threadId"
      FROM kin_agent_threads WHERE org_id = ${record.orgId} AND agent_id = ${record.agentId}
        AND ended_at IS NULL ORDER BY thread_id`;
    for (const threadId of new Set([
      ...(record.threadId === null ? [] : [record.threadId]),
      ...live.map((row) => row.threadId),
    ])) {
      yield* threads
        .stopDelegatedTasks({
          threadId,
          commandId: CommandId.make(`kin-retired:${threadId}:${record.retiredAt}`),
          reason: "This agent was retired.",
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Kin could not stop a retired agent's tasks", { threadId, cause }),
          ),
        );
      const stopped = yield* threads.forceStopThread({ threadId });
      if (stopped.outcome === "releasing") return;
      yield* sessionContext?.forget(threadId).pipe(provideSql) ?? Effect.void;
      yield* identity
        .endAgentThread({ orgId: record.orgId, threadId })
        .pipe(Effect.catchTags({ KinChatError: () => Effect.succeed(false) }));
    }
    retired.add(pass);
  });
  const capture = Effect.fn("WakeupRunner.capture")(function* (
    row: typeof RunningRow.Type,
    completed: boolean,
    snapshot?: PendingSnapshot,
  ) {
    if (row.threadId === null) return;
    const threadId = row.threadId;
    const unread = sessionContext?.take(threadId) !== undefined;

    if (row.runId === null) return;
    const runIds = new Set([row.runId]);
    for (const run of yield* runsFrom(threads, row.threadId, row.runId)) {
      if (
        KinIdentity.isAdoptedRunMessage(row.wakeupId, run.userMessageId) ||
        (run.restartContinuationOfRunId !== undefined &&
          runIds.has(run.restartContinuationOfRunId)) ||
        (run.usageLimitContinuationOfRunId !== undefined &&
          runIds.has(run.usageLimitContinuationOfRunId))
      )
        runIds.add(run.id);
    }
    // Every attempt of those runs, retries and steering restarts included, by T3's run index.
    const attempts = yield* sql<{ attemptId: string }>`SELECT attempt_id AS "attemptId"
      FROM orchestration_v2_projection_run_attempts
      WHERE thread_id = ${row.threadId} AND run_id IN ${sql.in([...runIds])} ORDER BY attempt_id`;
    const { thread, providerTurns } = yield* threads.getThreadRecords(
      row.threadId,
      ["providerTurns"],
      {
        providerTurnAttemptIds: attempts.map((attempt) => RunAttemptId.make(attempt.attemptId)),
      },
    );
    const usage = providerTurns.map((turn) => ({
      providerTurnId: turn.id,
      ...(turn.turnTokenUsage === undefined ? {} : { turnTokenUsage: turn.turnTokenUsage }),
      ...(turn.tokenUsage === undefined ? {} : { tokenUsage: turn.tokenUsage }),
      usedTokens: turn.tokenUsage?.usedTokens,
    }));
    yield* budget.charge({ orgId: row.orgId, wakeupId: row.wakeupId, usage });
    // What the session carried and what the provider read from or wrote to its prompt cache; the
    // endpoint's "Kin endpoint tool list." line has the tool list's hash for the same thread.
    yield* Effect.gen(function* () {
      const last = providerTurns.reduce<(typeof providerTurns)[number] | undefined>(
        (latest, turn) =>
          turn.startedAt !== null &&
          (latest?.startedAt == null ||
            DateTime.toEpochMillis(turn.startedAt) >= DateTime.toEpochMillis(latest.startedAt))
            ? turn
            : latest,
        undefined,
      );
      const toolListSha = agentSessions?.lastToolList(threadId) ?? null;
      const contextTokens = last?.tokenUsage?.usedTokens ?? null;
      const completedAt = last?.completedAt ?? last?.startedAt;
      const lastRequestAt = completedAt == null ? null : DateTime.toEpochMillis(completedAt);
      const firstForkRead = yield* recordCachePartTurn(row, threadId, lastRequestAt).pipe(
        provideSql,
      );
      // A throwaway that sent its parent chat's saved summary used it up once its request went
      // out: today that wake resets the chat. One that never sent leaves the summary as it was.
      if (
        threadId.startsWith(OWNER_FORK_THREAD_PREFIX) &&
        lastRequestAt !== null &&
        sessionContext !== undefined
      ) {
        const [own] = yield* sql<{ summarized: number | null; chatId: string | null }>`SELECT
            json_extract(w.carry_json, '$.reason') = 'summary'
              AND json_type(w.carry_json, '$.throwaway') = 'true' AS summarized,
            t.chat_id AS "chatId"
          FROM kin_wakeups w
          JOIN kin_agent_threads t ON t.org_id = w.org_id AND t.thread_id = w.thread_id
          WHERE w.org_id = ${row.orgId} AND w.wakeup_id = ${row.wakeupId}`;
        const parent =
          own?.summarized === 1 && own.chatId !== null
            ? yield* ownerThreadOf(row.orgId, row.agentId, own.chatId)
            : undefined;
        if (parent !== undefined) yield* sessionContext.forget(parent).pipe(provideSql);
      }
      // A copy whose request was answered read its chat's opening, as the same wake run on the
      // parent would today: it counts on the parent's part, so keep-warm times from it. One refused
      // before any frame read nothing, as today's refused wake records nothing.
      if (
        threadId.startsWith(OWNER_FORK_THREAD_PREFIX) &&
        lastRequestAt !== null &&
        last?.startedAt != null
      ) {
        const [parent] = yield* sql<CachePart & { threadId: ThreadId }>`SELECT p.fingerprint,
            p.org_id AS "orgId", w.agent_id AS "agentId", p.seat, p.model, w.thread_id AS "threadId"
          FROM kin_wakeups w JOIN kin_cache_parts p ON p.fingerprint = w.cache_part
          JOIN kin_agent_threads t ON t.org_id = w.org_id AND t.thread_id = w.thread_id
          JOIN kin_agent_threads ft ON ft.org_id = w.org_id AND ft.thread_id = ${threadId}
          WHERE w.org_id = ${row.orgId} AND w.agent_id = ${row.agentId} AND w.kind = 'turn'
            AND t.chat_id = ft.chat_id
            AND substr(w.thread_id, 1, ${OWNER_CHAT_THREAD_PREFIX.length}) = ${OWNER_CHAT_THREAD_PREFIX}
          ORDER BY w.started_at DESC, w.wakeup_id DESC LIMIT 1`;
        if (parent !== undefined) {
          const { threadId: parentThread, ...part } = parent;
          const saved = yield* (
            sessionContext
              ?.previous({
                orgId: row.orgId,
                agentId: row.agentId,
                threadId: parentThread,
              })
              .pipe(provideSql) ?? Effect.undefined
          );
          yield* recordCopyRequest(
            part,
            {
              wakeupId: row.wakeupId,
              startedAt: DateTime.toEpochMillis(last.startedAt),
              lastRequestAt,
              read: firstForkRead,
            },
            threadId,
            saved?.roster === undefined
              ? undefined
              : {
                  scope: savedScope(saved.roster, yield* settings.getSettings),
                  sha: saved.roster.sha,
                },
          ).pipe(provideSql);
        }
      }
      if (firstForkRead !== undefined)
        yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.forkRead', ${firstForkRead})
          WHERE org_id = ${row.orgId} AND wakeup_id = ${row.wakeupId}`;
      const { now, wallNow } = yield* carryClocks;
      const lastRequestKinAt = lastRequestAt === null ? null : now - (wallNow - lastRequestAt);
      const [shadow] = yield* sql<{
        background: number | null;
        carry: number | null;
        reason: string | null;
        chatId: string | null;
        chatSeq: number | null;
        chatChangeSeq: number | null;
        sent: string | null;
        bootId: string | null;
        beside: number | null;
        previousContext: number | null;
      }>`
        UPDATE kin_wakeups SET context_tokens = ${contextTokens}, last_request_at = ${lastRequestAt},
          last_request_kin_at = ${lastRequestKinAt},
          carry_json = json_set(carry_json, '$.toolListSha', ${toolListSha})
        WHERE org_id = ${row.orgId} AND wakeup_id = ${row.wakeupId}
        RETURNING json_extract(carry_json, '$.background') AS background,
          json_extract(carry_json, '$.carry') AS carry,
          json_extract(carry_json, '$.reason') AS reason,
          json_extract(carry_json, '$.sent') AS sent,
          json_extract(carry_json, '$.bootId') AS "bootId",
          json_extract(delta_json, '$.beside') AS beside,
          json_extract(carry_json, '$.contextTokens') AS "previousContext",
          json_extract(carry_json, '$.cursor.chatId') AS "chatId",
          json_extract(carry_json, '$.cursor.chatSeq') AS "chatSeq",
          json_extract(carry_json, '$.cursor.chatChangeSeq') AS "chatChangeSeq"`;
      if (
        completed &&
        (unread ||
          (shadow?.sent === "carried" &&
            shadow.beside === 1 &&
            shadow.bootId !== null &&
            shadow.bootId !== bootId))
      ) {
        yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.missed', json('true'))
          WHERE org_id = ${row.orgId} AND wakeup_id = ${row.wakeupId}`;
        yield* Effect.logWarning("Kin carried turn context not read", { wakeupId: row.wakeupId });
      }
      const marked = snapshot !== undefined && (yield* outsideRead(row));
      const ownerScoped = threadId.startsWith(OWNER_CHAT_THREAD_PREFIX);
      if (marked && !ownerScoped && snapshot?.audience !== undefined && shadow?.sent === "carried")
        yield* sessionContext?.forget(threadId).pipe(provideSql) ?? Effect.void;
      if (shadow?.chatId != null && shadow.chatSeq !== null && shadow.chatChangeSeq !== null) {
        const cursor = yield* captureChatCursor(row, {
          chatId: shadow.chatId,
          chatSeq: shadow.chatSeq,
          chatChangeSeq: shadow.chatChangeSeq,
        }).pipe(provideSql, Effect.option);
        if (Option.isSome(cursor)) {
          const held = yield* encodeShadowJson(cursor.value.heldChatChanges);
          yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json,
            '$.cursor.chatSeq', ${cursor.value.chatSeq},
            '$.cursor.heldChatChanges', json(${held}), '$.cursorCaptured', json('true'))
            WHERE org_id = ${row.orgId} AND wakeup_id = ${row.wakeupId}`;
          if (
            completed &&
            !unread &&
            snapshot !== undefined &&
            (ownerScoped
              ? snapshot.seen !== undefined &&
                (yield* ownerSessionAudience(row, shadow.chatId).pipe(
                  Effect.flatMap((scope) =>
                    scope !== undefined && scope.audience === (snapshot.audience ?? null)
                      ? ownerSessionWake(row, shadow.chatId!, scope)
                      : Effect.succeed(false),
                  ),
                  provideSql,
                ))
              : snapshot.audience !== undefined && (yield* singleChatWake(row, shadow.chatId))) &&
            sessionContext !== undefined &&
            last?.providerThreadId != null &&
            !marked &&
            !threadId.startsWith(OWNER_FORK_THREAD_PREFIX)
          ) {
            const [native] = yield* sql<{ id: string | null }>`
              SELECT json_extract(payload_json, '$.nativeThreadRef.nativeId') AS id
                FROM orchestration_v2_projection_provider_threads
                WHERE provider_thread_id = ${last.providerThreadId} AND thread_id = ${threadId}`;
            if (native?.id != null) {
              const roster = cacheSessions?.roster(threadId);
              yield* sessionContext.remember(
                {
                  ...row,
                  threadId,
                  chatId: KinChatId.make(shadow.chatId),
                  providerThreadId: last.providerThreadId,
                  nativeSessionId: native.id,
                },
                {
                  ...snapshotSignatures(snapshot),
                  ...(snapshot.seen === undefined ? {} : { seen: snapshot.seen }),
                  ...(snapshot.audience === undefined ? {} : { audience: snapshot.audience }),
                  ...(snapshot.standing === undefined ? {} : { standing: snapshot.standing }),
                  ...cursor.value,
                  ...(roster === undefined ? {} : { roster }),
                },
              );
            }
          }
        } else {
          yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.cursor', NULL)
            WHERE org_id = ${row.orgId} AND wakeup_id = ${row.wakeupId}`;
        }
      }
      const tokens = (pick: (usage: TurnTokenUsage) => number | undefined) =>
        providerTurns.reduce(
          (total, turn) =>
            total + (turn.turnTokenUsage === undefined ? 0 : (pick(turn.turnTokenUsage) ?? 0)),
          0,
        );
      const written = tokens((usage) => usage.cacheCreationTokens);
      const previousContext = shadow?.previousContext;
      // A copy whose request went out is a hit or a miss by its first read, whatever came after.
      const sentCopy = shadow?.sent === "fork" && lastRequestAt !== null;
      if (
        (completed || sentCopy) &&
        (shadow?.sent === "carried" || shadow?.sent === "fork") &&
        previousContext != null &&
        previousContext > 0
      ) {
        const growth = contextTokens === null ? null : contextTokens - previousContext;
        const missed =
          shadow.sent === "fork" && firstForkRead !== undefined
            ? firstForkRead < previousContext / 2
            : shadow.sent === "fork" && !completed
              ? // Sent, never measured, then failed: it may have written the whole history, so it
                // counts as a miss and two of them pause copying.
                true
              : growth !== null && written - Math.max(growth, 0) >= previousContext / 2;
        if (missed) {
          yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.missed', json('true'))
            WHERE org_id = ${row.orgId} AND wakeup_id = ${row.wakeupId}`;
          yield* Effect.logInfo(
            shadow.sent === "fork"
              ? "Kin fork missed the cache"
              : "Kin carried turn missed the cache",
            {
              wakeupId: row.wakeupId,
              contextTokens: previousContext,
              written,
              growth,
              ...(firstForkRead === undefined ? {} : { read: firstForkRead }),
            },
          );
        }
      }
      const [compaction] = yield* sql`SELECT 1 FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId} AND run_id IN ${sql.in([...runIds])}
          AND type = 'compaction' LIMIT 1`;
      if (compaction !== undefined)
        yield* sql`UPDATE kin_wakeups SET carry_json = json_set(carry_json, '$.compacted', json('true'))
          WHERE org_id = ${row.orgId} AND wakeup_id = ${row.wakeupId}`;
      const toolResults = yield* sql<{ tool: string; results: number; chars: number }>`
        WITH results AS (
          SELECT CASE type
            WHEN 'dynamic_tool' THEN substr(COALESCE(json_extract(payload_json, '$.toolName'), type), 1, 128)
            ELSE type END AS tool,
            CASE
              WHEN type = 'file_change' THEN json_extract(payload_json, '$.diffStr')
              WHEN type = 'web_search' THEN payload_json -> '$.results'
              WHEN json_type(payload_json, '$.output') = 'text' THEN json_extract(payload_json, '$.output')
              ELSE payload_json -> '$.output'
            END AS result
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND run_id IN ${sql.in([...runIds])}
            AND type IN ('dynamic_tool', 'command_execution', 'file_change', 'web_search')
        )
        SELECT tool, COUNT(*) AS results, SUM(length(result)) AS chars
        FROM results WHERE result IS NOT NULL
        GROUP BY tool ORDER BY chars DESC, tool LIMIT 12`;
      const hostSettings = yield* settings.getSettings;
      const driver = driverOf(hostSettings, thread.modelSelection);
      const [lead] = yield* sql<{ domain: string }>`SELECT domain FROM kin_leads
        WHERE org_id = ${row.orgId} AND agent_id = ${row.agentId} ORDER BY agent_id`;
      yield* Effect.logInfo("Kin wake-up context.", {
        agentId: row.agentId,
        wakeupId: row.wakeupId,
        threadId,
        threadKind: threadId.startsWith(TRIAGE_THREAD_PREFIX)
          ? "triage"
          : threadId.startsWith(REVIEW_THREAD_PREFIX)
            ? "review"
            : threadId.startsWith(BILLS_THREAD_PREFIX)
              ? "bills"
              : threadId.startsWith(SHARED_THREAD_PREFIX)
                ? "shared"
                : "owner",
        seat:
          lead === undefined
            ? null
            : isEngineeringDomain(lead.domain)
              ? "engineering"
              : (kinCharacterSeat(lead.domain) ?? "custom"),
        driver: driver ?? null,
        model: thread.modelSelection.model,
        background: shadow?.background === 1,
        instructionsSha256:
          driver === undefined
            ? null
            : NodeCrypto.createHash("sha256")
                .update(
                  leadThreadInstructions(threadId, driver, hostSettings.kinInstructionPlacement),
                )
                .digest("hex"),
        providerTurns: providerTurns.length,
        contextTokens,
        lastRequestAt,
        toolResults,
        carry: shadow?.carry == null ? null : { carry: shadow.carry === 1, reason: shadow.reason },
        inputTokens: tokens((usage) => usage.inputTokens),
        cacheReadTokens: tokens((usage) => usage.cachedInputTokens),
        cacheWriteTokens: written,
      });
    }).pipe(
      provideSql,
      Effect.catchCause((cause) => Effect.logWarning("Kin wake-up context log failed", { cause })),
    );
  });
  const endDisposable = Effect.fn("WakeupRunner.endDisposable")(
    function* (row: typeof RunningRow.Type) {
      const threadId = row.threadId;
      if (threadId === null || !threadId.startsWith(OWNER_FORK_THREAD_PREFIX)) return;
      yield* sessionContext?.forget(threadId).pipe(provideSql) ?? Effect.void;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* identity.endAgentThread({ orgId: row.orgId, threadId });
          const [fork] = yield* sql<{ chatId: string | null }>`SELECT chat_id AS "chatId"
            FROM kin_agent_threads WHERE org_id = ${row.orgId} AND thread_id = ${threadId}`;
          const clean =
            fork?.chatId == null
              ? null
              : ((yield* ownerThreadOf(row.orgId, row.agentId, fork.chatId)) ?? null);
          yield* sql`UPDATE kin_leads SET thread_id = ${clean}
            WHERE org_id = ${row.orgId} AND agent_id = ${row.agentId} AND thread_id = ${threadId}`;
        }),
      );
    },
    (effect, row) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Kin could not end a disposable wake thread", {
            threadId: row.threadId,
            cause,
          }),
        ),
      ),
  );
  const clearQuietMark = (orgId: KinOrgId, wakeupId: KinWakeupId, before?: number) =>
    sql`UPDATE kin_wakeups SET quiet_since = NULL
      WHERE org_id = ${orgId} AND wakeup_id = ${wakeupId}
        AND ${before === undefined ? sql`quiet_since IS NOT NULL` : sql`quiet_since < ${before}`}`.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Kin couldn't clear its quiet run", { orgId, wakeupId, cause }),
      ),
    );
  const endQuietWait = Effect.fn("WakeupRunner.endQuietWait")(
    function* (row: typeof RunningRow.Type) {
      const { orgId, wakeupId } = row;
      yield* clearQuietMark(orgId, wakeupId);
      if (Option.isNone(chat)) return;
      const [wake] = yield* sql<{ status: string }>`SELECT status FROM kin_wakeups
      WHERE org_id = ${orgId} AND wakeup_id = ${wakeupId}`;
      yield* closeQuietRunCards(row, wake?.status).pipe(
        Effect.provideService(KinChatService, chat.value),
        provideSql,
      );
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Kin couldn't close its quiet run cards", { cause }),
    ),
  );
  const wait = Effect.fn("WakeupRunner.wait")(
    function* (row: typeof RunningRow.Type, projectId: ProjectId, snapshot?: PendingSnapshot) {
      if (row.threadId === null || row.runId === null) return;
      const threadId = row.threadId;
      const runId = row.runId;
      const { orgId, agentId, wakeupId } = row;
      // Recovery resumes the count from the thread, so steer ids stay stable. T3's table has no
      // org; the thread is this wake-up's own.
      const steerPrefix = KinIdentity.steerMessagePrefix(wakeupId);
      const [wakeState] = yield* sql<{ steers: number; background: number | null }>`
        SELECT json_extract(carry_json, '$.background') AS background,
          (SELECT COUNT(*) FROM orchestration_v2_projection_messages WHERE thread_id = ${threadId}
            AND substr(message_id, 1, ${steerPrefix.length}) = ${steerPrefix}) AS steers
        FROM kin_wakeups WHERE org_id = ${orgId} AND wakeup_id = ${wakeupId}`;
      const landed = wakeState?.steers ?? 0;
      const steered =
        landed === 0
          ? []
          : (yield* threads.getThreadRecords(threadId, ["messages"], {
              messageIds: Array.from({ length: landed }, (_, index) =>
                MessageId.make(KinIdentity.steerMessageId(wakeupId, index + 1)),
              ),
            })).messages;
      const steering = {
        // A new message waits for the agent’s own model rather than joining this background turn.
        open: wakeState?.background !== 1,
        steers: landed,
        // The session holds a steer's framing once it read one; a taken run's first steer is the
        // whole prompt, which has none.
        framed: steered.some((message) => message.text.includes(STEER_CLOSING)),
        lock: yield* Semaphore.make(1),
      };
      const waitingSince = yield* Clock.currentTimeMillis;
      lastWork.set(threadId, waitingSince);
      const lastActivity = () => lastWork.get(threadId) ?? waitingSince;
      const quietUntil = () => lastActivity() + RUN_SILENCE_MS;
      // The grant lasts as long as the wake-up may run, so a slow first reply still lands.
      const holdFloor = Effect.fn("WakeupRunner.holdFloor")(function* (whileWaiting = false) {
        const claimed = yield* sql<{ messageId: string }>`
          SELECT json_extract(json, '$.messageId') AS "messageId" FROM kin_events
          WHERE org_id = ${orgId} AND wakeup_id = ${wakeupId} AND state = 'claimed'
            AND tag IN ${sql.in(PERSON_TAGS)} ORDER BY event_id`;
        yield* floor.renew({
          orgId,
          agentId,
          until: whileWaiting ? (yield* Clock.currentTimeMillis) + RUN_SILENCE_MS : quietUntil(),
          messageIds: claimed.map((event) => KinMessageId.make(event.messageId)),
        });
      });
      const keepFloor = (whileWaiting = false) =>
        holdFloor(whileWaiting).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Kin could not hold a working wake-up's floor", {
              orgId,
              wakeupId,
              cause,
            }),
          ),
        );
      const steer = Effect.fn("WakeupRunner.steer")(function* () {
        if (!steering.open) return;
        let events = yield* queue.steer({ orgId, agentId, wakeupId });
        for (const group of (yield* admitEvents(orgId, agentId, events)).held) {
          const ids = new Set(group.events.map((event) => event.eventId));
          yield* deferEvents({ orgId, agentId, wakeupId, ...group });
          yield* onCards(Bills.paused(orgId, group.events, group.nextReset));
          events = events.filter((event) => !ids.has(event.eventId));
        }
        if (events.length === 0) return;
        // An owner-only turn takes no message that would let someone else read its reply, and a
        // turn a join or clear aborted after the claim takes none: those wait for the next
        // wake-up, and this one stops taking more.
        if (
          (yield* isAborted(row)) ||
          (yield* audienceChanged({ orgId, agentId, wakeupId }).pipe(provideSql)) ||
          ((threadId.startsWith(OWNER_CHAT_THREAD_PREFIX) ||
            threadId.startsWith(OWNER_FORK_THREAD_PREFIX)) &&
            !(yield* Effect.gen(function* () {
              const [scope] = yield* sql<{ chatId: string }>`SELECT chat_id AS "chatId"
                FROM kin_agent_threads WHERE org_id = ${orgId} AND thread_id = ${threadId}
                  AND chat_id IS NOT NULL AND ended_at IS NULL`;
              if (scope === undefined) return false;
              const owner = yield* ownerSessionAudience(row, scope.chatId);
              return owner !== undefined && (yield* ownerSessionWake(row, scope.chatId, owner));
            }).pipe(provideSql)))
        ) {
          steering.open = false;
          yield* queue.release({
            orgId,
            wakeupId,
            eventIds: events.map((event) => event.eventId),
            notBefore: yield* Clock.currentTimeMillis,
            countAttempt: false,
          });
          return;
        }
        steering.steers++;
        const n = steering.steers;
        const messageId = MessageId.make(KinIdentity.steerMessageId(wakeupId, n));
        const first = !steering.framed;
        steering.framed = true;
        const deliver = Effect.gen(function* () {
          const { text, attachments, fileShown } = yield* turnContent.prepare({
            text: yield* prompt.steer({
              orgId,
              agentId,
              wakeupId,
              events,
              first,
            }),
            attachments: yield* prompt.attachments({ orgId, events }),
            billPhotos: billPhotoMode(events),
            offersBillsAdd: yield* offersBillsAdd(
              row,
              (yield* recordedAudience({ orgId, wakeupId }).pipe(provideSql)) === "shared",
            ),
          });
          yield* holdFloor();
          if (yield* wasStopped(row)) return;
          if (fileShown) yield* markFileRead(row, "file").pipe(provideSql);
          if (attachments.some(shownAsPicture)) yield* markFileRead(row, "photo").pipe(provideSql);
          if (Option.isSome(bridge))
            yield* bridge.value.steered(orgId, wakeupId, {
              n,
              eventIds: events.map((event) => event.eventId),
            });
          const send = (mode: "steer" | "queue") =>
            threads.sendToThread({
              commandId: CommandId.make(`kin-steer:${wakeupId}:${n}:${mode}`),
              projectId,
              threadId,
              messageId,
              text,
              attachments,
              mode,
              createdBy: "system",
              creationSource: "server",
            });
          // Past its turn, the steer starts a run this wake-up adopts.
          yield* send("steer").pipe(
            Effect.catchTags({
              ThreadManagementNoSteerableRunError: () =>
                wasStopped(row).pipe(
                  Effect.flatMap((stopped) => (stopped ? Effect.void : send("queue"))),
                ),
            }),
          );
        });
        // A steer that may have landed is never re-sent; one that did not goes back to the queue.
        yield* deliver.pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              const landed =
                (yield* threads.getThreadRecords(threadId, ["messages"], {
                  messageIds: [messageId],
                })).messages.length > 0;
              if (landed) return;
              steering.steers--;
              steering.framed = !first;
              yield* Effect.logWarning("Kin steer failed; its messages wait", {
                orgId,
                wakeupId,
                errorTag: error._tag,
              });
              yield* queue.release({
                orgId,
                wakeupId,
                eventIds: events.map((event) => event.eventId),
                notBefore: yield* Clock.currentTimeMillis,
                countAttempt: false,
              });
            }),
          ),
        );
      });
      const steerer = yield* Effect.gen(function* () {
        while (true) {
          const changed = yield* queue.changes(orgId);
          yield* steering.lock.withPermits(1)(
            steer().pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Kin steer failed", { orgId, wakeupId, cause }),
              ),
            ),
          );
          yield* changed;
        }
      }).pipe(Effect.forkChild);
      let current = runId;
      let asked = 0;
      const markQuiet = (since: number) =>
        sql`UPDATE kin_wakeups SET quiet_since = ${since}
          WHERE org_id = ${orgId} AND wakeup_id = ${wakeupId} AND status = 'running'
            AND quiet_since IS NOT ${since}`.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Kin couldn't mark its quiet run", { orgId, wakeupId, cause }),
          ),
        );
      const eachQuietWindow = Effect.fn("WakeupRunner.eachQuietWindow")(function* (
        quietSince: number | null,
      ) {
        if (quietSince === null) yield* clearQuietMark(orgId, wakeupId, lastActivity());
        else yield* markQuiet(quietSince);
        yield* keepFloor(true);
      });
      const onQuiet = Effect.fn("WakeupRunner.onQuiet")(function* (
        ask: 1 | 2,
        since: number,
        currentRunId: RunId,
      ) {
        asked = ask;
        yield* markQuiet(since);
        if (Option.isNone(bridge) || Option.isNone(chat)) return;
        const lane = yield* bridge.value.lane(row);
        if (
          Option.isSome(lane) &&
          lane.value.owed &&
          lane.value.team !== true &&
          lane.value.quiet !== true
        )
          yield* postQuietRunCard({ orgId, agentId, wakeupId, lane: lane.value, ask }, threads, {
            threadId,
            runId: currentRunId,
          }).pipe(
            Effect.provideService(KinChatService, chat.value),
            provideSql,
            Effect.catchCause((cause) =>
              Effect.logWarning("Kin couldn't post a quiet run card", { cause }),
            ),
          );
      });
      const result = yield* Effect.gen(function* () {
        while (true) {
          const result = yield* waitAsking(
            threads,
            { projectId, threadId, runId: current },
            lastActivity,
            eachQuietWindow,
            (ask, since) => onQuiet(ask, since, current),
            asked,
          );
          // Under the steer lock, so no steer lands once the wake-up stops waiting.
          const next = yield* steering.lock.withPermits(1)(
            Effect.gen(function* () {
              const after =
                (yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [current] })).runs[0]
                  ?.ordinal ?? 0;
              const adopted =
                result.timedOut || (yield* isAborted(row)) || (yield* wasStopped(row))
                  ? undefined
                  : (yield* threads.getThreadRecords(threadId, ["runs"], {
                      runStatuses: ["queued", ...ThreadManagementService.ACTIVE_RUN_STATUSES],
                    })).runs
                      .filter(
                        (run) =>
                          run.ordinal > after &&
                          isSteerRun(wakeupId, run) &&
                          // A provider failure holds the queue: a held run never starts by itself.
                          ((run.status === "queued" && run.queueHeld !== true) ||
                            ThreadManagementService.isActiveRun(run)),
                      )
                      .toSorted((a, b) => a.ordinal - b.ordinal)[0];
              if (adopted === undefined) steering.open = false;
              return adopted;
            }),
          );
          if (next === undefined) return result;
          current = next.id;
        }
      });
      yield* Fiber.interrupt(steerer);
      // Its steers still queued would start with no wake-up to own them, or hold the lead's
      // queue for good; they go, and their messages return with the rest of its events.
      const final = yield* turnRecords(threads, threadId, runId, {
        turnItemTypes: ["error"],
        turnItemStatuses: ["failed"],
      });
      for (const leftover of final.runs) {
        if (leftover.status !== "queued" || !isSteerRun(wakeupId, leftover)) continue;
        yield* threads
          .dispatch({
            type: "queued-run.cancel",
            commandId: CommandId.make(`kin-steer-cancel:${wakeupId}:${leftover.id}`),
            threadId,
            runId: leftover.id,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Kin could not cancel a queued steer", { orgId, wakeupId, cause }),
            ),
          );
      }
      const ended = result.timedOut
        ? "timed_out"
        : result.run?.status === "completed"
          ? "completed"
          : "failed";
      // The stop switch interrupted this run: hand its events back without spending an attempt.
      const stopped = ended === "failed" && (yield* paused(row.orgId));
      // A person's Stop survives provider completion, adoption, and recovery.
      const status =
        !stopped &&
        ((yield* wasStopped(row)) || (ended === "failed" && result.run?.status === "interrupted"))
          ? "interrupted"
          : ended;
      const setup = status === "failed" ? setupFailureIn(final, runId) : null;
      const failure = status === "failed" ? providerFailureIn(final, runId) : null;
      const ranOn = final.runs.find((run) => run.id === runId)?.modelSelection;
      if (
        setup === "model" &&
        failure !== null &&
        ranOn !== undefined &&
        Option.isSome(refusals) &&
        modelNotOffered(failure, ranOn.model)
      )
        yield* refusals.value.refused({ orgId: row.orgId, selection: ranOn });
      // Someone besides the owner joined while it worked: it says nothing more, and a fresh
      // wake-up answers its events (`KinEventQueue.finish`).
      let abandoned = yield* isAborted(row);
      let forced = false;
      yield* Effect.gen(function* () {
        if (result.timedOut) {
          yield* threads.interruptThread({
            projectId,
            threadId,
            runId: result.run?.id ?? current,
            commandId: CommandId.make(`kin-timeout:${row.wakeupId}`),
          });
          const settled = yield* threads.waitForThread({
            projectId,
            threadId,
            runId: current,
            timeoutMs: 30_000,
          });
          // It ignored the interrupt: its tasks and its agent are ended for certain, as retiring does.
          if (settled.timedOut) {
            forced = true;
            yield* threads
              .stopDelegatedTasks({
                threadId,
                commandId: CommandId.make(`kin-timeout-stop:${row.wakeupId}`),
                reason: "Its turn took too long and was stopped.",
              })
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Kin could not stop a stuck turn's tasks", { threadId, cause }),
                ),
              );
            yield* threads
              .forceStopThread({ threadId, runId: current })
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Kin could not force-stop a stuck turn", { threadId, cause }),
                ),
              );
          }
        }
        // The reply lands before memory commits, while the wake-up still owns its lane. Its run
        // just ended, so the floor's grant counts from now; a rescue turn that keeps working
        // keeps it a window at a time, as the run did, and one gone silent lets it lapse.
        if (Option.isSome(bridge) && !stopped && !abandoned) {
          const completing = bridge.value.complete({
            orgId: row.orgId,
            wakeupId: row.wakeupId,
            projectId,
            rootRunId: runId,
            rescue: status === "completed",
            stopped: status === "interrupted",
          });
          if (status === "completed") {
            lastWork.set(threadId, yield* Clock.currentTimeMillis);
            yield* keepFloor();
            const holdingFloor = Effect.gen(function* () {
              while (true) {
                const left = quietUntil() - (yield* Clock.currentTimeMillis);
                if (left <= 0) return yield* Effect.never;
                yield* Effect.sleep(left);
                yield* keepFloor();
              }
            });
            yield* Effect.raceFirst(completing, holdingFloor);
          } else yield* completing;
        }
        // Settled unless a join aborted it first; a join after this has nothing to abort.
        if (!abandoned)
          abandoned =
            (yield* sql`UPDATE kin_wakeups SET settled_at = ${yield* Clock.currentTimeMillis}
              WHERE org_id = ${row.orgId} AND wakeup_id = ${row.wakeupId} AND aborted_at IS NULL
              RETURNING wakeup_id`).length === 0;
        if (abandoned) yield* Effect.logInfo("Kin wake-up aborted for its audience", row);
        // A turn someone else could read keeps only what it saved as the team's (`LeadMemory`),
        // and only when its prompt was built for them: one that turned shared midway, or was
        // aborted, leaves nothing. With nothing saved it leaves no journal entry either.
        const shared = Option.isSome(writer) && !abandoned && (yield* sharedTurn(row));
        const keeps =
          shared &&
          Option.isSome(writer) &&
          (yield* recordedAudience(row).pipe(provideSql)) === "shared" &&
          (yield* writer.value
            .staged(row.orgId, row.wakeupId)
            .pipe(Effect.orElseSucceed(() => false)));
        if (Option.isSome(writer) && (abandoned || (shared && !keeps)))
          yield* writer.value.discard(row.orgId, row.wakeupId);
        else if (Option.isSome(writer)) {
          const { commit } = yield* writer.value.commitWakeup(
            row.orgId,
            row.wakeupId,
            status === "completed" ? "completed" : "failed",
          );
          yield* sql`UPDATE kin_wakeups SET memory_commit = ${commit} WHERE org_id = ${row.orgId} AND wakeup_id = ${row.wakeupId}`;
        }
        yield* capture(row, status === "completed" && !abandoned, snapshot).pipe(
          Effect.ensuring(endDisposable(row)),
        );
        if (stopped)
          yield* queue.release({
            orgId: row.orgId,
            wakeupId: row.wakeupId,
            countAttempt: false,
            notBefore: (yield* Clock.currentTimeMillis) + PAUSE_POLL_INTERVAL_MS,
          });
        else yield* finishWakeup(row, status, setup, failure, forced);
      }).pipe(
        Effect.onExit((exit) =>
          result.timedOut && Exit.isFailure(exit)
            ? queue
                .finish({ orgId: row.orgId, wakeupId: row.wakeupId, status: "timed_out" })
                .pipe(Effect.ignore)
            : Effect.void,
        ),
      );
      if (status === "completed" && !abandoned)
        yield* threads.settleThread({
          threadId: row.threadId,
          commandId: CommandId.make(`kin-settle:${row.wakeupId}`),
          byOwnAgent: true,
        });
      return status;
    },
    (effect, row) =>
      effect.pipe(
        Effect.onExit((exit) =>
          Exit.isFailure(exit) && Option.isSome(writer)
            ? writer.value.discard(row.orgId, row.wakeupId).pipe(Effect.ignore)
            : Effect.void,
        ),
        Effect.ensuring(endQuietWait(row)),
        Effect.ensuring(endReply(row)),
        Effect.ensuring(
          Effect.sync(() => {
            if (row.threadId !== null) lastWork.delete(row.threadId);
          }),
        ),
      ),
  );
  const clearMissingThread = Effect.fn("WakeupRunner.clearMissingThread")(function* (
    row: typeof RunningRow.Type,
  ) {
    if (row.threadId === null) return;
    const threadId = row.threadId;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const existing =
          yield* sql`SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`;
        if (existing.length > 0) return;
        const registered =
          yield* sql`SELECT 1 FROM kin_agent_threads WHERE org_id = ${row.orgId} AND agent_id = ${row.agentId} AND thread_id = ${threadId} AND ended_at IS NULL`;
        if (registered.length > 0) yield* identity.endAgentThread({ orgId: row.orgId, threadId });
        yield* sessionContext?.forget(threadId).pipe(provideSql) ?? Effect.void;
        yield* sql`UPDATE kin_leads SET thread_id = NULL WHERE org_id = ${row.orgId} AND agent_id = ${row.agentId} AND thread_id = ${threadId}`;
      }),
    );
  });
  const cleanup = Effect.fn("WakeupRunner.cleanup")(function* (
    row: typeof RunningRow.Type,
    interrupted: boolean | "retry" = false,
    failure: unknown = null,
    snapshot?: PendingSnapshot,
  ) {
    // An interrupted wake-up lands what it staged: the agent may already have said it saved it,
    // and its events may be done. Otherwise, staged changes are dropped.
    if (Option.isSome(writer)) {
      const memory = writer.value;
      const landed =
        interrupted &&
        (yield* memory.staged(row.orgId, row.wakeupId).pipe(Effect.orElseSucceed(() => false)))
          ? yield* memory.commitWakeup(row.orgId, row.wakeupId, "completed").pipe(
              Effect.tap(
                ({ commit }) =>
                  sql`UPDATE kin_wakeups SET memory_commit = ${commit} WHERE org_id = ${row.orgId} AND wakeup_id = ${row.wakeupId}`,
              ),
              Effect.as(true),
              Effect.catchCause((cause) =>
                Effect.logError("Kin couldn't land a stopped wake-up's memory", {
                  wakeupId: row.wakeupId,
                  cause,
                }).pipe(Effect.as(false)),
              ),
            )
          : false;
      if (!landed) yield* memory.discard(row.orgId, row.wakeupId).pipe(Effect.ignore);
    }
    yield* endReply(row);
    const [running] =
      yield* sql`SELECT 1 FROM kin_wakeups WHERE org_id = ${row.orgId} AND wakeup_id = ${row.wakeupId} AND status = 'running'`;
    if (running === undefined) return;
    if (row.threadId !== null) {
      const projection = yield* threads.getThreadRecords(row.threadId, []).pipe(Effect.option);
      if (Option.isSome(projection))
        yield* threads
          .interruptThread({
            projectId: projection.value.thread.projectId,
            threadId: row.threadId,
            ...(row.runId === null ? {} : { runId: row.runId }),
            commandId: CommandId.make(`kin-exit:${row.wakeupId}`),
          })
          .pipe(Effect.ignore);
    }
    if (row.threadId?.startsWith(OWNER_FORK_THREAD_PREFIX) !== true)
      yield* clearMissingThread(row).pipe(Effect.ignore);
    yield* capture(row, false, snapshot).pipe(Effect.ensuring(endDisposable(row)), Effect.ignore);
    if (interrupted === "retry") {
      const lane = Option.isSome(bridge) ? yield* bridge.value.lane(row) : Option.none();
      const released = yield* queue.release({
        orgId: row.orgId,
        wakeupId: row.wakeupId,
        countAttempt: true,
        attemptLimit: "run",
        notBefore: yield* Clock.currentTimeMillis,
      });
      const cardTaps = yield* cardTapsOf(row.orgId, released.failedEventIds);
      yield* settleCardTaps(row.orgId, cardTaps);
      if (
        released.failedEventIds.length > cardTaps.length &&
        Option.isSome(bridge) &&
        Option.isSome(lane)
      )
        yield* bridge.value.failed({
          orgId: row.orgId,
          wakeupId: row.wakeupId,
          lane: lane.value,
          outcome: "gave_up",
        });
    } else if (interrupted) yield* queue.requeueUnfinished(row.orgId, row.wakeupId);
    else yield* finishWakeup(row, "failed", null, failure);
  });

  /** One line per wake-up: each stage's ms since the first claimed event was queued. */
  const logLatency = Effect.fn("WakeupRunner.logLatency")(
    function* (orgId: KinOrgId, wakeupId: KinWakeupId) {
      const [row] = yield* sql<{
        status: string;
        enqueuedAt: number | null;
        claimedAt: number;
        preparedAt: number | null;
        launchedAt: number | null;
        firstTokenAt: number | null;
        postedAt: number | null;
      }>`SELECT status, enqueued_at AS "enqueuedAt", started_at AS "claimedAt",
          prepared_at AS "preparedAt", launched_at AS "launchedAt",
          first_token_at AS "firstTokenAt", posted_at AS "postedAt"
        FROM kin_wakeups WHERE org_id = ${orgId} AND wakeup_id = ${wakeupId}
        ORDER BY wakeup_id`.pipe(Effect.mapError(toPersistenceSqlError("WakeupRunner.logLatency")));
      const enqueuedAt = row?.enqueuedAt;
      if (row === undefined || enqueuedAt == null) return;
      const since = (at: number | null) => (at === null ? null : at - enqueuedAt);
      yield* Effect.logInfo("Kin wake-up latency", {
        orgId,
        wakeupId,
        status: row.status,
        claimedMs: since(row.claimedAt),
        preparedMs: since(row.preparedAt),
        launchedMs: since(row.launchedAt),
        firstTokenMs: since(row.firstTokenAt),
        postedMs: since(row.postedAt),
      });
    },
    Effect.catchCause((cause) => Effect.logWarning("Kin wake-up latency log failed", { cause })),
  );

  const forkMissStreak = Effect.fn("WakeupRunner.forkMissStreak")(function* (
    orgId: KinOrgId,
    agentId: KinAgentId,
  ) {
    const recent = yield* sql<{ missed: number; startedAt: number }>`SELECT
      json_type(carry_json, '$.missed') IS 'true' AS missed, started_at AS "startedAt"
      FROM kin_wakeups WHERE org_id = ${orgId} AND agent_id = ${agentId}
        AND kind = 'turn' AND json_extract(carry_json, '$.sent') = 'fork'
        AND last_request_at IS NOT NULL
      ORDER BY started_at DESC, wakeup_id DESC LIMIT 2`;
    const [latest, earlier] = recent;
    if (latest?.missed !== 1 || earlier?.missed !== 1) return false;
    const elapsed = (yield* Clock.currentTimeMillis) - latest.startedAt;
    return elapsed >= 0 && elapsed < 24 * 60 * 60_000;
  });

  // Where a fork would rebuild the briefing that carrying reads warm, the wake takes today's road.
  const forkUsable = Effect.fn("WakeupRunner.forkUsable")(function* (
    orgId: KinOrgId,
    agentId: KinAgentId,
    wakeupId: KinWakeupId,
    threadId: ThreadId,
    clean: { readonly nativeSessionId?: string; readonly summary: string | null } | undefined,
  ) {
    // Today the summary goes once, then the outside read resets the chat; a copy would keep it.
    if (!clean?.nativeSessionId || clean.summary !== null) return false;
    const [last] = yield* sql<{ contextTokens: number | null }>`SELECT
      context_tokens AS "contextTokens" FROM kin_wakeups
      WHERE org_id = ${orgId} AND agent_id = ${agentId} AND thread_id = ${threadId}
        AND kind = 'turn' AND wakeup_id <> ${wakeupId}
      ORDER BY last_request_at DESC NULLS LAST, started_at DESC, wakeup_id DESC LIMIT 1`;
    return (
      last?.contextTokens != null &&
      last.contextTokens <= FORK_MAX_CONTEXT_TOKENS &&
      !(yield* forkMissStreak(orgId, agentId))
    );
  });

  const ownerThreadOf = Effect.fn("WakeupRunner.ownerThreadOf")(function* (
    orgId: KinOrgId,
    agentId: KinAgentId,
    chatId: string,
  ) {
    const [live] = yield* sql<{ threadId: ThreadId }>`SELECT thread_id AS "threadId"
      FROM kin_agent_threads WHERE org_id = ${orgId} AND agent_id = ${agentId}
        AND ended_at IS NULL AND chat_id = ${chatId}
        AND substr(thread_id, 1, ${OWNER_CHAT_THREAD_PREFIX.length}) = ${OWNER_CHAT_THREAD_PREFIX}
      ORDER BY started_at DESC, thread_id DESC LIMIT 1`;
    return live?.threadId;
  });
  const changesFor = Effect.fn("WakeupRunner.sessionChanges")(function* (
    row: typeof RunningRow.Type,
    facts: Effect.Success<ReturnType<typeof carryFacts>>,
    cursor: Cursor,
    chatId: string,
    workChanges?: ReadonlyMap<string, ReadonlySet<number>>,
    definitions?: {
      readonly before: SessionDefinitions;
      readonly after: SessionDefinitions;
      readonly rulesHead?: string;
    },
  ) {
    const from = facts.previousCursor;
    if (from === undefined) return undefined;
    const zone = definitions?.after.zone ?? (yield* ownerZone(row.orgId).pipe(provideSql));
    const was = definitions?.before.standingRules;
    const current = definitions?.after.standingRules;
    const ruleChanged = was !== undefined && current !== undefined && was !== current;
    const ruleStamp =
      ruleChanged && cursor.memoryHead !== null
        ? yield* memory
            .standingChange(row.orgId, definitions?.rulesHead ?? cursor.memoryHead)
            .pipe(Effect.catch(() => Effect.undefined))
        : undefined;
    if (ruleChanged && ruleStamp === undefined) return { _tag: "unseen" } as const;
    const standing = renderStandingRuleChanges(
      standingRuleChanges(was, current, ruleStamp),
      cursor.at,
      zone,
    );
    const list = yield* sessionChanges({
      orgId: row.orgId,
      agentId: row.agentId,
      chatId,
      sessionWakeupIds: facts.sessionWakeupIds,
      ...(row.threadId?.startsWith(OWNER_CHAT_THREAD_PREFIX)
        ? { ownerWakeupId: row.wakeupId }
        : {}),
      from,
      to: cursor,
      now: cursor.at,
      zone,
      ...(workChanges === undefined ? {} : { workChanges }),
      ...(definitions === undefined
        ? {}
        : { definitions: { ...definitions, standingCount: standing.count } }),
    }).pipe(
      Effect.provideService(Memory.Memory, memory),
      provideSql,
      Effect.catchTags({
        SessionChangesNotOwnerChat: (error) =>
          Effect.logWarning("Kin session changes unavailable", {
            wakeupId: row.wakeupId,
            source: error._tag,
          }).pipe(Effect.as(undefined)),
        SessionChangesSourceFailed: (error) =>
          Effect.logWarning("Kin session changes unavailable", {
            wakeupId: row.wakeupId,
            source: error.source,
          }).pipe(Effect.as(undefined)),
      }),
    );
    return list === undefined
      ? undefined
      : {
          _tag: "ready" as const,
          rendered: renderSessionChanges(list.lines, list.overflow, standing.text),
          lines: list.shown + standing.count,
          overflow: list.overflow.length > 0,
        };
  });
  const deltaStats = (
    changes: Extract<Effect.Success<ReturnType<typeof changesFor>>, { _tag: "ready" }>,
    beside: boolean,
  ) =>
    encodeShadowJson({
      chars: changes.rendered?.length ?? 0,
      lines: changes.lines,
      overflow: changes.overflow,
      beside,
    });
  const runOnce = Effect.fn("WakeupRunner.runOnce")(
    function* (orgId: KinOrgId, agentId: KinAgentId) {
      if (Option.isSome(care)) yield* care.value.storageRecovered(orgId);
      const record = yield* lead(orgId, agentId);
      if (record.retiredAt !== null) return yield* retire(record);
      if (yield* paused(orgId)) return;
      if (record.threadId !== null) {
        const busy = yield* sql`SELECT 1 FROM kin_leads l
          WHERE l.org_id = ${orgId} AND l.agent_id = ${agentId}
            AND ${KinEventQueue.leadThreadBusy(sql, "l")}`;
        if (busy.length > 0) {
          yield* Effect.raceFirst(yield* queue.changes(orgId), threadActivity(orgId)).pipe(
            Effect.timeoutOrElse({ duration: 60_000, orElse: () => Effect.void }),
          );
          return;
        }
      }
      const wakeupId = KinWakeupId.make(yield* ulid);
      const startedAt = yield* Clock.currentTimeMillis;
      yield* warnIfLowOnSpace(orgId);
      let row: typeof RunningRow.Type = {
        orgId,
        agentId,
        wakeupId,
        threadId: null,
        runId: null,
        startedAt,
      };
      let snapshot: PendingSnapshot | undefined;
      yield* Effect.scoped(
        Effect.gen(function* () {
          let events = yield* Effect.acquireRelease(
            queue.claim({ orgId, agentId, wakeupId, model: record.model.model }).pipe(
              // Storage full before a turn could start: nothing was claimed; clean, once.
              Effect.tapCause((cause) =>
                Option.isSome(care) && troubleCause(cause) === "space"
                  ? care.value.storageFailed(orgId)
                  : Effect.void,
              ),
            ),
            (_, exit) =>
              cleanup(
                row,
                Exit.hasInterrupts(exit),
                Exit.isFailure(exit) ? exit.cause : null,
                snapshot,
              ).pipe(
                Effect.catch((error) =>
                  Effect.logError("Kin wake-up finalizer failed", {
                    orgId,
                    wakeupId,
                    errorTag: error._tag,
                  }),
                ),
              ),
          );
          row = { ...row, startedAt: yield* Clock.currentTimeMillis };
          if (Option.isSome(care)) yield* care.value.devFullDisk;
          yield* Effect.gen(function* () {
            if (yield* paused(orgId)) {
              yield* queue.release({
                orgId,
                wakeupId,
                countAttempt: false,
                notBefore: (yield* Clock.currentTimeMillis) + PAUSE_POLL_INTERVAL_MS,
              });
              return;
            }
            const current = yield* lead(orgId, agentId);
            if (current.retiredAt !== null) {
              yield* queue.finish({ orgId, wakeupId, status: "failed" });
              return yield* retire(current);
            }
            // A model the host can't run falls back to the company default; the page says so.
            const hostSettings = yield* settings.getSettings;
            const devServer = yield* isDevServer;
            const providers = Option.isSome(providerRegistry)
              ? yield* providerRegistry.value.getProviders
              : null;
            const problemOf = (candidate: ModelSelection) =>
              leadModelProblem(hostSettings, providers, candidate, devServer);
            let own = current.model;
            let background = false;
            const backgroundModel =
              hostSettings.kinBackgroundModelSelection === undefined
                ? DEFAULT_KIN_BACKGROUND_MODEL_SELECTION
                : hostSettings.kinBackgroundModelSelection;
            if (backgroundModel !== null && backgroundWake(events.map((event) => event._tag))) {
              const listed = providers?.find(
                ({ instanceId }) => instanceId === backgroundModel.instanceId,
              );
              const slug =
                findProviderModel(listed?.models ?? [], backgroundModel.model)?.slug ??
                backgroundModel.model;
              const refusedAt =
                hostSettings.providerModelPreferences?.[backgroundModel.instanceId]?.refusedAt?.[
                  slug
                ];
              const reason =
                problemOf(backgroundModel) ??
                (refusedAt !== undefined
                  ? "The provider previously refused this model."
                  : listed?.auth.status === "unauthenticated"
                    ? `${listed.displayName ?? listed.instanceId} is signed out.`
                    : undefined);
              if (reason === undefined) {
                own = backgroundModel;
                background = true;
              } else yield* Effect.logInfo("Kin background model not used", { reason });
            }
            const { model: modelSelection } = chooseLeadModel({
              own,
              companyDefault: yield* companyDefaultModel(orgId).pipe(
                provideSql,
                Effect.orElseSucceed(() => null),
              ),
              problemOf,
            });
            // Provisioning refuses these too; a row written another way still never launches.
            const wrongProvider = leadProviderProblem(hostSettings, modelSelection, devServer);
            if (wrongProvider !== undefined)
              return yield* new KinWakeupError({ orgId, agentId, cause: wrongProvider });
            // T3 starts the run that answers a finished task at once: own it before the slow
            // preparation below, so its first tool calls already find their turn.
            for (const event of events) {
              if (event._tag !== "task.finished" || row.runId !== null) continue;
              const state = noticeState(
                yield* noticeRecords(threads, event.threadId, event.messageId),
                event.messageId,
              );
              if (state._tag !== "live") continue;
              const claimed = { ...row, threadId: event.threadId, runId: state.run.id };
              yield* sql.withTransaction(
                Effect.gen(function* () {
                  yield* inheritTaken(claimed, state.run);
                  yield* sql`UPDATE kin_wakeups SET thread_id = ${event.threadId}, run_id = ${state.run.id}
                    WHERE org_id = ${orgId} AND wakeup_id = ${wakeupId} AND agent_id = ${agentId}
                      AND status = 'running'`;
                }),
              );
              row = claimed;
              yield* registry.register(event.threadId, {
                orgId,
                agentId,
                wakeupId,
                level: current.level,
              });
            }
            // Kin's own wake claimed inside the quiet hours it waits out goes back until they end.
            const heldUntil = yield* wakeHeldUntil(
              orgId,
              agentId,
              events,
              yield* Clock.currentTimeMillis,
            ).pipe(
              provideSql,
              Effect.orElseSucceed(() => undefined),
            );
            if (heldUntil !== undefined) {
              yield* queue.release({
                orgId,
                wakeupId,
                countAttempt: false,
                notBefore: heldUntil,
              });
              return;
            }
            const admitted = yield* admitEvents(orgId, agentId, events);
            const atLimit = admitted.atLimit;
            for (const group of admitted.held) {
              {
                const deferred = new Set(group.events.map((item) => item.eventId));
                // A brief can't wait for tomorrow's budget: Kin sends its own line, saying so.
                if (Option.isSome(routineContent))
                  for (const event of events) {
                    if (!deferred.has(event.eventId) || !RoutineContent.isRoutineContent(event))
                      continue;
                    const sent = yield* routineContent.value
                      .post(
                        agentId,
                        event,
                        `(Today's budget is used up, so Avalon Flow sent this instead of ${current.name}.)`,
                      )
                      .pipe(
                        Effect.as(true),
                        Effect.catch((error) =>
                          Effect.logWarning("Kin routine fallback failed", {
                            orgId,
                            eventId: event.eventId,
                            cause: error.cause,
                          }).pipe(Effect.as(false)),
                        ),
                      );
                    if (sent) {
                      deferred.delete(event.eventId);
                      events = events.filter((item) => item.eventId !== event.eventId);
                    }
                  }
                const waits = events.filter((event) => deferred.has(event.eventId));
                yield* deferEvents({
                  orgId,
                  agentId,
                  wakeupId,
                  events: waits,
                  heldBy: group.heldBy,
                  nextReset: group.nextReset,
                });
                yield* onCards(Bills.paused(orgId, waits, group.nextReset));
                events = events.filter((event) => !deferred.has(event.eventId));
              }
            }
            // At the limit only the owner's own messages run: they hear why once.
            if (atLimit) yield* budget.notifyOwner(orgId, "org");
            const routines = yield* Effect.serviceOption(Routines.KinRoutines);
            if (Option.isSome(routines))
              events = yield* Effect.filter(events, (event) =>
                event._tag === "routine"
                  ? routines.value.isEnabled(orgId, event.routine)
                  : Effect.succeed(true),
              );
            // A finished-task notice T3 steered into a turn already going was answered there.
            events = yield* Effect.filter(events, (event) =>
              event._tag === "task.finished"
                ? noticeRecords(threads, event.threadId, event.messageId).pipe(
                    Effect.map((records) => noticeState(records, event.messageId)._tag !== "seen"),
                  )
                : Effect.succeed(true),
            );
            events = yield* Effect.filter(events, (event) =>
              event._tag === "github" && event.askedBy !== undefined
                ? askedReviewMayStart(event, wakeupId).pipe(
                    provideSql,
                    Effect.provideService(KinGitHubApi, github),
                  )
                : goneBeforeTurn(orgId, wakeupId, event).pipe(Effect.map((gone) => !gone)),
            );
            if (
              Option.isSome(billFiles) &&
              Option.isSome(chatRepository) &&
              Option.isSome(chatHub) &&
              events[0]?._tag === "bills.read" &&
              events.every((event) => event._tag === "bills.read")
            ) {
              const prepared = yield* Effect.forEach(events, (event) =>
                Bills.prepareClaimedPhotos(event, wakeupId),
              ).pipe(
                Effect.provide(billFiles.value),
                Effect.provideService(Repository.KinChatRepository, chatRepository.value),
                Effect.provideService(KinChatHub, chatHub.value),
                Effect.provideService(KinRefreshObserver, refresh),
                provideSql,
              );
              events = prepared.filter((event) => event !== undefined);
            }
            if (events.length === 0) {
              yield* queue.finish({ orgId, wakeupId, status: "completed" });
              return;
            }
            yield* onCards(Bills.resumed(orgId, events));
            const budgetContext = yield* budget.promptContext(orgId);
            const lane = Option.isSome(bridge)
              ? Option.getOrUndefined(yield* bridge.value.lane({ orgId, agentId, wakeupId }))
              : undefined;
            if (Option.isSome(bridge) && lane !== undefined)
              yield* bridge.value.preparing({
                orgId,
                agentId,
                wakeupId,
                lane,
                startedAt: row.startedAt,
              });
            const pinned = yield* memory.prepareWakeup(orgId, wakeupId, { lead: agentId }).pipe(
              Effect.tapError((error) =>
                Effect.logError("Kin memory preparation failed", {
                  orgId,
                  wakeupId,
                  errorTag: error._tag,
                  operation: error.operation,
                  ...(error._tag === "MemoryCheckoutInvalid" ? { reason: error.reason } : {}),
                }),
              ),
              Effect.tapError((error) =>
                error._tag === "MemoryCheckoutInvalid" && Option.isSome(hooks)
                  ? hooks.value.memoryCheckoutInvalid(error)
                  : Effect.void,
              ),
            );
            const preparedAt = yield* Clock.currentTimeMillis;
            // The owner check is retired (K145) and posts no card: a fire that lands is dropped.
            if (Option.isSome(ownerCheck)) {
              events = events.filter(
                (event) => event._tag !== "routine" || event.routine !== "owner_check",
              );
              if (events.length === 0) {
                yield* queue.finish({ orgId, wakeupId, status: "completed" });
                return;
              }
            }
            // The lead writes briefs and summaries from the server's facts; the server attaches
            // their card to its message, or posts its own line when the lead can't.
            const routineFacts = new Map<string, string>();
            if (Option.isSome(routineContent)) {
              const deliveries = yield* Effect.serviceOption(LeadDelivery.KinLeadDelivery);
              for (const event of events) {
                if (!RoutineContent.isRoutineContent(event)) continue;
                const content = routineContent.value;
                const prepared = yield* Effect.gen(function* () {
                  const ready = yield* content.prepare(agentId, event);
                  if (ready === null || Option.isNone(deliveries)) {
                    yield* content.post(agentId, event);
                    return null;
                  }
                  yield* deliveries.value.track({
                    orgId,
                    eventId: event.eventId,
                    kind: "routine",
                    agentId,
                    chatId: ready.chatId,
                    widget: { widgetId: ready.widgetId, type: "routine", state: ready.state },
                    fallbackBody: `${ready.body}\n\n(${current.name} couldn't write this one, so Avalon Flow sent it.)`,
                    deadlineAt: row.startedAt + LeadDelivery.DELIVERY_DEADLINE_MS.routine,
                  });
                  return ready;
                }).pipe(
                  // A failed brief retries on its own; the rest of the batch still runs.
                  Effect.catch((error) =>
                    Effect.logWarning("Kin routine content failed", {
                      orgId,
                      eventId: event.eventId,
                      cause: error.cause,
                    }).pipe(
                      Effect.andThen(
                        queue.release({
                          orgId,
                          wakeupId,
                          eventIds: [event.eventId],
                          countAttempt: true,
                        }),
                      ),
                      Effect.as(null),
                    ),
                  ),
                );
                if (prepared !== null) routineFacts.set(event.eventId, prepared.body);
              }
            }
            // The morning check-in carries the retired morning brief's sections as facts.
            if (Option.isSome(routineContent))
              for (const event of events.filter(isMorningCheckIn)) {
                const facts = yield* routineContent.value
                  .morningFacts(orgId, agentId, wakeupId)
                  .pipe(
                    Effect.catch((error) =>
                      Effect.logWarning("Kin morning facts unavailable", {
                        cause: error.cause,
                      }).pipe(Effect.as(null)),
                    ),
                  );
                if (facts !== null) routineFacts.set(event.eventId, facts);
              }
            // The evening check-in carries the retired evening summary's sections as facts. One
            // past its own day in the company's zone, or with nothing to sum up, is not sent, and
            // what it marked told is untold again.
            const dropped = new Set<string>();
            if (Option.isSome(routineContent))
              for (const event of events.filter(isEveningCheckIn)) {
                const day = event._tag === "pulse" ? event.checkIn?.day : undefined;
                const today =
                  day === undefined
                    ? undefined
                    : dayIn(
                        yield* Clock.currentTimeMillis,
                        yield* ownerZone(orgId).pipe(provideSql),
                      );
                const facts =
                  day !== today
                    ? null
                    : yield* routineContent.value.eveningFacts(orgId, agentId, wakeupId).pipe(
                        Effect.catch((error) =>
                          Effect.logWarning("Kin evening facts unavailable", {
                            cause: error.cause,
                          }).pipe(Effect.as("")),
                        ),
                      );
                if (facts === null) {
                  dropped.add(event.eventId);
                  yield* sql.withTransaction(
                    Effect.gen(function* () {
                      yield* sql`UPDATE kin_events SET state = 'expired'
                        WHERE org_id = ${orgId} AND event_id = ${event.eventId}
                          AND wakeup_id = ${wakeupId} AND state = 'claimed'`;
                      yield* sql`DELETE FROM kin_pulse_told
                        WHERE org_id = ${orgId} AND event_id = ${event.eventId}`;
                    }),
                  );
                } else if (facts !== "") routineFacts.set(event.eventId, facts);
              }
            if (Option.isSome(routineContent)) {
              events = events.filter(
                (event) =>
                  !dropped.has(event.eventId) &&
                  (!RoutineContent.isRoutineContent(event) || routineFacts.has(event.eventId)),
              );
              if (events.length === 0) {
                yield* queue.finish({ orgId, wakeupId, status: "completed" });
                return;
              }
            }
            // Work the owner side started for a teammate's relayed request goes back to them.
            const workFor = new Map<string, ReadonlyArray<string>>();
            for (const [eventId, people] of yield* finishedFor(
              orgId,
              agentId,
              events.flatMap((event) => (event._tag === "task.finished" ? [event] : [])),
            ))
              workFor.set(
                eventId,
                people.map((one) => one.name),
              );
            let promptFingerprint: PromptFingerprint = { standing: null, index: null };
            const driver = driverOf(hostSettings, modelSelection);
            const claudeCarry = hostSettings.kinSessionCarry && driver === claude.driver;
            const initialAudience = yield* turnAudience(row).pipe(provideSql);
            const turnChatId = (yield* turnChat(row).pipe(provideSql))?.chatId ?? null;
            const confinedCandidate =
              claudeCarry && initialAudience === "shared" && turnChatId !== null;
            const audienceAtBuild =
              confinedCandidate && turnChatId !== null
                ? yield* sessionAudience(orgId, turnChatId).pipe(provideSql)
                : null;
            const bills = yield* billsOnly(row).pipe(provideSql);
            const ownerReaders =
              initialAudience === "owner_only" &&
              !bills &&
              turnChatId !== null &&
              (yield* ownerAlone(row).pipe(provideSql))
                ? yield* ownerSessionAudience(row, turnChatId).pipe(provideSql)
                : undefined;
            const ownerAtBuild =
              ownerReaders !== undefined &&
              turnChatId !== null &&
              (lane === undefined || lane.chatId === turnChatId) &&
              (yield* ownerSessionWake(row, turnChatId, ownerReaders).pipe(provideSql))
                ? ownerReaders
                : undefined;
            const candidate = claudeCarry && ownerAtBuild !== undefined;
            const candidateThread =
              candidate && turnChatId !== null
                ? yield* ownerThreadOf(orgId, agentId, turnChatId)
                : undefined;
            const previous =
              candidateThread === undefined || sessionContext === undefined
                ? undefined
                : yield* sessionContext
                    .previous({ orgId, agentId, threadId: candidateThread })
                    .pipe(provideSql);
            const cursor = yield* Effect.gen(function* () {
              const chatId = lane?.chatId ?? (yield* turnChat(row))?.chatId ?? null;
              return yield* readCursor(
                orgId,
                chatId,
                pinned.head,
                candidate || confinedCandidate ? undefined : agentId,
              );
            }).pipe(
              provideSql,
              Effect.catchCause((cause) =>
                Effect.logWarning("Kin session carry shadow recording failed", {
                  wakeupId,
                  cause,
                }).pipe(Effect.as(null)),
              ),
            );
            const promptInput: KinLeadPromptInput = {
              observePrompt: (fingerprint) => {
                promptFingerprint = fingerprint;
              },
              orgId,
              agentId,
              wakeupId,
              events,
              memoryHead: pinned.head,
              ...(pinned.rulesHead === undefined ? {} : { rulesHead: pinned.rulesHead }),
              budgetContext,
              routineFacts,
              workFor,
              ...(lane === undefined ? {} : { lane }),
            };
            const routineHasNow = events.some(
              (event) =>
                (isMorningCheckIn(event) || isEveningCheckIn(event)) &&
                routineFacts.has(event.eventId),
            );
            const rendered = yield* Effect.gen(function* () {
              const built =
                candidate || confinedCandidate
                  ? yield* prompt.buildSession({
                      ...promptInput,
                      ...(previous === undefined
                        ? {}
                        : { previous: { ...previous, hashed: true as const } }),
                    })
                  : undefined;
              return { built, full: built?.full ?? (yield* prompt.build(promptInput)) };
            }).pipe(
              Effect.provideService(RoutineHasNowState, routineHasNow),
              Effect.provideService(KinDeferralGithubReader, linkReader),
              Effect.catchTags({
                KinLeadPromptError: (error) =>
                  error.mailRuleHold === undefined
                    ? Effect.fail(error)
                    : Effect.succeed(error.mailRuleHold),
              }),
            );
            if ("reason" in rendered) {
              yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    yield* holdRuleWake(orgId, rendered.eventId, wakeupId, rendered.reason).pipe(
                      Effect.provideService(KinRefreshObserver, refresh),
                    );
                    const [event] = events;
                    if (
                      rendered.reason === "wording_changed" &&
                      event?._tag === "pulse" &&
                      Option.isSome(chatRepository) &&
                      Option.isSome(chatHub)
                    )
                      yield* sql
                        .withTransaction(
                          reportRuleWordingChanged(event, yield* Clock.currentTimeMillis),
                        )
                        .pipe(
                          Effect.provideService(Repository.KinChatRepository, chatRepository.value),
                          Effect.provideService(KinChatHub, chatHub.value),
                          Effect.catchCause((cause) =>
                            Effect.logWarning("Kin couldn't post a mail rule notice", { cause }),
                          ),
                        );
                    yield* queue.finish({ orgId, wakeupId, status: "completed" });
                  }),
                )
                .pipe(provideSql);
              return;
            }
            const { built, full } = rendered;
            const outsideAtBuild = yield* outsideRead(row).pipe(provideSql);
            const forkWanted =
              hostSettings.kinSessionFork &&
              claudeCarry &&
              outsideAtBuild &&
              candidateThread?.startsWith(OWNER_CHAT_THREAD_PREFIX) === true &&
              row.runId === null;
            const forkCandidate =
              forkWanted &&
              candidateThread !== undefined &&
              (yield* forkUsable(orgId, agentId, wakeupId, candidateThread, previous))
                ? candidateThread
                : undefined;
            if (forkWanted && forkCandidate === undefined)
              yield* Effect.logInfo("Kin outside wake", { wakeupId, mode: "today" });
            // The prompt recorded who reads this turn; a shared one runs without file tools.
            const shared =
              (yield* recordedAudience({ orgId, wakeupId }).pipe(provideSql)) === "shared";
            const files = yield* prompt.attachments({ orgId, events });
            const billPhotos = billPhotoMode(events);
            const canAddBills = yield* offersBillsAdd(row, shared);
            const legacyContent =
              built === undefined
                ? yield* turnContent.prepare({
                    text: full,
                    attachments: files,
                    billPhotos,
                    offersBillsAdd: canAddBills,
                  })
                : undefined;
            // A project per lead, since its root is the provider's cwd: the lead's own checkout.
            const { project } = yield* bootstrapLeadProject(projects, {
              orgId,
              agentId,
              workspaceRoot: pinned.read,
              orgName: record.orgName,
              name: record.name,
            });
            const chatId = turnChatId;
            const ownerScoped = !shared && ownerAtBuild !== undefined;
            const mixed = !shared && ownerReaders !== undefined && !ownerScoped;
            // A stranger's pull request is reviewed, and bills are read, on a thread that lists
            // only that turn's tools.
            const review = shared && (yield* outsideReview(row).pipe(provideSql)) !== undefined;
            const triage = shared ? yield* outsideTriage(row).pipe(provideSql) : undefined;
            const issueHash =
              triage === undefined
                ? undefined
                : NodeCrypto.createHash("sha256")
                    .update(`${orgId}|${triage.repo.toLowerCase()}#${triage.number}`)
                    .digest("hex")
                    .slice(0, 16);
            const confined =
              issueHash !== undefined
                ? `${TRIAGE_THREAD_PREFIX}${issueHash}:`
                : review
                  ? REVIEW_THREAD_PREFIX
                  : bills
                    ? BILLS_THREAD_PREFIX
                    : undefined;
            const prefix =
              confined ??
              (shared
                ? SHARED_THREAD_PREFIX
                : ownerScoped
                  ? OWNER_CHAT_THREAD_PREFIX
                  : mixed
                    ? MIXED_WAKE_THREAD_PREFIX
                    : "kin:");
            const [live] = yield* sql<{ threadId: ThreadId }>`SELECT thread_id AS "threadId"
              FROM kin_agent_threads WHERE org_id = ${orgId} AND agent_id = ${agentId}
                AND ended_at IS NULL AND chat_id IS ${chatId}
                AND substr(thread_id, 1, ${OWNER_FORK_THREAD_PREFIX.length}) <> ${OWNER_FORK_THREAD_PREFIX}
                AND (${prefix !== "kin:"} OR (
                  substr(thread_id, 1, ${OWNER_CHAT_THREAD_PREFIX.length}) <> ${OWNER_CHAT_THREAD_PREFIX}
                  AND substr(thread_id, 1, ${MIXED_WAKE_THREAD_PREFIX.length}) <> ${MIXED_WAKE_THREAD_PREFIX}))
                AND substr(thread_id, 1, ${prefix.length}) = ${prefix}
                AND (${confined === undefined ? 0 : 1} = 1
                  OR (substr(thread_id, 1, ${REVIEW_THREAD_PREFIX.length}) <> ${REVIEW_THREAD_PREFIX}
                    AND substr(thread_id, 1, ${BILLS_THREAD_PREFIX.length}) <> ${BILLS_THREAD_PREFIX}
                    AND substr(thread_id, 1, ${TRIAGE_THREAD_PREFIX.length}) <> ${TRIAGE_THREAD_PREFIX}))
              ORDER BY started_at DESC, thread_id DESC LIMIT 1`;
            // A task a mixed wake delegated reports on that wake's one-shot thread, where T3 has
            // started a run for it: taking that run over keeps one run per finished task.
            const noticeThreads = [
              ...new Set(
                events.flatMap((event) => (event._tag === "task.finished" ? [event.threadId] : [])),
              ),
            ];
            const noticeThread = noticeThreads.length === 1 ? noticeThreads[0] : undefined;
            const [mixedNotice] =
              mixed && noticeThread?.startsWith(MIXED_WAKE_THREAD_PREFIX) === true
                ? yield* sql<{ threadId: ThreadId }>`SELECT thread_id AS "threadId"
                    FROM kin_agent_threads WHERE org_id = ${orgId} AND agent_id = ${agentId}
                      AND thread_id = ${noticeThread} AND ended_at IS NULL AND chat_id IS ${chatId}`
                : [];
            let existingThreadId = mixed
              ? (mixedNotice?.threadId ?? null)
              : chatId === null
                ? null
                : (live?.threadId ?? null);
            let parentMatchesProject = true;
            if (existingThreadId !== null) {
              const existing = yield* threads
                .getThreadRecords(existingThreadId, [])
                .pipe(Effect.option);
              // A thread keeps its cwd: one from another project ends so this launches its own.
              if (Option.isSome(existing) && existing.value.thread.projectId !== project.id) {
                if (existingThreadId === forkCandidate) parentMatchesProject = false;
                else {
                  yield* identity.endAgentThread({ orgId, threadId: existingThreadId });
                  yield* sessionContext?.forget(existingThreadId).pipe(provideSql) ?? Effect.void;
                }
                existingThreadId = null;
              }
            }
            // A join aborted it while it prepared: nothing launches, a fresh wake-up answers.
            if (yield* isAborted(row)) {
              yield* queue.finish({ orgId, wakeupId, status: "failed" });
              return;
            }
            // T3 may have started the notice's run during preparation.
            const finished = events.flatMap((event) =>
              event._tag === "task.finished" && event.threadId === existingThreadId ? [event] : [],
            );
            const taken =
              existingThreadId === null || finished.length === 0
                ? undefined
                : (yield* Effect.forEach(finished, (event) =>
                    noticeRecords(threads, event.threadId, event.messageId).pipe(
                      Effect.map((records) => noticeState(records, event.messageId)),
                    ),
                  ))
                    .flatMap((state) => (state._tag === "live" ? [state.run] : []))
                    .at(0);
            // A wake-up that already owned a marked session cannot be reused for a fresh send.
            if (
              row.runId !== null &&
              taken === undefined &&
              (outsideAtBuild ||
                (yield* outsideRead(row).pipe(provideSql)) ||
                (yield* turnSensitive(orgId, wakeupId).pipe(provideSql)))
            )
              return yield* cleanup(row, "retry");
            const parentThread =
              prefix === OWNER_CHAT_THREAD_PREFIX && taken === undefined
                ? forkCandidate
                : undefined;
            if (parentThread !== undefined) existingThreadId = null;
            const threadId =
              existingThreadId ??
              ThreadId.make(
                `${parentThread === undefined ? prefix : OWNER_FORK_THREAD_PREFIX}${yield* ulid}`,
              );
            const carryThreadId = parentThread ?? threadId;
            const claimed = { ...row, threadId, runId: taken?.id ?? null };
            yield* sql.withTransaction(
              Effect.gen(function* () {
                const [active] =
                  yield* sql`SELECT 1 FROM kin_agents WHERE org_id = ${orgId} AND agent_id = ${agentId} AND retired_at IS NULL`;
                if (active === undefined)
                  return yield* new KinWakeupError({ orgId, agentId, cause: "retired" });
                // The post-time grant may have lapsed while these events waited to be claimed;
                // it now lasts as long as the wake-up may run, so a slow first reply still lands.
                yield* floor.renew({
                  orgId,
                  agentId,
                  until: (yield* Clock.currentTimeMillis) + RUN_SILENCE_MS,
                  messageIds: events.flatMap((event) =>
                    isPersonTag(event._tag) && "messageId" in event
                      ? [KinMessageId.make(event.messageId)]
                      : [],
                  ),
                });
                yield* identity.registerAgentThread({
                  orgId,
                  agentId,
                  threadId,
                  ...(chatId === null ? {} : { chatId }),
                });
                if (taken !== undefined) yield* inheritTaken(claimed, taken);
                // The running turn's thread: one wake-up runs per lead at a time.
                yield* sql`UPDATE kin_leads SET thread_id = ${threadId} WHERE org_id = ${orgId} AND agent_id = ${agentId}`;
                yield* sql`UPDATE kin_wakeups SET thread_id = ${threadId}, model = ${modelSelection.model},
                prepared_at = ${preparedAt}, run_id = ${claimed.runId},
                carry_json = CASE WHEN ${background}
                  THEN json_set(COALESCE(carry_json, '{}'), '$.background', json('true'))
                  ELSE carry_json END
              WHERE org_id = ${orgId} AND wakeup_id = ${wakeupId} AND agent_id = ${agentId} AND status = 'running'`;
              }),
            );
            row = claimed;
            const ownerClaude = ownerScoped && driver === claude.driver;
            const confinedClaude =
              confinedCandidate &&
              shared &&
              confined === undefined &&
              chatId !== null &&
              threadId.startsWith(SHARED_THREAD_PREFIX) &&
              built !== undefined;
            const confinedStanding = confinedClaude ? (built?.confinedStandingKey ?? null) : null;
            let capturedAudience: string | null = null;
            const stampDisposableFresh = (reason: "fork_prepare") =>
              sql`UPDATE kin_wakeups SET carry_json = json_set(COALESCE(carry_json, '{}'),
                '$.sent', 'fresh', '$.carry', json('false'), '$.reason', ${reason},
                '$.throwaway', json('true'), '$.outsideAtBuild', json('true'),
                '$.missed', json('false'), '$.carriedFrom', NULL), delta_json = NULL
                WHERE org_id = ${orgId} AND wakeup_id = ${wakeupId} AND status = 'running'`.pipe(
                Effect.ignore,
              );
            const prepareSend = Effect.gen(function* () {
              const stored = yield* (
                sessionContext?.previous({ orgId, agentId, threadId: carryThreadId }) ??
                Effect.undefined
              );
              const chatSnapshot =
                !claudeCarry || turnChatId === null || mixed || confined !== undefined
                  ? undefined
                  : yield* (
                      sessionContext?.previous({
                        orgId,
                        agentId,
                        chatId: KinChatId.make(turnChatId),
                      }) ?? Effect.undefined
                    );
              const ownerNow =
                ownerClaude && chatId !== null
                  ? yield* ownerSessionAudience(row, chatId)
                  : undefined;
              const expectedAudience = ownerClaude
                ? (ownerAtBuild?.audience ?? null)
                : audienceAtBuild;
              const audienceNow =
                confinedClaude && chatId !== null
                  ? yield* sessionAudience(orgId, chatId)
                  : (ownerNow?.audience ?? null);
              const scopedAudience = expectedAudience === audienceNow ? audienceNow : null;
              capturedAudience = scopedAudience;
              const liveToolList = agentSessions?.lastToolList(carryThreadId) ?? null;
              const toolListSha =
                liveToolList === null &&
                stored?.roster !== undefined &&
                cacheSessions !== undefined &&
                ownerClaude &&
                hostSettings.kinSessionCarry
                  ? yield* verifyRoster(cacheSessions, stored.roster, hostSettings)
                  : liveToolList;
              const facts = yield* carryFacts(row, {
                threadId: carryThreadId,
                ownerThread: ownerScoped,
                copies: hostSettings.kinSessionFork,
                ...(ownerClaude && chatId !== null && ownerAtBuild !== undefined
                  ? {
                      ownerChat: {
                        chatId,
                        audience: scopedAudience,
                        ...(stored?.audience === undefined
                          ? {}
                          : { seenAudience: stored.audience }),
                        authorized:
                          ownerNow !== undefined &&
                          expectedAudience === audienceNow &&
                          (yield* ownerSessionWake(row, chatId, ownerNow)),
                      },
                    }
                  : {}),
                ...(confinedClaude && chatId !== null
                  ? {
                      confined: {
                        chatId,
                        audience: scopedAudience,
                        ...(stored?.audience === undefined
                          ? {}
                          : { seenAudience: stored.audience }),
                      },
                    }
                  : {}),
                driver,
                model: modelSelection,
                instructionsSha:
                  driver === undefined
                    ? null
                    : NodeCrypto.createHash("sha256")
                        .update(
                          leadThreadInstructions(
                            carryThreadId,
                            driver,
                            hostSettings.kinInstructionPlacement,
                          ),
                        )
                        .digest("hex"),
                summaryAvailable:
                  !confinedClaude && stored?.summary != null && stored.summaryAt !== null,
                toolListSha,
                standing: confinedClaude ? confinedStanding : promptFingerprint.standing,
                ...(stored?.standing === undefined
                  ? {}
                  : { seenStanding: { wakeupId: stored.wakeupId, key: stored.standing } }),
                enabled: hostSettings.kinSessionCarry,
                ...(yield* carryClocks),
                stopRevision: refreshHub?.stopRevision(orgId) ?? 0,
                compactAtTokens: hostSettings.kinSessionCompactAtTokens,
              });
              const seen =
                ownerClaude && built?.standingRules !== undefined && workspace !== undefined
                  ? yield* readSessionDefinitions(orgId, built.standingRules).pipe(
                      Effect.provideService(KinWorkspace, workspace),
                      Effect.catch((error) =>
                        Effect.logWarning("Kin session definitions unavailable", {
                          wakeupId,
                          source: error._tag,
                        }).pipe(Effect.as(undefined)),
                      ),
                    )
                  : undefined;
              const decision = decideCarry(facts.facts);
              const shadowDecision = hostSettings.kinSessionCarry
                ? decision
                : decideCarry({ ...facts.facts, enabled: true });
              let reason: string | null =
                mixed && claudeCarry
                  ? "other_chat"
                  : shadowDecision.carry
                    ? null
                    : shadowDecision.reason;
              let sent: "fresh" | "carried" | "refill" | "fork" = "fresh";
              let forkSource: string | undefined;
              let summarized = false;
              let text = full;
              let beside: string | undefined;
              let stats: string | null = null;
              const cursorChat = cursor?.chatId;
              const hasCursor =
                cursor !== null &&
                (confinedClaude || (cursor.memoryHead !== null && cursor.memoryHead.length > 0)) &&
                cursorChat != null &&
                cursorChat === facts.previousCursor?.chatId &&
                cursor.chatVersions.some(({ id }) => id === cursorChat);
              // A join can end the T3 thread before this turn; the chat's saved audience still explains the reset.
              const replacedSharedThread =
                chatSnapshot?.audience !== undefined &&
                chatSnapshot.threadId !== carryThreadId &&
                chatSnapshot.audience !== scopedAudience;
              if (
                hostSettings.kinSessionCarry &&
                replacedSharedThread &&
                (reason === "ended" || reason === "thread" || reason === "chat")
              )
                reason = "members";
              if (confinedClaude && decision.carry) {
                if (
                  built === undefined ||
                  stored === undefined ||
                  !hasCursor ||
                  stored.wakeupId !== facts.previousWakeupId ||
                  stored.chatId !== cursorChat ||
                  stored.providerThreadId !== facts.providerThreadId ||
                  sessionContext === undefined
                )
                  reason = "unseen";
                else if (!(yield* sessionContext.present(stored))) reason = "no_file";
                else {
                  sent = "carried";
                  text = [built.message, built.confinedDelta(stored)].filter(Boolean).join("\n\n");
                }
              } else if (
                !confinedClaude &&
                (decision.carry ||
                  decision.reason === "summary" ||
                  decision.reason === "cold_large")
              ) {
                if (
                  built === undefined ||
                  built.sections.header === undefined ||
                  sessionContext === undefined ||
                  candidateThread !== carryThreadId ||
                  previous?.seen === undefined ||
                  stored === undefined ||
                  previous.wakeupId !== facts.previousWakeupId ||
                  stored.wakeupId !== previous.wakeupId ||
                  stored.chatId !== cursorChat ||
                  stored.providerThreadId !== facts.providerThreadId ||
                  seen === undefined
                ) {
                  reason = "unseen";
                } else if (!hasCursor) {
                  reason = "changes";
                } else if (!decision.carry) {
                  if (
                    decision.reason === "summary" &&
                    stored.summary !== null &&
                    stored.summaryAt !== null
                  ) {
                    const note = summaryNote(
                      stored.summary,
                      stored.summaryAt,
                      cursor.at,
                      seen.zone,
                    );
                    text = `${full}\n\n${note}`;
                    summarized = true;
                  }
                } else {
                  const changes = yield* changesFor(
                    { ...claimed, threadId: carryThreadId },
                    facts,
                    cursor,
                    cursorChat,
                    decision.refill ? built.fullWorkChanges : built.workChanges,
                    {
                      before: previous.seen,
                      after: seen,
                      ...(pinned.rulesHead === undefined ? {} : { rulesHead: pinned.rulesHead }),
                    },
                  );
                  if (changes === undefined) reason = "changes";
                  else if (changes._tag !== "ready") reason = changes._tag;
                  else if (!(yield* sessionContext.present(stored))) {
                    reason = "no_file";
                  } else {
                    if (decision.refill) {
                      sent = "refill";
                      text =
                        changes.rendered === undefined ? full : `${full}\n\n${changes.rendered}`;
                    } else {
                      sent = "carried";
                      const delta = withSessionChanges(built.delta, changes.rendered);
                      if (
                        taken === undefined &&
                        claude.turnContextBeside &&
                        delta.length <= SESSION_CONTEXT_CHARS
                      ) {
                        beside = delta;
                        text = built.message;
                      } else text = `${built.message}\n\n${delta}`;
                    }
                    stats = yield* deltaStats(changes, beside !== undefined);
                  }
                }
              }
              if (parentThread !== undefined) {
                if (!parentMatchesProject) reason = "ended";
                else if (!decision.carry) reason = decision.reason;
                else if (
                  facts.contextTokens !== null &&
                  facts.contextTokens > FORK_MAX_CONTEXT_TOKENS
                )
                  reason = "fork_large";
                else if (sent === "carried" || sent === "refill") {
                  if (!stored?.nativeSessionId || facts.contextTokens === null) reason = "unseen";
                  else if (yield* forkMissStreak(orgId, agentId)) reason = "fork_missed";
                  else {
                    forkSource = stored.nativeSessionId;
                    sent = "fork";
                  }
                }
                if (sent !== "fork") {
                  sent = "fresh";
                  // The clean session's summary passed the same-chat checks above; it stays.
                  if (!summarized) text = full;
                  beside = undefined;
                  stats = null;
                }
                yield* Effect.logInfo("Kin outside wake", {
                  wakeupId,
                  mode: sent === "fork" ? "fork" : "throwaway",
                  reason,
                  contextTokens: facts.contextTokens,
                });
              }
              // Only what the turn is shown of the old session, carried, copied or summarized,
              // brings that session's marks; a fresh turn starts with its own alone.
              if (sent !== "fresh" || summarized)
                yield* inheritSession({
                  orgId,
                  wakeupId,
                  fromWakeupIds: facts.sessionWakeupIds.filter((id) => id !== wakeupId),
                });
              const stamp = yield* encodeShadowJson({
                ...(background ? { background } : {}),
                carry: reason === null,
                reason,
                sent,
                sessionStart: sent === "fresh" ? facts.sessionStart : facts.carriedFrom,
                carriedFrom: sent === "fork" ? parentThread : facts.carriedFrom,
                outsideAtBuild,
                ...(parentThread !== undefined && sent === "fresh" ? { throwaway: true } : {}),
                gapMs: facts.facts.gapMs,
                ageClock: 2,
                companyGapMs: facts.facts.companyGapMs,
                ...facts.diagnostics,
                ...(facts.approvedDraft ? { approvedDraft: true } : {}),
                contextTokens: facts.contextTokens,
                bootId,
                toolListSha,
                missed: false,
                cursor,
                cursorCaptured: false,
              });
              const fingerprint = yield* encodeShadowJson(facts.fingerprint);
              const index =
                promptFingerprint.index === null
                  ? null
                  : yield* encodeShadowJson(promptFingerprint.index);
              yield* sql`UPDATE kin_wakeups SET carry_json = ${stamp}, delta_json = ${stats},
                standing_key = ${fingerprint}, prompt_index = ${index}
                WHERE org_id = ${orgId} AND wakeup_id = ${wakeupId} AND status = 'running'`;
              if (!hostSettings.kinSessionCarry && shadowDecision.carry && hasCursor)
                yield* changesFor(claimed, facts, cursor, cursorChat).pipe(
                  Effect.flatMap((changes) =>
                    changes?._tag !== "ready"
                      ? Effect.void
                      : deltaStats(changes, false).pipe(
                          Effect.flatMap(
                            (delta) => sql`UPDATE kin_wakeups SET delta_json = ${delta}
                            WHERE org_id = ${orgId} AND wakeup_id = ${wakeupId}`,
                          ),
                        ),
                  ),
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Kin session carry shadow recording failed", {
                      wakeupId,
                      cause,
                    }),
                  ),
                  Effect.forkIn(scope),
                );
              return {
                text,
                freshContext: sent === "fresh",
                beside,
                seen,
                forkSource,
              };
            });
            const send = yield* (
              sessionContext === undefined
                ? prepareSend
                : sessionContext.withMaintenance(carryThreadId, prepareSend)
            ).pipe(
              provideSql,
              Effect.catchCause((cause) => {
                const fresh = {
                  text: full,
                  freshContext: true,
                  beside: undefined,
                  seen: undefined,
                  forkSource: undefined,
                };
                if (parentThread === undefined)
                  return Effect.logWarning("Kin session carry shadow recording failed", {
                    wakeupId,
                    cause,
                  }).pipe(Effect.as(fresh));
                if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
                return Effect.logWarning("Kin outside wake", {
                  wakeupId,
                  mode: "throwaway",
                  reason: "fork_prepare",
                  cause,
                }).pipe(Effect.andThen(stampDisposableFresh("fork_prepare")), Effect.as(fresh));
              }),
            );
            const standing = confinedClaude ? confinedStanding : promptFingerprint.standing;
            if (
              ((ownerClaude && (ownerAtBuild?.direct || capturedAudience !== null)) ||
                (confinedClaude && capturedAudience !== null)) &&
              built !== undefined &&
              (taken === undefined || !send.freshContext)
            )
              snapshot = {
                sections: built.sections,
                index: built.index,
                ...(capturedAudience === null ? {} : { audience: capturedAudience }),
                ...(standing === null ? {} : { standing }),
                ...(send.seen === undefined ? {} : { seen: send.seen }),
              };
            const { text, attachments, fileShown } =
              legacyContent ??
              (yield* turnContent.prepare({
                text: send.text,
                attachments: files,
                billPhotos,
                offersBillsAdd: canAddBills,
              }));
            if (chatId !== null && (ownerClaude || (confinedClaude && !send.freshContext))) {
              const changed = ownerClaude
                ? yield* ownerSessionAudience(row, chatId).pipe(
                    Effect.flatMap((audience) =>
                      audience !== undefined && audience.audience === ownerAtBuild?.audience
                        ? ownerSessionWake(row, chatId, audience).pipe(
                            Effect.map((own) => (own ? null : "other_chat")),
                          )
                        : Effect.succeed("members"),
                    ),
                    provideSql,
                  )
                : capturedAudience === (yield* sessionAudience(orgId, chatId).pipe(provideSql))
                  ? null
                  : "members";
              if (changed !== null) {
                yield* sql`UPDATE kin_wakeups SET carry_json =
                json_set(carry_json, '$.carry', json('false'), '$.sent', 'fresh', '$.reason', ${changed})
                WHERE org_id = ${orgId} AND wakeup_id = ${wakeupId}`;
                return yield* cleanup(row, "retry");
              }
            }
            if (fileShown) yield* markFileRead(row, "file").pipe(provideSql);
            if (attachments.some(shownAsPicture))
              yield* markFileRead(row, "photo").pipe(provideSql);
            // A finished task's run may already be this wake-up's (above).
            if (registry.lookup(threadId)?.wakeupId !== wakeupId)
              yield* registry.register(threadId, {
                orgId,
                agentId,
                wakeupId,
                level: current.level,
              });
            if (Option.isSome(bridge))
              yield* bridge.value.begin({
                orgId,
                agentId,
                wakeupId,
                threadId,
                startedAt: row.startedAt,
                attachments: attachments.length > 0,
                bills: events.length > 0 && billPhotos !== false,
              });
            const commandId = CommandId.make(`kin-wakeup:${wakeupId}`);
            const messageId = MessageId.make(KinIdentity.wakeupMessageId(wakeupId));
            if (sessionContext !== undefined)
              yield* sessionContext.set(
                threadId,
                send.beside === undefined ? undefined : { delta: send.beside },
              );
            if (parentThread !== undefined)
              sessionContext?.registerDisposable(threadId, send.forkSource);
            const sent =
              taken !== undefined
                ? undefined
                : existingThreadId === null
                  ? (yield* launch.launch({
                      commandId,
                      threadId,
                      projectId: project.id,
                      title: current.name,
                      modelSelection,
                      runtimeMode: "full-access",
                      interactionMode: "default",
                      workspaceStrategy: { type: "root" },
                      initialMessage: { messageId, text, attachments },
                      createdBy: "system",
                      creationSource: "server",
                    })).projection
                  : (yield* threads.sendToThread({
                      commandId,
                      projectId: project.id,
                      threadId,
                      messageId,
                      text,
                      attachments,
                      mode: "queue",
                      freshContext: send.freshContext,
                      modelSelection,
                      createdBy: "system",
                      creationSource: "server",
                    })).projection;
            const run = taken ?? sent?.runs.findLast((run) => run.userMessageId === messageId);
            if (run === undefined)
              return yield* new KinWakeupError({ orgId, agentId, cause: "missing_run" });
            // Anything else this wake-up answers goes into that run as its first steer, and so
            // does who the finished work was for.
            if (
              taken !== undefined &&
              (!send.freshContext ||
                workFor.size > 0 ||
                events.some((event) => event._tag !== "task.finished"))
            ) {
              if (Option.isSome(bridge))
                yield* bridge.value.steered(orgId, wakeupId, {
                  n: 1,
                  eventIds: events.map((event) => event.eventId),
                });
              const send = (mode: "steer" | "queue") =>
                threads.sendToThread({
                  commandId: CommandId.make(`kin-steer:${wakeupId}:1:${mode}`),
                  projectId: project.id,
                  threadId,
                  messageId: MessageId.make(KinIdentity.steerMessageId(wakeupId, 1)),
                  text,
                  attachments,
                  mode,
                  createdBy: "system",
                  creationSource: "server",
                });
              yield* send("steer").pipe(
                Effect.catchTags({ ThreadManagementNoSteerableRunError: () => send("queue") }),
              );
            }
            row = { ...row, runId: run.id };
            yield* sql`UPDATE kin_wakeups SET run_id = ${run.id}, launched_at = ${yield* Clock.currentTimeMillis}
              WHERE org_id = ${orgId} AND wakeup_id = ${wakeupId} AND agent_id = ${agentId} AND status = 'running'`;
            // A pause or a join that landed during launch found no run to stop; stop it here.
            if ((yield* paused(orgId)) || (yield* isAborted(row)))
              yield* threads.interruptThread({
                projectId: project.id,
                threadId,
                runId: run.id,
                commandId: CommandId.make(`kin-stop-launch:${wakeupId}`),
              });
            yield* wait(row, project.id, snapshot);
          }).pipe(
            Effect.onExit((exit) =>
              Exit.isFailure(exit)
                ? cleanup(row, Exit.hasInterrupts(exit), exit.cause, snapshot).pipe(
                    Effect.catch((error) =>
                      Effect.logError("Kin wake-up cleanup failed", {
                        orgId,
                        wakeupId,
                        errorTag: error._tag,
                      }),
                    ),
                  )
                : Effect.void,
            ),
          );
        }),
      ).pipe(
        Effect.retry({
          while: (error) => error._tag === "KinEventQueueBusy",
          schedule: Schedule.spaced("5 seconds"),
        }),
        Effect.ensuring(logLatency(orgId, wakeupId)),
      );
    },
    (effect, orgId, agentId) =>
      effect.pipe(
        Effect.mapError(
          (cause) => new KinWakeupError({ orgId, agentId, cause: runnerCause(cause) }),
        ),
      ),
  );
  const abort = Effect.fn("WakeupRunner.abort")(
    function* (orgId: KinOrgId, wakeupId: KinWakeupId) {
      const [row] = yield* sql<{ agentId: KinAgentId; threadId: ThreadId | null }>`
        SELECT agent_id AS "agentId", thread_id AS "threadId" FROM kin_wakeups
        WHERE org_id = ${orgId} AND wakeup_id = ${wakeupId} AND status = 'running'
          AND aborted_at IS NOT NULL ORDER BY wakeup_id`;
      if (row === undefined) return;
      if (Option.isSome(bridge)) yield* bridge.value.abort(orgId, wakeupId);
      // Not launched yet: the runner finds the mark before or right after its launch.
      if (row.threadId === null) return;
      const projection = yield* threads.getThreadRecords(row.threadId, []);
      // The stop switch's interrupt, without settling its events: `wait` sees the mark.
      yield* threads.interruptThread({
        projectId: projection.thread.projectId,
        threadId: row.threadId,
        commandId: CommandId.make(`kin-audience:${wakeupId}`),
      });
    },
    (effect, orgId, wakeupId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Kin could not stop an aborted wake-up", { orgId, wakeupId, cause }),
        ),
      ),
  );
  const recoverOrg = Effect.fn("WakeupRunner.recoverOrg")(
    function* (
      orgId: KinOrgId,
      active: Set<KinAgentId> = new Set(),
      wake: Effect.Effect<void> = Effect.void,
      forkRecoveries = false,
    ) {
      const rows = yield* sql<{
        wakeupId: string;
        agentId: string;
      }>`SELECT org_id AS "orgId", agent_id AS "agentId", wakeup_id AS "wakeupId", thread_id AS "threadId", run_id AS "runId", started_at AS "startedAt" FROM kin_wakeups WHERE org_id = ${orgId} AND status = 'running' ORDER BY started_at, wakeup_id`;
      // Rows of leads this process is already driving are not abandoned; the rest recover together.
      const pending = rows.filter((row) => !active.has(KinAgentId.make(row.agentId)));
      const recoverRow = (raw: (typeof pending)[number]) =>
        Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.acquireRelease(Effect.void, () =>
              queue
                .finish({ orgId, wakeupId: KinWakeupId.make(raw.wakeupId), status: "failed" })
                .pipe(Effect.ignore),
            );
            let row = yield* decodeRunning(raw);
            yield* Effect.acquireRelease(Effect.void, (_, exit) =>
              cleanup(row, Exit.hasInterrupts(exit), Exit.isFailure(exit) ? exit.cause : null).pipe(
                Effect.ignore,
              ),
            );
            const existing =
              row.threadId === null
                ? []
                : yield* sql`SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = ${row.threadId}`;
            const wakeMessageId = MessageId.make(KinIdentity.wakeupMessageId(row.wakeupId));
            const runId =
              row.threadId === null || existing.length === 0 || row.runId !== null
                ? row.runId
                : ((yield* threads.getThreadRecords(row.threadId, ["messages"], {
                    messageIds: [wakeMessageId],
                  })).messages[0]?.runId ?? null);
            const projection =
              row.threadId === null || existing.length === 0
                ? undefined
                : yield* threads.getThreadRecords(row.threadId, ["runs"], {
                    runIds: runId === null ? [] : [runId],
                  });
            const run = projection?.runs.find((run) =>
              row.runId === null ? run.userMessageId === wakeMessageId : run.id === row.runId,
            );
            if (
              row.threadId?.startsWith(OWNER_FORK_THREAD_PREFIX) === true &&
              (run === undefined ||
                run.status === "queued" ||
                ThreadManagementService.isActiveRun(run))
            ) {
              if (run !== undefined) row = { ...row, runId: run.id };
              yield* cleanup(row, run === undefined);
              return;
            }
            if (projection === undefined || run === undefined) {
              const receipts =
                yield* sql`SELECT 1 FROM kin_lead_tool_calls WHERE org_id = ${row.orgId} AND wakeup_id = ${row.wakeupId} LIMIT 1`;
              if (receipts.length > 0 && Option.isSome(writer) && (yield* sharedTurn(row)))
                yield* writer.value.discard(row.orgId, row.wakeupId);
              else if (receipts.length > 0 && Option.isSome(writer)) {
                yield* writer.value.commitWakeup(row.orgId, row.wakeupId, "failed").pipe(
                  Effect.tap(
                    ({ commit }) =>
                      sql`UPDATE kin_wakeups SET memory_commit = ${commit} WHERE org_id = ${row.orgId} AND wakeup_id = ${row.wakeupId}`,
                  ),
                  Effect.catchCause((cause) =>
                    Effect.logError(
                      "Kin recovery commit failed; requeueing unfinished wake-up",
                      cause,
                    ),
                  ),
                );
              }
              if (projection === undefined) yield* clearMissingThread(row);
              yield* queue.requeueUnfinished(row.orgId, row.wakeupId);
              return;
            }
            row = { ...row, runId: run.id };
            yield* sql`UPDATE kin_wakeups SET run_id = ${run.id} WHERE org_id = ${row.orgId} AND agent_id = ${row.agentId} AND wakeup_id = ${row.wakeupId} AND status = 'running'`;
            const record = yield* lead(row.orgId, row.agentId);
            if (record.retiredAt !== null) {
              yield* cleanup(row);
              return yield* retire(record);
            }
            yield* identity.registerAgentThread({
              orgId: row.orgId,
              agentId: row.agentId,
              threadId: projection.thread.id,
            });
            yield* registry.register(projection.thread.id, { ...row, level: record.level });
            if (Option.isSome(bridge))
              yield* bridge.value.begin({ ...row, threadId: projection.thread.id });
            yield* wait(row, projection.thread.projectId).pipe(
              Effect.onExit((exit) =>
                Exit.isFailure(exit)
                  ? cleanup(row, Exit.hasInterrupts(exit), exit.cause).pipe(Effect.ignore)
                  : Effect.void,
              ),
            );
          }),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("Kin wake-up recovery failed", {
              orgId,
              wakeupId: raw.wakeupId,
              cause,
            }),
          ),
        );
      // In the org loop each recovery runs beside the loop, marked active like a fresh run,
      // so one slow recovery never stalls the leads behind it.
      if (forkRecoveries) {
        for (const raw of pending) {
          const agentId = KinAgentId.make(raw.agentId);
          active.add(agentId);
          yield* recoverRow(raw).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                active.delete(agentId);
              }).pipe(Effect.andThen(wake)),
            ),
            Effect.forkScoped,
          );
        }
      } else
        yield* Effect.forEach(pending, recoverRow, { concurrency: "unbounded", discard: true });
    },
    Effect.mapError((cause) =>
      isWakeupError(cause)
        ? cause
        : new KinWakeupError({
            orgId: KinOrgId.make("startup"),
            agentId: KinAgentId.make("startup"),
            cause: runnerCause(cause),
          }),
    ),
  );

  const orgIds = Effect.fn("WakeupRunner.orgIds")(function* () {
    const rows = yield* sql<{
      orgId: string;
    }>`SELECT org_id AS "orgId" FROM kin_leads GROUP BY org_id ORDER BY org_id`;
    return rows.map((row) => KinOrgId.make(row.orgId));
  });
  const recover = Effect.scoped(
    Effect.gen(function* () {
      yield* Effect.forEach(
        yield* orgIds(),
        (orgId) =>
          recoverOrg(orgId).pipe(
            Effect.catchCause((cause) =>
              Effect.logError("Kin org recovery failed", { orgId, cause }),
            ),
          ),
        {
          concurrency: "unbounded",
          discard: true,
        },
      );
    }),
  ).pipe(
    Effect.mapError(
      (cause) =>
        new KinWakeupError({
          orgId: KinOrgId.make("startup"),
          agentId: KinAgentId.make("startup"),
          cause: runnerCause(cause),
        }),
    ),
  );
  const start = Effect.gen(function* () {
    const organizations = new Set<KinOrgId>();
    // Leads with a wake-up in flight, per organization, so each is driven once.
    const activeByOrg = new Map<KinOrgId, Set<KinAgentId>>();
    const activeOf = (orgId: KinOrgId) => {
      const existing = activeByOrg.get(orgId);
      if (existing !== undefined) return existing;
      const created = new Set<KinAgentId>();
      activeByOrg.set(orgId, created);
      return created;
    };
    const discover = Effect.gen(function* () {
      for (const orgId of yield* orgIds()) {
        if (organizations.has(orgId)) continue;
        organizations.add(orgId);
        // A run leaves `active` before it signals, so the lead it frees launches on the next pass.
        let freed = Deferred.makeUnsafe<void>();
        const wake = Effect.suspend(() => {
          const signal = freed;
          freed = Deferred.makeUnsafe<void>();
          return Deferred.succeed(signal, undefined);
        }).pipe(Effect.asVoid);
        // One reader of the runner's run activity per company, for its loop's life: activity on a
        // lead's thread ends a pass's wait, as `freed` does.
        let stirred = Deferred.makeUnsafe<void>();
        let leadThreads = new Set<string>();
        // A pass after a run ended, or after a quiet wait, recovers wake-ups left running.
        let recoverNext = true;
        const pass = Effect.gen(function* () {
          const changed = yield* queue.changes(orgId);
          // Taken before any read, so a run that finishes mid-pass still ends this pass's wait.
          const finished = Deferred.await(freed);
          stirred = Deferred.makeUnsafe<void>();
          const stir = Deferred.await(stirred);
          leadThreads = yield* leadThreadIds(orgId);
          const active = activeOf(orgId);
          if (recoverNext) yield* recoverOrg(orgId, active, wake, true);
          recoverNext = false;
          const rows = yield* sql<{
            agentId: string;
          }>`SELECT l.agent_id AS "agentId" FROM kin_leads l
              JOIN kin_agents a ON a.org_id = l.org_id AND a.agent_id = l.agent_id
              WHERE l.org_id = ${orgId} AND a.retired_at IS NOT NULL ORDER BY l.agent_id`;
          for (const row of rows) yield* retire(yield* lead(orgId, KinAgentId.make(row.agentId)));
          const ready = (yield* paused(orgId)) ? [] : yield* queue.readyLeads(orgId);
          const now = yield* Clock.currentTimeMillis;
          for (const candidate of ready) {
            if (candidate.readyAt > now || active.has(candidate.agentId)) continue;
            active.add(candidate.agentId);
            yield* runOnce(orgId, candidate.agentId).pipe(
              Effect.catchCause((cause) =>
                Effect.logError("Kin runner iteration failed", {
                  orgId,
                  agentId: candidate.agentId,
                  cause,
                }).pipe(Effect.andThen(Effect.sleep("1 second"))),
              ),
              Effect.ensuring(
                Effect.sync(() => {
                  active.delete(candidate.agentId);
                }).pipe(Effect.andThen(wake)),
              ),
              Effect.forkScoped,
            );
          }
          const wakeSource = yield* Effect.raceAllFirst([
            changed.pipe(Effect.as("queue" as const)),
            finished.pipe(Effect.as("finished" as const)),
            stir.pipe(Effect.as("activity" as const)),
          ]).pipe(
            Effect.timeoutOrElse({
              duration: orgLoopWaitMs(ready, active, now),
              orElse: () => Effect.succeed("timer" as const),
            }),
          );
          recoverNext = wakeSource === "finished" || wakeSource === "timer";
          if (Option.isSome(hooks)) hooks.value.orgWake?.(wakeSource);
        });
        yield* Effect.gen(function* () {
          yield* Stream.fromPubSub(runActivity).pipe(
            Stream.runForEach((threadId) =>
              leadThreads.has(threadId) ? Deferred.succeed(stirred, undefined) : Effect.void,
            ),
            Effect.forkChild,
          );
          return yield* pass.pipe(
            Effect.catchCause((cause) =>
              Effect.logError("Kin runner iteration failed", { orgId, cause }).pipe(
                Effect.andThen(Effect.sleep("1 second")),
              ),
            ),
            Effect.forever,
          );
        }).pipe(
          Effect.catchCause((cause) => Effect.logError("Kin org loop failed", { orgId, cause })),
          Effect.ensuring(Effect.sync(() => organizations.delete(orgId))),
          Effect.forkScoped,
        );
      }
    }).pipe(
      Effect.catchCause((cause) => Effect.logError("Kin runner discovery failed", { cause })),
    );
    // A new company's first work wakes discovery at once; the minute is the backstop.
    yield* Effect.gen(function* () {
      const newWork = yield* queue.unwatched;
      yield* discover;
      yield* newWork.pipe(
        Effect.timeoutOrElse({ duration: "60 seconds", orElse: () => Effect.void }),
      );
    }).pipe(Effect.forever, Effect.forkScoped);
  }).pipe(Effect.catchCause((cause) => Effect.logError("Kin runner unavailable", { cause })));
  return WakeupRunner.of({ runOnce, abort, recover, start });
});

export const layer = Layer.effect(WakeupRunner, make).pipe(
  Layer.provide(Layer.mergeAll(Floor.layer, ghApiLayer)),
);
