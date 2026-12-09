import {
  CommandId,
  DesktopApprovalRequestError,
  TurnItemId,
  type DesktopApprovalAnswerInput,
  type NodeId,
  type OrchestrationV2DesktopApprovalStatus,
  type ProviderInstanceId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as Metrics from "../../observability/Metrics.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { decide, normalizeProcessName, type Target } from "./classify.ts";
import * as VanatorStore from "./VanatorStore.ts";

export const DEFAULT_DESKTOP_APPROVAL_TIMEOUT_MS = 120_000;
const MAX_DESKTOP_APPROVAL_TIMEOUT_MS = 600_000;
const DESKTOP_APPROVAL_POLL_INTERVAL_MS = 250;
// The desktop app runs this server on its own executable (ELECTRON_RUN_AS_NODE).
const HOST_APPS: ReadonlyArray<string> = [process.execPath];

export interface AuthorizeForceAsk {
  readonly floorRule: string;
  readonly reason: string;
}

export interface AuthorizeInput {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly providerInstanceId?: ProviderInstanceId | null;
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly target?: Target;
  /** Resolved launch target (executable path or AUMID) shown on the card; never audited. */
  readonly launchIdentity?: string;
  readonly forceAsk?: AuthorizeForceAsk;
  readonly timeoutMs?: number;
}

export interface AuthorizeResult {
  readonly allowed: boolean;
  readonly reason: string;
}

export class PolicyCheckpointError extends Schema.TaggedError<PolicyCheckpointError>()(
  "PolicyCheckpointError",
  {
    operation: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Desktop policy checkpoint operation "${this.operation}" failed.`;
  }
}

export class PolicyCheckpoint extends Context.Service<
  PolicyCheckpoint,
  {
    readonly authorize: (
      input: AuthorizeInput,
    ) => Effect.Effect<AuthorizeResult, PolicyCheckpointError>;
    readonly answer: (
      input: DesktopApprovalAnswerInput,
    ) => Effect.Effect<void, DesktopApprovalRequestError>;
  }
>()("t3/vanator/policy/PolicyCheckpoint") {}

const checkpointError = (operation: string) => (cause: unknown) =>
  new PolicyCheckpointError({ operation, cause });

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** Builds a card summary that never exposes typed or clipboard text (character count only). */
function buildApprovalSummary(
  tool: string,
  args: Record<string, unknown>,
  reason: string,
  launchIdentity: string | undefined,
): string {
  if (launchIdentity !== undefined) return `${reason} Launches: ${launchIdentity}`;
  const mode = nonEmptyString(args.mode)?.toLowerCase();
  const toolName = tool.toLowerCase();
  if (
    (toolName === "type" || (toolName === "clipboard" && mode === "set")) &&
    typeof args.text === "string"
  ) {
    const count = args.text.length;
    return `${reason} (${count} ${count === 1 ? "character" : "characters"})`;
  }
  if (toolName === "multiedit" && Array.isArray(args.locs)) {
    let count = 0;
    for (const entry of args.locs) {
      if (Array.isArray(entry) && typeof entry[2] === "string") {
        count += entry[2].length;
      }
    }
    return `${reason} (${count} ${count === 1 ? "character" : "characters"})`;
  }
  if (toolName === "files_trash" && Array.isArray(args.paths)) {
    const paths = args.paths.filter((entry): entry is string => typeof entry === "string");
    if (paths.length > 0) {
      const shown = paths.slice(0, 3).join(", ");
      const extra = paths.length > 3 ? ` (+${paths.length - 3} more)` : "";
      return `${reason} Paths: ${shown}${extra}`;
    }
  }
  if (toolName === "preview_act") {
    const action = nonEmptyString(args.action);
    if (action !== undefined) return `${reason} Action: ${action}.`;
  }
  const executable = toolName === "app" ? nonEmptyString(args.executable) : undefined;
  return executable === undefined ? reason : `${reason} (${executable})`;
}

const make = Effect.gen(function* () {
  const store = yield* VanatorStore.VanatorStore;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  const answerLock = yield* Semaphore.make(1);

  const authorize: PolicyCheckpoint["Service"]["authorize"] = Effect.fn(
    "PolicyCheckpoint.authorize",
  )(function* (input) {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.thread_id": input.threadId,
      "desktop_approval.tool": input.tool,
    });

    const [level, policy, screenshotConsent] = yield* Effect.all([
      store.getLevel(input.threadId),
      store.getPolicy,
      store.hasConsent(input.threadId, "screenshots"),
    ]).pipe(Effect.mapError(checkpointError("loadPolicy")));

    const rawDecision = decide({
      tool: input.tool,
      args: input.args,
      ...(input.target === undefined ? {} : { target: input.target }),
      level,
      allowlist: policy.allowlist,
      sensitiveApps: policy.sensitiveApps,
      screenshotConsent,
      hostApps: HOST_APPS,
    });
    // A forced ask also replaces a generic ask (no floor rule), so tools outside `decide`'s
    // tables show the caller's reason; a floor rule's stronger reason is never hidden.
    const decision =
      input.forceAsk !== undefined &&
      (rawDecision.kind === "allow" ||
        (rawDecision.kind === "ask" && rawDecision.floorRule === undefined))
        ? {
            ...rawDecision,
            kind: "ask" as const,
            floorRule: input.forceAsk.floorRule,
            reason: input.forceAsk.reason,
          }
        : rawDecision;

    const mode = nonEmptyString(input.args.mode);
    const rawTarget = nonEmptyString(input.target?.processName);
    const targetProcess = rawTarget === undefined ? undefined : normalizeProcessName(rawTarget);

    const audit = (
      approver: VanatorStore.DesktopActionApprover,
      outcome: VanatorStore.DesktopActionOutcome,
    ) =>
      store
        .appendAction({
          threadId: input.threadId,
          providerInstanceId: input.providerInstanceId ?? null,
          tool: input.tool,
          mode: mode ?? null,
          riskClass: decision.class,
          args: input.args,
          targetProcess: targetProcess ?? null,
          decision: decision.kind,
          floorRule: decision.floorRule ?? null,
          approver,
          outcome,
        })
        .pipe(Effect.mapError(checkpointError("appendAction")));

    if (decision.kind === "allow") {
      yield* audit("policy", "allowed");
      yield* Effect.annotateCurrentSpan({ "desktop_approval.status": "allowed" });
      yield* Metrics.increment(Metrics.desktopApprovalRequestsTotal, { status: "allowed" });
      return { allowed: true, reason: decision.reason };
    }

    if (decision.kind === "refuse") {
      yield* audit("policy", "refused");
      yield* Effect.annotateCurrentSpan({ "desktop_approval.status": "refused" });
      yield* Metrics.increment(Metrics.desktopApprovalRequestsTotal, { status: "refused" });
      return { allowed: false, reason: decision.reason };
    }

    // Random, not a counter: a reused id after a restart would inherit an old card's answer.
    const requestId = yield* random.uuidV4().pipe(Effect.mapError(checkpointError("requestId")));
    const turnItemId = TurnItemId.make(
      `turn-item:desktop-approval:${input.threadId}:${input.runId}:${requestId}`,
    );
    const summary = buildApprovalSummary(
      input.tool,
      input.args,
      decision.reason,
      nonEmptyString(input.launchIdentity),
    );

    const record = (approvalStatus: OrchestrationV2DesktopApprovalStatus) =>
      threadManagement
        .dispatch({
          type: "desktop_approval_request.record",
          commandId: CommandId.make(`desktop-approval:${turnItemId}:${approvalStatus}`),
          threadId: input.threadId,
          runId: input.runId,
          nodeId: input.nodeId,
          turnItemId,
          tool: input.tool,
          ...(mode === undefined ? {} : { mode }),
          summary,
          ...(targetProcess === undefined ? {} : { targetProcess }),
          ...(decision.floorRule === undefined ? {} : { floorRule: decision.floorRule }),
          level,
          approvalStatus,
        })
        .pipe(Effect.mapError(checkpointError("recordCard")));

    const closeCard = (approvalStatus: "timed_out" | "cancelled") =>
      record(approvalStatus).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not close a desktop approval card", {
            approvalStatus,
            error: error.message,
          }),
        ),
      );

    const timeoutMs = Math.min(
      Math.max(1, input.timeoutMs ?? DEFAULT_DESKTOP_APPROVAL_TIMEOUT_MS),
      MAX_DESKTOP_APPROVAL_TIMEOUT_MS,
    );

    const answered = yield* Effect.acquireUseRelease(
      record("pending"),
      () =>
        Effect.gen(function* () {
          while (true) {
            const projection = yield* threadManagement
              .getThreadRecords(input.threadId, ["runs", "turnItems"], {
                turnItemTypes: ["desktop_approval_request"],
                messageRoles: [],
              })
              .pipe(Effect.mapError(checkpointError("readCard")));
            const item = projection.turnItems.find((candidate) => candidate.id === turnItemId);
            const current = projection.runs.find((candidate) => candidate.id === input.runId);
            if (item?.type === "desktop_approval_request" && item.approvalStatus !== "pending") {
              return { kind: "resolved" as const, status: item.approvalStatus };
            }
            if (
              current === undefined ||
              ThreadManagementService.isTerminalRunStatus(current.status) ||
              current.rootNodeId !== input.nodeId
            ) {
              yield* record("cancelled");
              return { kind: "cancelled" as const };
            }
            yield* Effect.sleep(Duration.millis(DESKTOP_APPROVAL_POLL_INTERVAL_MS));
          }
        }).pipe(Effect.timeoutOption(Duration.millis(timeoutMs))),
      (_, exit) => {
        if (Exit.isSuccess(exit) && Option.isSome(exit.value)) {
          return Effect.void;
        }
        if (Exit.isSuccess(exit) && Option.isNone(exit.value)) {
          return closeCard("timed_out");
        }
        // Interrupted or failed: the caller gets no answer, so audit the decline here.
        return closeCard("cancelled").pipe(
          Effect.andThen(
            audit("none", "declined").pipe(
              Effect.catch((error) =>
                Effect.logWarning("Could not audit an unfinished desktop approval", {
                  interrupted: Exit.hasInterrupts(exit),
                  error: error.message,
                }),
              ),
            ),
          ),
        );
      },
    );

    const status: Exclude<OrchestrationV2DesktopApprovalStatus, "pending"> = Option.isSome(answered)
      ? answered.value.kind === "resolved"
        ? answered.value.status
        : "cancelled"
      : yield* threadManagement
          .getThreadRecords(input.threadId, ["turnItems"], {
            turnItemTypes: ["desktop_approval_request"],
            messageRoles: [],
          })
          .pipe(
            Effect.map((records) => {
              const item = records.turnItems.find((candidate) => candidate.id === turnItemId);
              return item?.type === "desktop_approval_request" &&
                (item.approvalStatus === "approved" || item.approvalStatus === "declined")
                ? item.approvalStatus
                : ("timed_out" as const);
            }),
            Effect.orElseSucceed(() => "timed_out" as const),
          );

    yield* Effect.annotateCurrentSpan({ "desktop_approval.status": status });
    yield* Metrics.increment(Metrics.desktopApprovalRequestsTotal, { status });

    switch (status) {
      case "approved":
        yield* audit("user", "approved");
        return { allowed: true, reason: "Approved by user." };
      case "declined":
        yield* audit("user", "declined");
        return { allowed: false, reason: "Declined by user." };
      case "timed_out":
        yield* audit("timeout", "timed_out");
        return { allowed: false, reason: "Desktop approval request timed out." };
      case "cancelled":
        yield* audit("none", "declined");
        return { allowed: false, reason: "Desktop approval request was cancelled." };
    }
  });

  const answer: PolicyCheckpoint["Service"]["answer"] = Effect.fn("PolicyCheckpoint.answer")(
    function* (input) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.thread_id": input.threadId,
        "desktop_approval.answer": input.answer,
      });
      const records = yield* threadManagement
        .getThreadRecords(input.threadId, ["runs", "turnItems"], {
          turnItemTypes: ["desktop_approval_request"],
          messageRoles: [],
        })
        .pipe(
          Effect.mapError(
            (cause) => new DesktopApprovalRequestError({ reason: "load_failed", cause }),
          ),
        );
      const item = records.turnItems.find((candidate) => candidate.id === input.turnItemId);
      if (
        item?.type !== "desktop_approval_request" ||
        item.runId === null ||
        item.nodeId === null
      ) {
        return yield* new DesktopApprovalRequestError({ reason: "not_found" });
      }
      if (item.approvalStatus !== "pending") {
        return yield* new DesktopApprovalRequestError({ reason: "already_answered" });
      }
      const run = records.runs.find((candidate) => candidate.id === item.runId);
      if (run === undefined || ThreadManagementService.isTerminalRunStatus(run.status)) {
        return yield* new DesktopApprovalRequestError({ reason: "agent_stopped" });
      }
      const approvalStatus = input.answer === "approve" ? "approved" : "declined";
      yield* threadManagement
        .dispatch({
          type: "desktop_approval_request.record",
          commandId: CommandId.make(`desktop-approval:${item.id}:${approvalStatus}`),
          threadId: input.threadId,
          runId: item.runId,
          nodeId: item.nodeId,
          turnItemId: item.id,
          tool: item.tool,
          ...(item.mode === undefined ? {} : { mode: item.mode }),
          summary: item.summary,
          ...(item.targetProcess === undefined ? {} : { targetProcess: item.targetProcess }),
          ...(item.floorRule === undefined ? {} : { floorRule: item.floorRule }),
          level: item.level,
          approvalStatus,
        })
        .pipe(
          Effect.mapError(
            (cause) => new DesktopApprovalRequestError({ reason: "record_failed", cause }),
          ),
        );
      const recorded = yield* threadManagement
        .getThreadRecords(input.threadId, ["turnItems"], {
          turnItemTypes: ["desktop_approval_request"],
          messageRoles: [],
        })
        .pipe(
          Effect.mapError(
            (cause) => new DesktopApprovalRequestError({ reason: "record_failed", cause }),
          ),
        );
      const card = recorded.turnItems.find((candidate) => candidate.id === item.id);
      if (card?.type === "desktop_approval_request" && card.approvalStatus !== approvalStatus) {
        return yield* new DesktopApprovalRequestError({ reason: "agent_stopped" });
      }
    },
    answerLock.withPermits(1),
  );

  return PolicyCheckpoint.of({ authorize, answer });
});

export const layer = Layer.effect(PolicyCheckpoint, make);
