import {
  type AuthSessionId,
  CommandId,
  MessageId,
  type IsoDateTime,
  type ProjectId,
  type RunId,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import {
  VoiceBridgeError,
  type VoiceBridgeConfirmationAction,
  type VoiceBridgeSessionEvent,
  type VoiceBridgeSnapshot,
  type VoiceBridgeThreadSnapshot,
  type VoiceFrontendKind,
  type VoiceLiveSessionId,
} from "@t3tools/contracts/voiceBridge";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { isProviderSignOutPrompt } from "../orchestration-v2/CommandPolicy.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  buildBridgePromptContext,
  describeApprovalKind,
  formatSnapshotForPrompt,
  formatSpokenSummary,
  isVoiceActionableApprovalKind,
  resolveApprovalTarget,
  resolveProjectTarget,
  resolveThreadTarget,
  VOICE_BRIDGE_TOOL_DEFINITIONS,
} from "./VoiceBridgeHelpers.ts";
import type { VoiceBridgePort } from "./VoiceFrontend.ts";

const CONFIRMATION_TTL_MS = 60_000;
const SESSION_IDLE_TTL_MS = 30 * 60_000;
const SESSION_MAX_LIFETIME_MS = 2 * 60 * 60_000;
const SESSION_SWEEP_INTERVAL = Duration.minutes(1);
const MAX_SNAPSHOT_THREADS = 20;
const MAX_WATCHED_THREADS = 64;
const MAX_REPORTED_IDS = 128;

const decodeJsonUnknown = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

interface ConfirmationTarget {
  readonly action: VoiceBridgeConfirmationAction;
  readonly threadId: ThreadId;
  readonly targetId: RunId | RuntimeRequestId;
  readonly targetSummary: string;
}

interface PendingConfirmationRecord extends ConfirmationTarget {
  readonly confirmationId: string;
  readonly expiresAtMs: number;
}

interface BridgeSession {
  readonly sessionId: VoiceLiveSessionId;
  readonly ownerSessionId: AuthSessionId;
  readonly frontendKind: VoiceFrontendKind;
  readonly createdAtMs: number;
  lastActivityMs: number;
  activeProjectId: ProjectId | null;
  revision: number;
  readonly watchedThreadIds: Set<ThreadId>;
  readonly latestRunOrdinalByThread: Map<ThreadId, number>;
  readonly reportedRunIds: Set<string>;
  readonly reportedApprovalIds: Set<string>;
  // At most one live confirmation per session; acts as a single-use accident guard before destructive tools.
  pendingConfirmation: PendingConfirmationRecord | null;
  readonly events: PubSub.PubSub<VoiceBridgeSessionEvent>;
  readonly scope: Scope.Closeable;
}

const workspaceBasename = (workspaceRoot: string): string => {
  const normalized = workspaceRoot.replace(/[\\/]+$/, "");
  const index = Math.max(normalized.lastIndexOf("/"), normalized.lastIndexOf("\\"));
  return index >= 0 ? normalized.slice(index + 1) : normalized;
};

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const optionalString = (record: Record<string, unknown>, key: string): string | null => {
  const value = record[key];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const rememberBounded = (set: Set<string>, value: string) => {
  set.add(value);
  if (set.size > MAX_REPORTED_IDS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
};

const watchBounded = (set: Set<ThreadId>, threadId: ThreadId) => {
  set.add(threadId);
  if (set.size > MAX_WATCHED_THREADS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
};

const isTerminalRunStatus = (
  status: string,
): status is "completed" | "failed" | "interrupted" | "cancelled" | "rolled_back" =>
  status === "completed" ||
  status === "failed" ||
  status === "interrupted" ||
  status === "cancelled" ||
  status === "rolled_back";

const compareShellPriority = (
  left: OrchestrationV2ThreadShell,
  right: OrchestrationV2ThreadShell,
): number => {
  const rank = (shell: OrchestrationV2ThreadShell): number => {
    if (shell.pendingRuntimeRequest !== null) return 0;
    if (shell.activeRunId !== null || shell.activityRunStatus !== null) return 1;
    return 2;
  };
  const diff = rank(left) - rank(right);
  if (diff !== 0) return diff;
  return DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt);
};

export class VoiceBridge extends Context.Service<VoiceBridge, VoiceBridgePort>()(
  "t3/voice/VoiceBridge",
) {}

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const projects = yield* ProjectService.ProjectService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const settingsService = yield* ServerSettings.ServerSettingsService;

  const sessions = new Map<VoiceLiveSessionId, BridgeSession>();

  const requireEnabled = Effect.fn("VoiceBridge.requireEnabled")(function* () {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError((cause) => new VoiceBridgeError({ reason: "internal", cause })),
    );
    if (!settings.voiceLiveEnabled) {
      return yield* new VoiceBridgeError({ reason: "disabled" });
    }
    return settings;
  });

  const requireOwnedSession = (sessionId: VoiceLiveSessionId, ownerSessionId: AuthSessionId) => {
    const session = sessions.get(sessionId);
    if (session === undefined || session.ownerSessionId !== ownerSessionId) {
      return Effect.fail(new VoiceBridgeError({ reason: "session-not-found" }));
    }
    return Effect.succeed(session);
  };

  // Untraced: called inside snapshot and tool execution spans.
  const pruneExpiredConfirmation = (session: BridgeSession, nowMs: number) => {
    if (session.pendingConfirmation !== null && session.pendingConfirmation.expiresAtMs <= nowMs) {
      session.pendingConfirmation = null;
    }
  };

  const closeSessionInternal = Effect.fn("VoiceBridge.closeSessionInternal")(function* (
    sessionId: VoiceLiveSessionId,
    reason: string,
  ) {
    const session = sessions.get(sessionId);
    if (session === undefined) return false;
    sessions.delete(sessionId);
    yield* PubSub.publish(session.events, { type: "session_closed", reason }).pipe(Effect.ignore);
    yield* Scope.close(session.scope, Exit.void).pipe(Effect.ignore);
    return true;
  });

  const buildSnapshot = Effect.fn("VoiceBridge.buildSnapshot")(function* (input: {
    readonly activeProjectId: ProjectId | null;
    readonly revision: number;
    readonly pendingConfirmation?: PendingConfirmationRecord | null;
  }) {
    const [nowMs, projectSnapshot, shellSnapshot] = yield* Effect.all([
      Clock.currentTimeMillis,
      projects.snapshot.pipe(
        Effect.mapError((cause) => new VoiceBridgeError({ reason: "internal", cause })),
      ),
      orchestrator
        .getShellSnapshot()
        .pipe(Effect.mapError((cause) => new VoiceBridgeError({ reason: "internal", cause }))),
    ]);

    const liveProjects = projectSnapshot.projects.filter(
      (project) => project.deletedAt === null && project.archivedAt === null,
    );
    const activeProjectId =
      input.activeProjectId !== null &&
      liveProjects.some((project) => project.id === input.activeProjectId)
        ? input.activeProjectId
        : (liveProjects[0]?.id ?? null);

    const projectById = new Map<ProjectId, Project>(
      liveProjects.map((project) => [project.id, project]),
    );

    const shells = shellSnapshot.threads
      .filter((thread) => thread.deletedAt === null && thread.archivedAt === null)
      .toSorted(compareShellPriority)
      .slice(0, MAX_SNAPSHOT_THREADS);

    const threads: Array<VoiceBridgeThreadSnapshot> = shells.map((shell) => {
      const project = projectById.get(shell.projectId);
      const pending = shell.pendingRuntimeRequest;
      return {
        threadId: shell.id,
        projectId: shell.projectId,
        projectTitle: project?.title ?? "Unknown project",
        title: shell.title,
        branch: shell.branch,
        status: shell.status,
        activeRunStatus: shell.activityRunStatus ?? null,
        lastError: shell.lastError ?? null,
        pendingApproval:
          pending === null
            ? null
            : {
                requestId: pending.id,
                kind: pending.kind,
                blocking: pending.blocking ?? true,
                userOnly: pending.userOnly ?? false,
                summary: describeApprovalKind(pending.kind),
              },
      };
    });

    const confirmation = input.pendingConfirmation ?? null;
    const pendingConfirmations =
      confirmation !== null && confirmation.expiresAtMs > nowMs
        ? [
            {
              confirmationId: confirmation.confirmationId,
              action: confirmation.action,
              targetSummary: confirmation.targetSummary,
              expiresAt: DateTime.formatIso(
                DateTime.makeUnsafe(confirmation.expiresAtMs),
              ) as IsoDateTime,
            },
          ]
        : [];

    return {
      revision: input.revision,
      capturedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)) as IsoDateTime,
      activeProjectId,
      projects: liveProjects.map((project) => ({
        projectId: project.id,
        title: project.title,
        workspaceBasename: workspaceBasename(project.workspaceRoot),
        active: project.id === activeProjectId,
      })),
      threads,
      pendingConfirmations,
    } satisfies VoiceBridgeSnapshot;
  });

  const snapshotForSession = Effect.fn("VoiceBridge.snapshotForSession")(function* (
    session: BridgeSession,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    pruneExpiredConfirmation(session, nowMs);
    const snapshot = yield* buildSnapshot({
      activeProjectId: session.activeProjectId,
      revision: session.revision,
      pendingConfirmation: session.pendingConfirmation,
    });
    session.activeProjectId = snapshot.activeProjectId;
    return snapshot;
  });

  const latestReplySnippet = Effect.fn("VoiceBridge.latestReplySnippet")(
    function* (threadId: ThreadId, runId?: RunId) {
      const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"], {
        messageRoles: ["assistant"],
        recentMessageLimit: 1,
        ...(runId === undefined ? {} : { messageRunIds: [runId] }),
      });
      return formatSpokenSummary(messages[0]?.text ?? "", 160);
    },
    Effect.orElseSucceed(() => ""),
  );

  /**
   * Inspects the thread projection so approvals are never confirmed blind: returns a concise
   * description of the requested action, or `appOnly` when details are missing or security-gated.
   */
  const inspectApprovalDetail = Effect.fn("VoiceBridge.inspectApprovalDetail")(function* (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) {
    const projection = yield* orchestrator
      .getThreadProjection(threadId)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (projection === undefined) return { appOnly: true as const, detail: null };
    const item = projection.turnItems.find(
      (entry) => entry.type === "approval_request" && entry.requestId === requestId,
    );
    if (item === undefined || item.type !== "approval_request") {
      return { appOnly: true as const, detail: null };
    }
    if (item.pushHooks !== undefined || item.fullAccessOverride !== undefined) {
      return { appOnly: true as const, detail: null };
    }
    // A provider's reason can omit the operation. Summarizing the prompt can change shell syntax.
    const detail = item.prompt;
    if (!detail?.trim() || detail.length > 120) {
      return { appOnly: true as const, detail: null };
    }
    return { appOnly: false as const, detail };
  });

  const fallbackModelSelection = Effect.fn("VoiceBridge.fallbackModelSelection")(function* () {
    const availableProviders = yield* providers.getProviders;
    const ready =
      availableProviders.find(
        (provider) => provider.enabled && provider.status === "ready" && provider.models.length > 0,
      ) ?? availableProviders.find((provider) => provider.enabled && provider.models.length > 0);
    const model = ready?.models.find((entry) => entry.isDefault) ?? ready?.models[0];
    if (ready === undefined || model === undefined) return null;
    return {
      instanceId: ready.instanceId,
      model: model.slug,
    } satisfies ModelSelection;
  });

  const issueConfirmation = Effect.fn("VoiceBridge.issueConfirmation")(function* (
    session: BridgeSession,
    target: ConfirmationTarget,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const confirmationId = `confirm-${yield* randomUuidV4}`;
    // Replacing any older confirmation keeps at most one live confirmation per session.
    session.pendingConfirmation = {
      confirmationId,
      ...target,
      expiresAtMs: nowMs + CONFIRMATION_TTL_MS,
    };
    session.revision += 1;
    return confirmationId;
  });

  const consumeConfirmation = Effect.fn("VoiceBridge.consumeConfirmation")(function* (
    session: BridgeSession,
    confirmationId: string,
    target: ConfirmationTarget,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    pruneExpiredConfirmation(session, nowMs);
    const record = session.pendingConfirmation;
    if (record === null || record.confirmationId !== confirmationId) return false;
    session.pendingConfirmation = null;
    session.revision += 1;
    return (
      record.action === target.action &&
      record.threadId === target.threadId &&
      record.targetId === target.targetId &&
      record.targetSummary === target.targetSummary
    );
  });

  // Untraced: runs for every domain event in the background subscription fiber.
  const handleDomainEvent = Effect.fnUntraced(function* (
    session: BridgeSession,
    event: OrchestrationV2DomainEvent,
  ) {
    if (event.type === "run.updated") {
      const run = event.payload;
      const previousOrdinal = session.latestRunOrdinalByThread.get(event.threadId) ?? -1;
      if (run.ordinal > previousOrdinal) {
        session.latestRunOrdinalByThread.set(event.threadId, run.ordinal);
      }
      if (!isTerminalRunStatus(run.status)) {
        if (run.status === "running" || run.status === "starting" || run.status === "waiting") {
          watchBounded(session.watchedThreadIds, event.threadId);
        }
        return;
      }
      // Drop stale run completions when a newer run has already started on this thread.
      if (run.ordinal < (session.latestRunOrdinalByThread.get(event.threadId) ?? 0)) {
        return;
      }
      if (!session.watchedThreadIds.has(event.threadId) || session.reportedRunIds.has(run.id)) {
        return;
      }

      const shell = yield* orchestrator
        .getThreadShell(event.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) return;

      const replySnippet =
        run.status === "completed" ? yield* latestReplySnippet(event.threadId, run.id) : "";
      const errorSnippet = shell.lastError ? formatSpokenSummary(shell.lastError, 140) : "";
      const spoken =
        run.status === "failed"
          ? formatSpokenSummary(
              errorSnippet ? `${shell.title} failed: ${errorSnippet}` : `${shell.title} failed.`,
            )
          : run.status === "interrupted" || run.status === "cancelled"
            ? formatSpokenSummary(`${shell.title} stopped.`)
            : run.status === "rolled_back"
              ? formatSpokenSummary(`${shell.title} was rolled back.`)
              : formatSpokenSummary(
                  replySnippet
                    ? `${shell.title} finished. ${replySnippet}`
                    : `${shell.title} finished.`,
                );

      session.revision += 1;
      const snapshot = yield* snapshotForSession(session).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (snapshot === undefined) return;
      yield* PubSub.publish(session.events, {
        type: "spoken_update",
        update: {
          kind: run.status === "failed" ? "error" : "handback",
          revision: session.revision,
          threadId: event.threadId,
          spoken,
          silentContext: formatSnapshotForPrompt(snapshot),
        },
        snapshot,
      });
      // Mark reported only after publish succeeds so a failed snapshot doesn't drop a hand-back.
      rememberBounded(session.reportedRunIds, run.id);
      return;
    }

    if (event.type === "runtime-request.updated") {
      const request = event.payload;
      if (request.status !== "pending" || session.reportedApprovalIds.has(request.id)) return;
      const shell = yield* orchestrator
        .getThreadShell(event.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) return;
      const relevant =
        session.watchedThreadIds.has(event.threadId) ||
        session.activeProjectId === null ||
        shell.projectId === session.activeProjectId;
      if (!relevant) return;

      watchBounded(session.watchedThreadIds, event.threadId);
      session.revision += 1;
      const snapshot = yield* snapshotForSession(session).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (snapshot === undefined) return;
      const pending = shell.pendingRuntimeRequest;
      const inspection =
        pending?.id === request.id &&
        !pending.userOnly &&
        isVoiceActionableApprovalKind(request.kind)
          ? yield* inspectApprovalDetail(event.threadId, request.id)
          : { appOnly: true as const, detail: null };
      const kindLabel = describeApprovalKind(request.kind);
      const spoken =
        !inspection.appOnly && inspection.detail !== null
          ? `${formatSpokenSummary(shell.title, 48)} needs approval for ${kindLabel}: ${inspection.detail}. Say approve or deny when ready.`
          : formatSpokenSummary(
              `${shell.title} is waiting on ${kindLabel}. Open T3 Code to review and answer it.`,
            );
      yield* PubSub.publish(session.events, {
        type: "spoken_update",
        update: {
          kind: "approval",
          revision: session.revision,
          threadId: event.threadId,
          requestId: request.id,
          spoken,
          silentContext: formatSnapshotForPrompt(snapshot),
        },
        snapshot,
      });
      rememberBounded(session.reportedApprovalIds, request.id);
    }
  });

  const openSession: VoiceBridgePort["openSession"] = Effect.fn("VoiceBridge.openSession")(
    function* (input) {
      const existing = sessions.get(input.sessionId);
      if (existing !== undefined) {
        yield* requireEnabled();
        if (existing.ownerSessionId !== input.ownerSessionId) {
          return yield* new VoiceBridgeError({ reason: "session-not-found" });
        }
        return yield* snapshotForSession(existing);
      }

      const nowMs = yield* Clock.currentTimeMillis;
      const sessionScope = yield* Scope.make();
      const events = yield* PubSub.sliding<VoiceBridgeSessionEvent>(32);
      const session: BridgeSession = {
        sessionId: input.sessionId,
        ownerSessionId: input.ownerSessionId,
        frontendKind: input.frontendKind,
        createdAtMs: nowMs,
        lastActivityMs: nowMs,
        activeProjectId: input.activeProjectId ?? null,
        revision: 1,
        watchedThreadIds: new Set(),
        latestRunOrdinalByThread: new Map(),
        reportedRunIds: new Set(),
        reportedApprovalIds: new Set(),
        pendingConfirmation: null,
        events,
        scope: sessionScope,
      };
      // Register before async work and unwind on error so concurrent opens cannot orphan scopes.
      if (sessions.has(input.sessionId)) {
        yield* Scope.close(sessionScope, Exit.void).pipe(Effect.ignore);
        return yield* new VoiceBridgeError({ reason: "invalid-request" });
      }
      sessions.set(input.sessionId, session);

      return yield* Effect.gen(function* () {
        yield* requireEnabled();
        const snapshot = yield* snapshotForSession(session);
        yield* requireOwnedSession(input.sessionId, input.ownerSessionId);
        for (const thread of snapshot.threads) {
          if (thread.activeRunStatus !== null || thread.pendingApproval !== null) {
            watchBounded(session.watchedThreadIds, thread.threadId);
          }
          if (thread.pendingApproval !== null) {
            rememberBounded(session.reportedApprovalIds, thread.pendingApproval.requestId);
          }
        }

        yield* orchestrator.streamDomainEvents.pipe(
          Stream.runForEach((event) => handleDomainEvent(session, event)),
          Effect.catchCause((cause) =>
            Effect.logWarning("voice bridge domain event stream failed", { cause }).pipe(
              Effect.andThen(closeSessionInternal(session.sessionId, "watcher_failed")),
              Effect.asVoid,
            ),
          ),
          Effect.forkIn(sessionScope),
        );

        // Enforce idle and absolute session lifetimes so abandoned calls cannot leak watchers.
        yield* Effect.gen(function* () {
          while (true) {
            yield* Effect.sleep(SESSION_SWEEP_INTERVAL);
            const currentMs = yield* Clock.currentTimeMillis;
            if (currentMs - session.createdAtMs >= SESSION_MAX_LIFETIME_MS) {
              return yield* closeSessionInternal(session.sessionId, "max_lifetime");
            }
            if (currentMs - session.lastActivityMs >= SESSION_IDLE_TTL_MS) {
              return yield* closeSessionInternal(session.sessionId, "idle_timeout");
            }
          }
        }).pipe(Effect.forkIn(sessionScope));

        return snapshot;
      }).pipe(
        Effect.onError(() =>
          Effect.suspend(() => {
            if (sessions.get(input.sessionId) === session) {
              sessions.delete(input.sessionId);
            }
            return Scope.close(sessionScope, Exit.void).pipe(Effect.ignore);
          }),
        ),
      );
    },
  );

  const closeSession: VoiceBridgePort["closeSession"] = Effect.fn("VoiceBridge.closeSession")(
    function* (sessionId, ownerSessionId, reason = "closed") {
      yield* requireOwnedSession(sessionId, ownerSessionId);
      const closed = yield* closeSessionInternal(sessionId, reason);
      return { closed };
    },
  );

  const closeAll = (reason: string) =>
    Effect.forEach([...sessions.keys()], (id) => closeSessionInternal(id, reason), {
      discard: true,
    });
  yield* Effect.addFinalizer(() => closeAll("server_shutdown"));
  const changes = yield* settingsService.subscribeChanges;
  yield* changes.pipe(
    Stream.runForEach((settings) =>
      settings.voiceLiveEnabled ? Effect.void : closeAll("disabled"),
    ),
    Effect.forkScoped,
  );

  const executeTool: VoiceBridgePort["executeTool"] = Effect.fn("VoiceBridge.executeTool")(
    function* (sessionId, ownerSessionId, call) {
      yield* requireEnabled();
      const session = yield* requireOwnedSession(sessionId, ownerSessionId);
      session.lastActivityMs = yield* Clock.currentTimeMillis;

      const decodedArgs = yield* decodeJsonUnknown(
        call.argumentsJson.trim().length === 0 ? "{}" : call.argumentsJson,
      ).pipe(Effect.orElseSucceed(() => undefined));
      const snapshot = yield* snapshotForSession(session);
      if (decodedArgs === undefined) {
        return {
          callId: call.callId,
          outputJson: encodeJson({
            ok: false,
            error: "Tool arguments were not valid JSON.",
          }),
          snapshot,
        };
      }

      const args = asRecord(decodedArgs);
      const toolName = call.name.replace(/^voice\./, "");

      // Untraced: shares the enclosing VoiceBridge.executeTool span.
      const finishReadOnly = (payload: Record<string, unknown>) =>
        Effect.succeed({
          callId: call.callId,
          outputJson: encodeJson(payload),
          snapshot,
        });

      // Untraced: shares the enclosing VoiceBridge.executeTool span; rebuilds snapshot after mutations.
      const finishMutated = Effect.fnUntraced(function* (
        payload: Record<string, unknown>,
        nextSnapshot?: VoiceBridgeSnapshot,
      ) {
        const finalSnapshot = nextSnapshot ?? (yield* snapshotForSession(session));
        return {
          callId: call.callId,
          outputJson: encodeJson(payload),
          snapshot: finalSnapshot,
        };
      });

      switch (toolName) {
        case "voice_status": {
          const threadQuery = optionalString(args, "thread");
          const projectQuery = optionalString(args, "project");
          let scopedThreads = snapshot.threads;
          let scopeLabel = "your workspace";
          if (projectQuery !== null) {
            const projectMatch = resolveProjectTarget(
              snapshot.projects,
              projectQuery,
              snapshot.activeProjectId,
            );
            if (projectMatch.status === "not_found") {
              return yield* finishReadOnly({
                ok: false,
                spoken: `I couldn't find a project matching ${projectQuery}.`,
              });
            }
            if (projectMatch.status === "ambiguous") {
              return yield* finishReadOnly({
                ok: false,
                ambiguous: true,
                candidates: projectMatch.candidates,
                spoken: `Multiple projects match ${projectQuery}: ${projectMatch.candidates
                  .map((candidate) => candidate.title)
                  .join(", ")}.`,
              });
            }
            scopedThreads = snapshot.threads.filter(
              (thread) => thread.projectId === projectMatch.item.projectId,
            );
            scopeLabel = projectMatch.item.title;
          }

          if (threadQuery !== null) {
            const match = resolveThreadTarget(scopedThreads, threadQuery, snapshot.activeProjectId);
            if (match.status === "not_found") {
              return yield* finishReadOnly({
                ok: false,
                spoken: `I couldn't find a thread matching ${threadQuery}.`,
              });
            }
            if (match.status === "ambiguous") {
              const names = match.candidates.map((candidate) => candidate.title).join(", ");
              return yield* finishReadOnly({
                ok: false,
                ambiguous: true,
                candidates: match.candidates.map((candidate) => ({
                  threadId: candidate.threadId,
                  title: candidate.title,
                  projectTitle: candidate.projectTitle,
                })),
                spoken: `Multiple threads match ${threadQuery}: ${names}. Which one did you mean?`,
              });
            }
            const thread = match.item;
            const state = thread.activeRunStatus ?? thread.status;
            const approval = thread.pendingApproval
              ? ` Waiting on approval for ${thread.pendingApproval.summary}.`
              : "";
            const err = thread.lastError
              ? ` Last error: ${formatSpokenSummary(thread.lastError, 100)}`
              : "";
            return yield* finishReadOnly({
              ok: true,
              thread,
              spoken: formatSpokenSummary(`${thread.title} is ${state}.${approval}${err}`),
            });
          }

          const running = scopedThreads.filter((thread) => thread.activeRunStatus !== null);
          const approvals = scopedThreads.filter((thread) => thread.pendingApproval !== null);
          const parts: Array<string> = [];
          if (running.length === 0) {
            parts.push(`Nothing is running in ${scopeLabel}.`);
          } else {
            parts.push(
              `${running.length} ${running.length === 1 ? "thread is" : "threads are"} running in ${scopeLabel}: ${running
                .slice(0, 3)
                .map((thread) => thread.title)
                .join(", ")}.`,
            );
          }
          if (approvals.length > 0) {
            parts.push(
              `${approvals.length} waiting for approval: ${approvals
                .slice(0, 2)
                .map((thread) => `${thread.title} (${thread.pendingApproval!.summary})`)
                .join(", ")}.`,
            );
          }
          return yield* finishReadOnly({
            ok: true,
            activeProjectId: snapshot.activeProjectId,
            runningCount: running.length,
            pendingApprovalCount: approvals.length,
            threads: scopedThreads.slice(0, 8),
            spoken: formatSpokenSummary(parts.join(" ")),
          });
        }

        case "voice_switch_project": {
          const projectQuery = optionalString(args, "project");
          if (projectQuery === null) {
            return yield* finishReadOnly({
              ok: false,
              spoken: "Tell me which project you want to switch to.",
            });
          }
          const match = resolveProjectTarget(
            snapshot.projects,
            projectQuery,
            snapshot.activeProjectId,
          );
          if (match.status === "not_found") {
            return yield* finishReadOnly({
              ok: false,
              projects: snapshot.projects,
              spoken: `I couldn't find a project matching ${projectQuery}.`,
            });
          }
          if (match.status === "ambiguous") {
            return yield* finishReadOnly({
              ok: false,
              ambiguous: true,
              candidates: match.candidates,
              spoken: `Multiple projects match: ${match.candidates
                .map((candidate) => candidate.title)
                .join(", ")}. Which one?`,
            });
          }
          session.activeProjectId = match.item.projectId;
          session.revision += 1;
          const updated = yield* snapshotForSession(session);
          yield* PubSub.publish(session.events, {
            type: "context_update",
            silentContext: formatSnapshotForPrompt(updated),
            snapshot: updated,
          }).pipe(Effect.ignore);
          return yield* finishMutated(
            {
              ok: true,
              activeProject: match.item,
              spoken: `Switched active project to ${match.item.title}.`,
            },
            updated,
          );
        }

        case "voice_send_to_thread": {
          const threadQuery = optionalString(args, "thread");
          const message = optionalString(args, "message");
          if (threadQuery === null || message === null) {
            return yield* finishReadOnly({
              ok: false,
              spoken: "Tell me which thread and what message to send.",
            });
          }
          // Never allow provider sign-out commands through voice without providers:manage authorization.
          if (isProviderSignOutPrompt({ text: message, attachments: [] })) {
            return yield* finishReadOnly({
              ok: false,
              spoken: "Provider sign-out commands can only be run from the T3 Code app.",
            });
          }
          const match = resolveThreadTarget(
            snapshot.threads,
            threadQuery,
            snapshot.activeProjectId,
          );
          if (match.status === "not_found") {
            return yield* finishReadOnly({
              ok: false,
              spoken: `I couldn't find an existing thread matching ${threadQuery}. Ask me to start a new thread if you want one.`,
            });
          }
          if (match.status === "ambiguous") {
            return yield* finishReadOnly({
              ok: false,
              ambiguous: true,
              candidates: match.candidates.map((candidate) => ({
                threadId: candidate.threadId,
                title: candidate.title,
                projectTitle: candidate.projectTitle,
              })),
              spoken: `Multiple threads match ${threadQuery}: ${match.candidates
                .map((candidate) => candidate.title)
                .join(", ")}. Which one?`,
            });
          }
          const currentShell = yield* orchestrator
            .getThreadShell(match.item.threadId)
            .pipe(Effect.orElseSucceed(() => null));
          const commandId = CommandId.make(`voice-send-${yield* randomUuidV4}`);
          const messageId = MessageId.make(`voice-msg-${yield* randomUuidV4}`);
          const dispatched = yield* orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId,
              threadId: match.item.threadId,
              messageId,
              text: message,
              attachments: [],
              dispatchMode:
                currentShell?.activeRunId !== null && currentShell?.activeRunId !== undefined
                  ? { type: "queue_after_active" }
                  : { type: "start_immediately" },
              createdBy: "user",
              creationSource: "server",
            })
            .pipe(Effect.result);
          if (dispatched._tag === "Failure") {
            return yield* finishReadOnly({
              ok: false,
              threadId: match.item.threadId,
              spoken: `I couldn't send that message to ${match.item.title}.`,
            });
          }
          watchBounded(session.watchedThreadIds, match.item.threadId);
          session.revision += 1;
          return yield* finishMutated({
            ok: true,
            threadId: match.item.threadId,
            title: match.item.title,
            spoken: `Sent your message to ${match.item.title}.`,
          });
        }

        case "voice_start_thread": {
          const prompt = optionalString(args, "prompt");
          if (prompt === null) {
            return yield* finishReadOnly({
              ok: false,
              spoken: "Tell me what you want the new thread to do.",
            });
          }
          if (isProviderSignOutPrompt({ text: prompt, attachments: [] })) {
            return yield* finishReadOnly({
              ok: false,
              spoken: "Provider sign-out commands can only be run from the T3 Code app.",
            });
          }
          const projectQuery = optionalString(args, "project");
          const projectMatch = resolveProjectTarget(
            snapshot.projects,
            projectQuery,
            snapshot.activeProjectId,
          );
          if (projectMatch.status === "not_found") {
            return yield* finishReadOnly({
              ok: false,
              spoken:
                projectQuery === null
                  ? "No project is configured on this environment yet."
                  : `I couldn't find a project matching ${projectQuery}.`,
            });
          }
          if (projectMatch.status === "ambiguous") {
            return yield* finishReadOnly({
              ok: false,
              ambiguous: true,
              candidates: projectMatch.candidates,
              spoken: `Which project should I start that in: ${projectMatch.candidates
                .map((candidate) => candidate.title)
                .join(", ")}?`,
            });
          }
          const projectOption = yield* projects
            .getById(projectMatch.item.projectId)
            .pipe(Effect.mapError((cause) => new VoiceBridgeError({ reason: "internal", cause })));
          if (projectOption._tag === "None") {
            return yield* finishReadOnly({
              ok: false,
              spoken: `Project ${projectMatch.item.title} is no longer available.`,
            });
          }
          const project = projectOption.value;
          const settings = resolveProjectSettings(
            yield* requireEnabled(),
            project.id,
            project,
          ).settings;
          const modelSelection =
            settings.defaultModelSelection ?? (yield* fallbackModelSelection());
          if (modelSelection === null) {
            return yield* finishReadOnly({
              ok: false,
              spoken: "No ready model provider is configured on this environment.",
            });
          }
          const customTitle = optionalString(args, "title");
          const fallbackTitle = formatSpokenSummary(prompt, 72) || "Voice task";
          const commandId = CommandId.make(`voice-launch-${yield* randomUuidV4}`);
          const launched = yield* threadLaunch
            .launch({
              commandId,
              projectId: project.id,
              title: customTitle ?? fallbackTitle,
              generateTitle: customTitle === null,
              ...(customTitle === null ? {} : { titleRenamed: true }),
              modelSelection,
              runtimeMode: settings.defaultRuntimeMode,
              interactionMode: "default",
              workspaceStrategy: { type: "root" },
              initialMessage: {
                text: prompt,
                attachments: [],
              },
              createdBy: "user",
              creationSource: "server",
            })
            .pipe(Effect.result);
          if (launched._tag === "Failure") {
            return yield* finishReadOnly({
              ok: false,
              projectId: project.id,
              spoken: `I couldn't start a new thread in ${project.title}.`,
            });
          }
          session.activeProjectId = project.id;
          watchBounded(session.watchedThreadIds, launched.success.threadId);
          session.revision += 1;
          return yield* finishMutated({
            ok: true,
            threadId: launched.success.threadId,
            projectId: project.id,
            title: launched.success.projection.thread.title,
            spoken: `Started a new thread in ${project.title}.`,
          });
        }

        case "voice_interrupt": {
          const threadQuery = optionalString(args, "thread");
          const confirmationId = optionalString(args, "confirmationId");
          const match = resolveThreadTarget(
            snapshot.threads,
            threadQuery,
            snapshot.activeProjectId,
          );
          if (match.status === "not_found") {
            return yield* finishReadOnly({
              ok: false,
              spoken:
                threadQuery === null
                  ? "No running thread matched to stop."
                  : `I couldn't find a thread matching ${threadQuery}.`,
            });
          }
          if (match.status === "ambiguous") {
            return yield* finishReadOnly({
              ok: false,
              ambiguous: true,
              candidates: match.candidates.map((candidate) => ({
                threadId: candidate.threadId,
                title: candidate.title,
              })),
              spoken: `Multiple threads match: ${match.candidates
                .map((candidate) => candidate.title)
                .join(", ")}. Which one should I stop?`,
            });
          }
          const shell = yield* orchestrator
            .getThreadShell(match.item.threadId)
            .pipe(Effect.mapError((cause) => new VoiceBridgeError({ reason: "internal", cause })));
          if (shell === null || shell.activeRunId === null) {
            return yield* finishReadOnly({
              ok: false,
              threadId: match.item.threadId,
              spoken: `${match.item.title} is not running right now.`,
            });
          }

          const target = {
            action: "interrupt_thread",
            threadId: match.item.threadId,
            targetId: shell.activeRunId,
            targetSummary: `stop ${match.item.title}`,
          } satisfies ConfirmationTarget;
          if (confirmationId === null) {
            const issuedId = yield* issueConfirmation(session, target);
            return yield* finishMutated({
              ok: false,
              status: "confirmation_required",
              confirmationId: issuedId,
              threadId: match.item.threadId,
              promptForUser: `Confirm aloud before stopping ${match.item.title}.`,
              spoken: `Do you want me to stop ${match.item.title}?`,
            });
          }

          const confirmed = yield* consumeConfirmation(session, confirmationId, target);
          if (!confirmed) {
            return yield* finishMutated({
              ok: false,
              status: "confirmation_mismatch",
              threadId: match.item.threadId,
              spoken: `That confirmation expired or didn't match. Ask again if you still want to stop ${match.item.title}.`,
            });
          }

          const commandId = CommandId.make(`voice-interrupt-${yield* randomUuidV4}`);
          const interrupted = yield* orchestrator
            .dispatch({
              type: "run.interrupt",
              commandId,
              threadId: match.item.threadId,
              runId: shell.activeRunId,
              reason: "Interrupted via voice bridge",
            })
            .pipe(Effect.result);
          if (interrupted._tag === "Failure") {
            return yield* finishMutated({
              ok: false,
              threadId: match.item.threadId,
              spoken: `I couldn't stop ${match.item.title}.`,
            });
          }
          watchBounded(session.watchedThreadIds, match.item.threadId);
          return yield* finishMutated({
            ok: true,
            threadId: match.item.threadId,
            title: match.item.title,
            spoken: `Stopping ${match.item.title}.`,
          });
        }

        case "voice_respond_approval": {
          const rawDecision = optionalString(args, "decision");
          if (rawDecision !== "approve" && rawDecision !== "deny") {
            return yield* finishReadOnly({
              ok: false,
              spoken: "Say whether you want to approve or deny that request.",
            });
          }
          const threadQuery = optionalString(args, "thread");
          const requestIdQuery = optionalString(args, "requestId");
          const confirmationId = optionalString(args, "confirmationId");

          const match = resolveApprovalTarget(
            snapshot.threads,
            { thread: threadQuery, requestId: requestIdQuery },
            snapshot.activeProjectId,
          );
          if (match.status === "not_found") {
            return yield* finishReadOnly({
              ok: false,
              spoken: "There is no matching pending approval right now.",
            });
          }
          if (match.status === "ambiguous") {
            return yield* finishReadOnly({
              ok: false,
              ambiguous: true,
              candidates: match.candidates.map((candidate) => ({
                threadId: candidate.thread.threadId,
                title: candidate.thread.title,
                requestId: candidate.approval.requestId,
                summary: candidate.approval.summary,
              })),
              spoken: `There are ${match.candidates.length} pending approvals: ${match.candidates
                .map((candidate) => `${candidate.thread.title} (${candidate.approval.summary})`)
                .join(", ")}. Which one?`,
            });
          }

          const { thread, approval } = match.item;
          if (approval.userOnly || !isVoiceActionableApprovalKind(approval.kind)) {
            return yield* finishReadOnly({
              ok: false,
              threadId: thread.threadId,
              requestId: approval.requestId,
              spoken: `${thread.title}'s ${approval.summary} can only be answered in the T3 Code app.`,
            });
          }

          const inspection = yield* inspectApprovalDetail(thread.threadId, approval.requestId);
          if (inspection.appOnly || inspection.detail === null) {
            return yield* finishReadOnly({
              ok: false,
              threadId: thread.threadId,
              requestId: approval.requestId,
              spoken: `I can't inspect what ${thread.title}'s approval is asking for by voice. Open the T3 Code app to review it.`,
            });
          }

          const action: VoiceBridgeConfirmationAction =
            rawDecision === "approve" ? "approve_request" : "deny_request";
          const verb = rawDecision === "approve" ? "approve" : "deny";
          const targetSummary = `${verb} ${approval.summary} (${inspection.detail}) on ${thread.title}`;
          const target = {
            action,
            threadId: thread.threadId,
            targetId: approval.requestId,
            targetSummary,
          };
          if (confirmationId === null) {
            const issuedId = yield* issueConfirmation(session, target);
            return yield* finishMutated({
              ok: false,
              status: "confirmation_required",
              confirmationId: issuedId,
              threadId: thread.threadId,
              requestId: approval.requestId,
              detail: inspection.detail,
              promptForUser: `Read back "${inspection.detail}" and confirm aloud before you ${verb} on ${thread.title}.`,
              spoken: `Confirm you want to ${targetSummary}?`,
            });
          }

          const confirmed = yield* consumeConfirmation(session, confirmationId, target);
          if (!confirmed) {
            return yield* finishMutated({
              ok: false,
              status: "confirmation_mismatch",
              threadId: thread.threadId,
              requestId: approval.requestId,
              spoken: `That confirmation expired or didn't match. Ask again to ${verb} on ${thread.title}.`,
            });
          }

          const commandId = CommandId.make(`voice-approval-${yield* randomUuidV4}`);
          const responded = yield* orchestrator
            .dispatch({
              type: "runtime-request.respond",
              commandId,
              threadId: thread.threadId,
              requestId: approval.requestId,
              decision: rawDecision === "approve" ? "accept" : "decline",
              createdBy: "user",
              creationSource: "server",
            })
            .pipe(Effect.result);
          if (responded._tag === "Failure") {
            return yield* finishMutated({
              ok: false,
              threadId: thread.threadId,
              requestId: approval.requestId,
              spoken: `I couldn't ${verb} that request on ${thread.title}.`,
            });
          }
          watchBounded(session.watchedThreadIds, thread.threadId);
          return yield* finishMutated({
            ok: true,
            threadId: thread.threadId,
            requestId: approval.requestId,
            decision: rawDecision,
            spoken:
              rawDecision === "approve"
                ? `Approved ${approval.summary} on ${thread.title}.`
                : `Denied ${approval.summary} on ${thread.title}.`,
          });
        }

        case "voice_summarise": {
          const threadQuery = optionalString(args, "thread");
          if (threadQuery === null) {
            const running = snapshot.threads.filter((thread) => thread.activeRunStatus !== null);
            const approvals = snapshot.threads.filter((thread) => thread.pendingApproval !== null);
            const recent = snapshot.threads.slice(0, 3);
            if (recent.length === 0) {
              return yield* finishReadOnly({
                ok: true,
                spoken: "There are no active threads right now.",
              });
            }
            const latestReply =
              approvals.length > 0 ? "" : yield* latestReplySnippet(recent[0]!.threadId);
            const summary = formatSpokenSummary(
              [
                running.length > 0
                  ? `${running.length} running (${running
                      .slice(0, 2)
                      .map((thread) => thread.title)
                      .join(", ")}).`
                  : "No threads are currently running.",
                approvals.length > 0
                  ? `${approvals.length} waiting on approval.`
                  : latestReply
                    ? `Latest on ${recent[0]!.title}: ${latestReply}`
                    : "",
              ]
                .filter((part) => part.length > 0)
                .join(" "),
            );
            return yield* finishReadOnly({ ok: true, spoken: summary });
          }

          const match = resolveThreadTarget(
            snapshot.threads,
            threadQuery,
            snapshot.activeProjectId,
          );
          if (match.status === "not_found") {
            return yield* finishReadOnly({
              ok: false,
              spoken: `I couldn't find a thread matching ${threadQuery}.`,
            });
          }
          if (match.status === "ambiguous") {
            return yield* finishReadOnly({
              ok: false,
              ambiguous: true,
              candidates: match.candidates.map((candidate) => ({
                threadId: candidate.threadId,
                title: candidate.title,
              })),
              spoken: `Multiple threads match ${threadQuery}: ${match.candidates
                .map((candidate) => candidate.title)
                .join(", ")}. Which one?`,
            });
          }

          const projection = yield* orchestrator
            .getThreadProjection(match.item.threadId)
            .pipe(Effect.orElseSucceed(() => undefined));
          const latestAssistant =
            projection === undefined
              ? undefined
              : [...projection.messages]
                  .reverse()
                  .find((entry) => entry.role === "assistant" && entry.text.trim().length > 0);
          const snippet =
            latestAssistant !== undefined ? formatSpokenSummary(latestAssistant.text) : "";
          const state = match.item.activeRunStatus ?? match.item.status;
          const spoken = formatSpokenSummary(
            match.item.lastError
              ? `${match.item.title} hit an error: ${match.item.lastError}`
              : snippet.length > 0
                ? `${match.item.title} is ${state}. ${snippet}`
                : `${match.item.title} is ${state} with no assistant reply yet.`,
          );
          watchBounded(session.watchedThreadIds, match.item.threadId);
          return yield* finishReadOnly({
            ok: true,
            threadId: match.item.threadId,
            title: match.item.title,
            status: state,
            spoken,
          });
        }

        default:
          return yield* finishReadOnly({
            ok: false,
            error: `Unknown voice bridge tool: ${call.name}`,
          });
      }
    },
  );

  const previewSnapshot: VoiceBridgePort["previewSnapshot"] = Effect.fn(
    "VoiceBridge.previewSnapshot",
  )(function* (activeProjectId = null) {
    yield* requireEnabled();
    return yield* buildSnapshot({ activeProjectId, revision: 0 });
  });

  const streamEvents: VoiceBridgePort["streamEvents"] = (sessionId, ownerSessionId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* requireEnabled();
        const session = yield* requireOwnedSession(sessionId, ownerSessionId);
        const subscription = yield* PubSub.subscribe(session.events);
        yield* requireOwnedSession(sessionId, ownerSessionId);
        return Stream.fromSubscription(subscription).pipe(
          Stream.takeUntil((event) => event.type === "session_closed"),
        );
      }),
    );

  return VoiceBridge.of({
    toolDefinitions: VOICE_BRIDGE_TOOL_DEFINITIONS,
    buildPromptContext: buildBridgePromptContext,
    previewSnapshot,
    openSession,
    executeTool,
    streamEvents,
    closeSession,
  });
});

export const layer = Layer.effect(VoiceBridge, make);
