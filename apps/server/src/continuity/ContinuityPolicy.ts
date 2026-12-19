import type {
  ContinuityContract,
  ContinuityDestination,
  ContinuityOwnerKind,
  ContinuityPrimaryCause,
  ContinuityReasonCode,
  ContinuityWorkspaceInfo,
  OrchestrationV2ThreadShell,
  RunId,
  RuntimeMode,
  ThreadContinuityConfig,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export const CONTINUITY_POLICY_VERSION = "v1";

/** Only Codex threads guarantee native sandbox confinement without an agentProfileId. */
function isProviderPilotSupported(
  driver: string | null,
  runtimeMode: RuntimeMode,
  allowedAction: ContinuityContract["allowedAction"] | null,
): boolean {
  if (driver === null) return false;
  if (driver === "devReplay") return true;
  // Claude only enables native sandbox when an agentProfileId is attached; exclude it from Pilot.
  if (driver !== "codex") return false;
  if (runtimeMode === "full-access") return false;
  if (allowedAction === "verify_only") {
    return runtimeMode === "approval-required";
  }
  return true;
}

export function normalizeScopePath(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.includes("\0")) return null;
  let normalized = trimmed.replaceAll("\\", "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  while (normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  if (normalized.length === 0 || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    return null;
  }
  const segments = normalized.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === ".." || segment === ".")) {
    return null;
  }
  return normalized;
}

export function isPathWithinAllowedPaths(
  filePath: string,
  allowedPaths: ReadonlyArray<string>,
): boolean {
  const normFile = normalizeScopePath(filePath);
  if (normFile === null) return false;
  for (const rawAllowed of allowedPaths) {
    const normAllowed = normalizeScopePath(rawAllowed);
    if (normAllowed === null) continue;
    if (normFile === normAllowed || normFile.startsWith(`${normAllowed}/`)) {
      return true;
    }
  }
  return false;
}

/** Matches verbatim paths emitted by Git without trimming or rewriting backslashes. */
export function isGitPathWithinAllowedPaths(
  gitPath: string,
  allowedPaths: ReadonlyArray<string>,
): boolean {
  if (
    gitPath.length === 0 ||
    gitPath.includes("\0") ||
    gitPath.startsWith("/") ||
    /^[A-Za-z]:/.test(gitPath)
  ) {
    return false;
  }
  const segments = gitPath.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    return false;
  }
  for (const rawAllowed of allowedPaths) {
    const normAllowed = normalizeScopePath(rawAllowed);
    if (normAllowed === null) continue;
    if (gitPath === normAllowed || gitPath.startsWith(`${normAllowed}/`)) {
      return true;
    }
  }
  return false;
}

const HIGH_RISK_EXTERNAL_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(deploy|publicar|subir|release|roll\s*out)\b.{0,40}\b(prod|produ[cç][aã]o|production|live|app\s*store|play\s*store)\b/i,
  /\b(prod|produ[cç][aã]o|production|live)\b.{0,40}\b(deploy|publicar|subir|release|migra[cç][aã]o|migration)\b/i,
  /\b(git\s+push|force[- ]push|push\s+to\s+(main|master|origin)|merge\s+(this|the|o|a)?\s*(pr|pull\s*request|branch))\b/i,
  /\b(delet(?:e|ing)|dropp?(?:ing)?|truncat(?:e|ing)|wip(?:e|ing)|apagar|deletar|remover)\b.{0,30}\b(database|db|prod|produ[cç][aã]o|bucket|volume|branch|dados)\b/i,
  /\b(secret|token|api[_\s-]?key|password|senha|credencial|credential|sudo|pairing\s*code)\b/i,
  /\b(purchase|billing|charge|spend|gasto|comprar|pagar|fatura|credit\s*card)\b/i,
  /\b(send\s+(an?\s+)?email|post\s+to\s+slack|tweet|enviar\s+(um\s+)?e-?mail|postar|publicar\s+no)\b/i,
];

const FREE_TEXT_QUESTION_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(posso|devo|quer\s+que\s+eu|gostaria\s+que\s+eu|confirma|autoriza|aprova|prefere)\b/i,
  /\b(should\s+i|shall\s+i|may\s+i|can\s+i\s+proceed|would\s+you\s+like\s+me\s+to|do\s+you\s+want\s+me\s+to|please\s+confirm|which\s+option|please\s+choose|awaiting\s+your\s+(approval|confirmation|input|decision))\b/i,
];

const FREE_TEXT_DECISION_PATTERNS: ReadonlyArray<RegExp> = [
  /\bneed(s)?\s+((a|your|human|user|explicit)\s+)?(decision|choice|answer|input|approval|permission|confirmation|sign[- ]?off|feedback|guidance|clarification)\b/i,
  /\bneed(s)?\s+you\s+to\s+(pick|choose|decide|confirm|approve|review|authorize|clarify|tell|specify|select)\b/i,
  /\b(choose|decide|pick|select)\s+(between|one|whether|which|an?\s+option|[a-z0-9]+\s+or\s+[a-z0-9]+)\b/i,
  /\boption\s+(a|1)\s+or\s+(option\s+)?(b|2)\b/i,
  /\blet\s+me\s+know\s+(which|how|if|whether|before|what)\b/i,
  /\b(wait(?:ing)?|await(?:ing)?)\s+((for|on)\s+)?(you|your)\b/i,
  /\bbefore\s+i\s+(proceed|continue|run|apply|deploy|push|merge|delete|remove|publish)\b/i,
  /\b(tell|advise)\s+me\s+(which|how|if|whether)\b/i,
  /\bconfirm\s+(whether|if|before|that\s+you\s+want)\b/i,
  /\bprecis[oa]\s+(que\s+voc[eê]|de\s+(uma\s+|sua\s+)?(decis[aã]o|escolha|resposta|aprova[cç][aã]o|permiss[aã]o|confirma[cç][aã]o|orienta[cç][aã]o|defini[cç][aã]o))\b/i,
  /\b(escolh[ae]|decid[ae])\s+(entre|qual|uma|se)\b/i,
  /\bop[cç][aã]o\s+(a|1)\s+ou\s+(op[cç][aã]o\s+)?(b|2)\b/i,
  /\bme\s+(avise|diga|informe|confirme)\s+(qual|como|se|antes)\b/i,
  /\b(aguard(?:o|ando)|esper(?:o|ando))\s+(voc[eê]|sua|seu|por\s+voc[eê]|confirma[cç][aã]o|aprova[cç][aã]o|decis[aã]o|resposta)\b/i,
  /\bantes\s+de\s+(eu\s+)?(prosseguir|continuar|rodar|aplicar|publicar|subir|apagar|remover)\b/i,
];

/**
 * Defensive veto-only detector for unformalized questions or high-risk external requests
 * in assistant free text. Returning false NEVER grants permission to continue.
 */
export function detectFreeTextHumanGate(assistantText: string | null | undefined): boolean {
  if (!assistantText) return false;
  const tail = assistantText.trim().slice(-16_000);
  if (tail.length === 0) return false;

  const prose = tail.replace(/```[\s\S]*?```/g, "\n").replace(/`[^`\n]*`/g, " ");
  if (FREE_TEXT_DECISION_PATTERNS.some((pattern) => pattern.test(prose))) {
    return true;
  }

  const proseNoUrls = prose.replace(/https?:\/\/\S+/gi, " ");
  const hasQuestionMark = /(?:^|[\s(])[^?\s][^\n?]*\?(?=\s|$|[)"'\]])/m.test(proseNoUrls);
  if (HIGH_RISK_EXTERNAL_PATTERNS.some((pattern) => pattern.test(prose))) {
    // Require a request/permission cue when matching risk words outside a question.
    if (hasQuestionMark || FREE_TEXT_QUESTION_PATTERNS.some((pattern) => pattern.test(prose))) {
      return true;
    }
    if (
      /\b(need(s)?\s+(your\s+)?(approval|permission|confirmation)|precis[oa]\s+de\s+(sua\s+)?(aprova[cç][aã]o|permiss[aã]o|confirma[cç][aã]o))\b/i.test(
        prose,
      )
    ) {
      return true;
    }
  }

  if (hasQuestionMark) return true;
  const lastLines = proseNoUrls
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-4)
    .join(" ");
  if (lastLines.endsWith("?")) return true;
  return FREE_TEXT_QUESTION_PATTERNS.some((pattern) => pattern.test(lastLines));
}

export interface ContinuityEvaluationInput {
  readonly shell: Pick<
    OrchestrationV2ThreadShell,
    | "id"
    | "status"
    | "archivedAt"
    | "deletedAt"
    | "settledOverride"
    | "snoozedUntil"
    | "hasActionableProposedPlan"
    | "runtimeMode"
    | "interactionMode"
    | "pendingRuntimeRequest"
    | "pendingGuestMessageCount"
    | "blockedOnThreadWait"
    | "pendingBackgroundTasks"
    | "runningSubagentCount"
    | "workflowRun"
    | "pullRequests"
    | "limitRecovery"
    | "goal"
    | "lastErrorClass"
    | "latestRunId"
    | "latestRunStopRequested"
    | "activeRunId"
    | "activityRunStatus"
    | "providerInstanceId"
  >;
  readonly latestRunStatus: string | null;
  readonly hasQueuedRun: boolean;
  readonly hasPendingSecretRequest: boolean;
  readonly hasPendingMcpApproval: boolean;
  readonly hasPausedStretchBudget: boolean;
  readonly stopRequestedOnLatestRun: boolean;
  readonly repeatLoopDetected: boolean;
  readonly assistantText: string | null;
  readonly providerDriver: string | null;
  readonly contract: ContinuityContract | null;
  readonly workspace: ContinuityWorkspaceInfo | null;
  readonly config: ThreadContinuityConfig;
  readonly activePilotCount: number;
  readonly connected: boolean;
  readonly stateComplete: boolean;
  readonly hasUncertainPriorDecision: boolean;
  readonly nowMs: number;
  readonly estimatedContractCostUsd?: number | null;
  readonly hasOutOfScopeDirtyPaths?: boolean;
  readonly workspaceCapped?: boolean;
  readonly hasEscapingSymlink?: boolean;
}

export interface ContinuityEvaluationOutput {
  readonly destination: ContinuityDestination;
  readonly primaryCause: ContinuityPrimaryCause;
  readonly primaryReason: ContinuityReasonCode;
  readonly secondaryReasons: ReadonlyArray<ContinuityReasonCode>;
  readonly ownerKind: ContinuityOwnerKind;
  readonly explanation: string;
  readonly nextStepLabel: string | null;
  readonly canAutoAdmitInPilot: boolean;
  readonly pilotBlockReason: ContinuityReasonCode | null;
  readonly providerPilotSupported: boolean;
}

const MANUAL_STOP_RUN_STATUSES = new Set(["interrupted", "cancelled", "rolled_back"]);

const ACTIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);

function isExpired(iso: string | null | undefined, nowMs: number): boolean {
  if (!iso) return false;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) && parsed <= nowMs;
}

function isFuture(iso: string | null | undefined, nowMs: number): boolean {
  if (!iso) return false;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) && parsed > nowMs;
}

function pushUnique(target: Array<ContinuityReasonCode>, code: ContinuityReasonCode): void {
  if (!target.includes(code)) target.push(code);
}

/**
 * Pure, fail-closed continuity classifier mirroring the precedence in especificacao.md.
 * Classification alone never authorizes work; admission revalidates atomically on the server.
 */
export function evaluateThreadContinuity(
  input: ContinuityEvaluationInput,
): ContinuityEvaluationOutput {
  const { shell, contract, workspace, config, nowMs } = input;
  const providerPilotSupported = isProviderPilotSupported(
    input.providerDriver,
    shell.runtimeMode,
    contract?.allowedAction ?? null,
  );
  const secondaryReasons: Array<ContinuityReasonCode> = [];

  const snoozed =
    shell.snoozedUntil != null &&
    (typeof shell.snoozedUntil === "string"
      ? isFuture(shell.snoozedUntil, nowMs)
      : DateTime.toEpochMillis(shell.snoozedUntil) > nowMs);
  const hasStop =
    input.stopRequestedOnLatestRun ||
    shell.latestRunStopRequested === true ||
    (input.latestRunStatus !== null && MANUAL_STOP_RUN_STATUSES.has(input.latestRunStatus)) ||
    shell.goal?.status === "paused";
  const pendingApproval =
    shell.pendingRuntimeRequest !== null &&
    shell.pendingRuntimeRequest.kind !== "user_input" &&
    shell.pendingRuntimeRequest.kind !== "auth_refresh";
  const pendingUserInput =
    shell.pendingRuntimeRequest?.kind === "user_input" || (shell.pendingGuestMessageCount ?? 0) > 0;
  const pendingPlanReview = shell.hasActionableProposedPlan && shell.interactionMode === "plan";
  const hasFreeTextGate = detectFreeTextHumanGate(input.assistantText);
  const hasWatchedPr = (shell.pullRequests ?? []).some(
    (pr) => pr.watch !== undefined && pr.watch !== null,
  );
  const hasArmedLimitRecovery =
    shell.limitRecovery?.autoResume === true &&
    shell.limitRecovery.runId === shell.latestRunId &&
    (shell.status === "failed" || shell.lastErrorClass === "usage_limit");
  const hasActiveNativeGoal = shell.goal?.status === "active";
  const hasRunningSubagents = (shell.runningSubagentCount ?? 0) > 0;
  const hasBackgroundTasks = (shell.pendingBackgroundTasks ?? []).length > 0;
  const hasWorkflowOwner = shell.workflowRun !== undefined;
  const hasBlockedThreadWait = shell.blockedOnThreadWait === true;
  const isActivelyRunning =
    shell.activeRunId !== null ||
    (shell.activityRunStatus != null && ACTIVE_RUN_STATUSES.has(shell.activityRunStatus)) ||
    (input.latestRunStatus !== null && ACTIVE_RUN_STATUSES.has(input.latestRunStatus));
  const environmentSlotBusy = input.activePilotCount >= config.maxConcurrentPerEnvironment;
  const effectiveMaxAttempts =
    contract === null
      ? config.maxAutoResumesPerObjective
      : Math.min(contract.maxAutoResumes, config.maxAutoResumesPerObjective);
  const baseChanged =
    contract !== null &&
    workspace !== null &&
    (contract.baseHeadSha === null ||
      workspace.headSha === null ||
      contract.baseStatusDigest === null ||
      workspace.statusDigest === null ||
      contract.baseHeadSha !== workspace.headSha ||
      contract.baseStatusDigest !== workspace.statusDigest);
  const costCapConfigured =
    contract !== null &&
    (contract.maxCostUsd !== null || config.maxCostUsdPerObjective !== null);
  const spendUnverified = costCapConfigured && input.estimatedContractCostUsd === null;
  const costCapExhausted =
    contract !== null &&
    input.estimatedContractCostUsd != null &&
    ((contract.maxCostUsd !== null && input.estimatedContractCostUsd >= contract.maxCostUsd) ||
      (config.maxCostUsdPerObjective !== null &&
        input.estimatedContractCostUsd >= config.maxCostUsdPerObjective));

  // Collect secondary vetoes so conflicts remain visible even when another rule wins first.
  if (hasStop) pushUnique(secondaryReasons, "manual_stop");
  if (pendingApproval) pushUnique(secondaryReasons, "pending_approval");
  if (pendingUserInput) pushUnique(secondaryReasons, "pending_user_input");
  if (input.hasPendingSecretRequest) pushUnique(secondaryReasons, "pending_secret");
  if (input.hasPendingMcpApproval) pushUnique(secondaryReasons, "pending_mcp_approval");
  if (pendingPlanReview) pushUnique(secondaryReasons, "pending_plan_review");
  if (hasFreeTextGate) pushUnique(secondaryReasons, "free_text_question_or_external");
  if (input.repeatLoopDetected) pushUnique(secondaryReasons, "repeat_loop_detected");
  if (workspace !== null && workspace.sharedWithThreadIds.length > 0) {
    pushUnique(secondaryReasons, "shared_or_unisolated_checkout");
  }
  if (baseChanged) pushUnique(secondaryReasons, "base_changed");
  if (input.hasPausedStretchBudget || costCapExhausted) {
    pushUnique(secondaryReasons, "budget_or_time_exhausted");
  }
  if (contract?.status === "revoked") pushUnique(secondaryReasons, "contract_revoked");
  if (contract?.status === "paused") pushUnique(secondaryReasons, "contract_paused");
  if (snoozed) pushUnique(secondaryReasons, "snoozed");
  if (input.hasQueuedRun) pushUnique(secondaryReasons, "queued_turn_present");
  if (!providerPilotSupported) pushUnique(secondaryReasons, "provider_unsupported_for_pilot");

  const finish = (
    result: Omit<
      ContinuityEvaluationOutput,
      "secondaryReasons" | "providerPilotSupported" | "canAutoAdmitInPilot" | "pilotBlockReason"
    > & {
      readonly canAutoAdmitInPilot?: boolean;
      readonly pilotBlockReason?: ContinuityReasonCode | null;
    },
  ): ContinuityEvaluationOutput => ({
    ...result,
    secondaryReasons: secondaryReasons.filter((reason) => reason !== result.primaryReason),
    providerPilotSupported,
    canAutoAdmitInPilot: result.canAutoAdmitInPilot ?? false,
    pilotBlockReason: result.pilotBlockReason ?? null,
  });

  const nextStepLabel = contract?.nextStep ?? null;

  // 1. Incomplete or uncertain prior state fails closed into waiting.
  if (!input.stateComplete || input.hasUncertainPriorDecision || spendUnverified) {
    return finish({
      destination: "waiting",
      primaryCause: "indeterminate",
      primaryReason: "incomplete_state",
      ownerKind: "none",
      explanation: input.hasUncertainPriorDecision
        ? "A prior continuity dispatch has an uncertain outcome. Reconcile before taking action."
        : spendUnverified
          ? "Continuity cost usage could not be verified. Reconcile before resuming."
          : "State coverage is incomplete. Reconcile source data before resuming.",
      nextStepLabel,
    });
  }

  // 2. Archived, deleted, or explicitly settled threads remain closed.
  if (
    shell.archivedAt !== null ||
    shell.deletedAt !== null ||
    shell.settledOverride === "settled"
  ) {
    return finish({
      destination: "closed",
      primaryCause: "intentional_stop_or_complete",
      primaryReason: "archived_or_settled",
      ownerKind: "none",
      explanation: "Thread is archived or settled.",
      nextStepLabel: null,
    });
  }

  // 3. Formal human gates always surface in Needs You, even if another wait exists.
  if (pendingApproval) {
    return finish({
      destination: "needs_you",
      primaryCause: "human_decision",
      primaryReason: "pending_approval",
      ownerKind: "human",
      explanation: "A formal runtime approval is pending at the source thread.",
      nextStepLabel,
    });
  }
  if (input.hasPendingSecretRequest) {
    return finish({
      destination: "needs_you",
      primaryCause: "human_decision",
      primaryReason: "pending_secret",
      ownerKind: "human",
      explanation: "A secret request is waiting for direct user entry.",
      nextStepLabel,
    });
  }
  if (input.hasPendingMcpApproval) {
    return finish({
      destination: "needs_you",
      primaryCause: "human_decision",
      primaryReason: "pending_mcp_approval",
      ownerKind: "human",
      explanation: "An MCP governance approval card requires a decision.",
      nextStepLabel,
    });
  }
  if (pendingUserInput) {
    return finish({
      destination: "needs_you",
      primaryCause: "human_decision",
      primaryReason: "pending_user_input",
      ownerKind: "human",
      explanation: "A structured question or guest message awaits your response.",
      nextStepLabel,
    });
  }
  if (pendingPlanReview) {
    return finish({
      destination: "needs_you",
      primaryCause: "human_decision",
      primaryReason: "pending_plan_review",
      ownerKind: "human",
      explanation: "A proposed plan awaits your review before execution.",
      nextStepLabel,
    });
  }

  // 4. Manual Stop / cancellation / paused goal is preserved as an intentional stop.
  if (hasStop) {
    return finish({
      destination: "waiting",
      primaryCause: "intentional_stop_or_complete",
      primaryReason: "manual_stop",
      ownerKind: "human",
      explanation: "Manual stop or paused state is preserved. Only human action may reopen it.",
      nextStepLabel,
    });
  }

  // 5. Verified completion closes without dispatching another turn.
  if (shell.goal?.status === "complete" || contract?.status === "completed") {
    return finish({
      destination: "closed",
      primaryCause: "intentional_stop_or_complete",
      primaryReason: "completed_verified",
      ownerKind: "none",
      explanation: "Objective is marked complete.",
      nextStepLabel: null,
    });
  }

  // 6. Offline environment blocks evaluation/dispatch.
  if (!input.connected) {
    return finish({
      destination: "waiting",
      primaryCause: "technical_failure",
      primaryReason: "offline_environment",
      ownerKind: "none",
      explanation: "Environment is offline. Reconnect before evaluating continuity.",
      nextStepLabel,
    });
  }

  // 7. Snooze holds the thread until its deadline.
  if (snoozed) {
    return finish({
      destination: "waiting",
      primaryCause: "legitimate_wait",
      primaryReason: "snoozed",
      ownerKind: "none",
      explanation: "Thread is snoozed until its wake time.",
      nextStepLabel,
    });
  }

  // 8. Active execution and queued turns stay untouched.
  if (isActivelyRunning) {
    return finish({
      destination: "running",
      primaryCause: "legitimate_wait",
      primaryReason: "already_running",
      ownerKind:
        contract !== null && workspace?.leaseHeldByThreadId === shell.id
          ? "continuity_pilot"
          : hasActiveNativeGoal
            ? "provider_goal"
            : hasWorkflowOwner
              ? "workflow"
              : "none",
      explanation: "A run is already executing. No additional turn will be created.",
      nextStepLabel,
    });
  }
  if (input.hasQueuedRun) {
    return finish({
      destination: "waiting",
      primaryCause: "legitimate_wait",
      primaryReason: "queued_turn_present",
      ownerKind: "none",
      explanation: "A queued turn already exists. Existing intent is preserved.",
      nextStepLabel,
    });
  }

  // 9. Preserve native owners to prevent duplicate turns.
  if (hasArmedLimitRecovery) {
    return finish({
      destination: "waiting",
      primaryCause: "technical_failure",
      primaryReason: "native_owner_active",
      ownerKind: "usage_limit_recovery",
      explanation: "Native usage-limit recovery already owns this thread.",
      nextStepLabel,
    });
  }
  if (hasActiveNativeGoal) {
    return finish({
      destination: "waiting",
      primaryCause: "legitimate_wait",
      primaryReason: "native_owner_active",
      ownerKind: "provider_goal",
      explanation: "An active provider /goal already manages continuity.",
      nextStepLabel,
    });
  }
  if (hasWorkflowOwner) {
    return finish({
      destination: "waiting",
      primaryCause: "legitimate_wait",
      primaryReason: "native_owner_active",
      ownerKind: "workflow",
      explanation: "A workflow run owns the next transition for this thread.",
      nextStepLabel,
    });
  }
  if (hasBlockedThreadWait) {
    return finish({
      destination: "waiting",
      primaryCause: "legitimate_wait",
      primaryReason: "native_owner_active",
      ownerKind: "remote_wait",
      explanation: "Thread is waiting on another thread or remote dependency.",
      nextStepLabel,
    });
  }
  if (hasRunningSubagents) {
    return finish({
      destination: "waiting",
      primaryCause: "legitimate_wait",
      primaryReason: "native_owner_active",
      ownerKind: "subagent_delegation",
      explanation: "Delegated subagents are still running and will report back.",
      nextStepLabel,
    });
  }
  if (hasBackgroundTasks) {
    return finish({
      destination: "waiting",
      primaryCause: "legitimate_wait",
      primaryReason: "native_owner_active",
      ownerKind: "background_task",
      explanation: "Pending background tasks own the next wake event.",
      nextStepLabel,
    });
  }
  if (hasWatchedPr) {
    return finish({
      destination: "waiting",
      primaryCause: "legitimate_wait",
      primaryReason: "native_owner_active",
      ownerKind: "pull_request_watch",
      explanation: "Pull request watch already tracks CI and review updates.",
      nextStepLabel,
    });
  }

  // 10. Unrecovered failure, paused stretch budget, or budget-limited/blocked goal.
  if (input.hasPausedStretchBudget || shell.goal?.status === "budget_limited" || costCapExhausted) {
    return finish({
      destination: "needs_you",
      primaryCause: "technical_failure",
      primaryReason: "budget_or_time_exhausted",
      ownerKind: "human",
      explanation: "Budget or time cap was reached. No automatic run will start.",
      nextStepLabel,
    });
  }
  if (
    shell.status === "failed" ||
    input.latestRunStatus === "failed" ||
    shell.lastErrorClass === "usage_limit" ||
    shell.goal?.status === "usage_limited" ||
    shell.goal?.status === "blocked"
  ) {
    return finish({
      destination: "needs_you",
      primaryCause: "technical_failure",
      primaryReason: "incomplete_state",
      ownerKind: "human",
      explanation:
        shell.lastErrorClass === "usage_limit" || shell.goal?.status === "usage_limited"
          ? "Usage limit reached without automatic recovery armed."
          : "Latest run failed or the goal is blocked. Review the failure before resuming.",
      nextStepLabel,
    });
  }

  // 11. Free-text question or external risk vetoes resumption even without a formal ticket.
  if (hasFreeTextGate) {
    return finish({
      destination: "needs_you",
      primaryCause: "human_decision",
      primaryReason: "free_text_question_or_external",
      ownerKind: "human",
      explanation:
        "The latest assistant message asks a question or mentions an external/high-risk action.",
      nextStepLabel,
    });
  }

  // 11b. Threads with no prior run cannot use the orchestrator continuation guard.
  if (shell.latestRunId === null && input.latestRunStatus === null) {
    return finish({
      destination: "waiting",
      primaryCause: "indeterminate",
      primaryReason: "incomplete_state",
      ownerKind: "none",
      explanation: "Thread has no completed run to resume.",
      nextStepLabel,
    });
  }

  // 12. Missing, revoked, paused, or expired contract blocks automatic resumption.
  if (contract === null) {
    return finish({
      destination: "waiting",
      primaryCause: "indeterminate",
      primaryReason: "missing_contract",
      ownerKind: "none",
      explanation:
        "No continuity contract is defined. Free-text promises never authorize resumption.",
      nextStepLabel: null,
    });
  }
  if (contract.status === "revoked" || isExpired(contract.expiresAt, nowMs)) {
    return finish({
      destination: "waiting",
      primaryCause: "intentional_stop_or_complete",
      primaryReason: "contract_revoked",
      ownerKind: "human",
      explanation:
        contract.status === "revoked"
          ? "Continuity contract was revoked. Create a new revision to re-enable."
          : "Continuity contract expired. Renew completion criteria before resuming.",
      nextStepLabel,
    });
  }
  if (contract.status === "paused") {
    return finish({
      destination: "waiting",
      primaryCause: "intentional_stop_or_complete",
      primaryReason: "contract_paused",
      ownerKind: "human",
      explanation: "Continuity contract is paused.",
      nextStepLabel,
    });
  }

  // 13. Repeat failure loop stops retries until human diagnosis.
  if (input.repeatLoopDetected) {
    return finish({
      destination: "needs_you",
      primaryCause: "repetition_or_collision",
      primaryReason: "repeat_loop_detected",
      ownerKind: "human",
      explanation: "Repeated identical tool-call loop detected. Pause retries and diagnose.",
      nextStepLabel,
    });
  }

  // 14. Attempt budget persists across runIds until human updates the contract revision.
  if (contract.attemptsUsed >= effectiveMaxAttempts) {
    return finish({
      destination: "needs_you",
      primaryCause: "repetition_or_collision",
      primaryReason: "attempt_limit_reached",
      ownerKind: "human",
      explanation: `Automatic resume limit reached (${contract.attemptsUsed}/${effectiveMaxAttempts}).`,
      nextStepLabel,
    });
  }

  // 15. Workspace isolation, lease ownership, and base drift checks (fail closed on missing facts).
  if (workspace === null || workspace.canonicalRoot === null) {
    return finish({
      destination: "needs_you",
      primaryCause: "indeterminate",
      primaryReason: "incomplete_state",
      ownerKind: "human",
      explanation: "Checkout canonical root could not be verified.",
      nextStepLabel,
    });
  }
  if (
    workspace.sharedWithThreadIds.length > 0 ||
    (workspace.leaseHeldByThreadId !== null && workspace.leaseHeldByThreadId !== shell.id)
  ) {
    return finish({
      destination: "needs_you",
      primaryCause: "repetition_or_collision",
      primaryReason: "shared_or_unisolated_checkout",
      ownerKind: "human",
      explanation: "Another thread shares or holds a lease on the same canonical checkout.",
      nextStepLabel,
    });
  }
  if (
    (contract.allowedAction === "edit_and_verify" || contract.requireIsolatedWorktree) &&
    !workspace.isIsolatedWorktree
  ) {
    return finish({
      destination: "needs_you",
      primaryCause: "repetition_or_collision",
      primaryReason: "shared_or_unisolated_checkout",
      ownerKind: "human",
      explanation: "This contract requires an isolated Git worktree.",
      nextStepLabel,
    });
  }
  if (input.workspaceCapped === true) {
    return finish({
      destination: "needs_you",
      primaryCause: "indeterminate",
      primaryReason: "incomplete_state",
      ownerKind: "human",
      explanation: "Working tree exceeds the 256-file continuity scope verification limit.",
      nextStepLabel,
    });
  }
  if (input.hasEscapingSymlink === true) {
    return finish({
      destination: "needs_you",
      primaryCause: "human_decision",
      primaryReason: "write_not_authorized",
      ownerKind: "human",
      explanation: "Working tree contains a symlink targeting a path outside the worktree.",
      nextStepLabel,
    });
  }
  if (baseChanged) {
    return finish({
      destination: "needs_you",
      primaryCause: "human_decision",
      primaryReason: "base_changed",
      ownerKind: "human",
      explanation: "Checkout HEAD or working-tree state changed since the contract was saved.",
      nextStepLabel,
    });
  }
  if (
    contract.allowedAction === "edit_and_verify" &&
    contract.allowedPaths.length > 0 &&
    input.hasOutOfScopeDirtyPaths === true
  ) {
    return finish({
      destination: "needs_you",
      primaryCause: "human_decision",
      primaryReason: "write_not_authorized",
      ownerKind: "human",
      explanation: "Working tree contains changes outside the contract's allowed paths.",
      nextStepLabel,
    });
  }

  // Eligible! Compute whether Pilot auto-admission is allowed right now.
  let pilotBlockReason: ContinuityReasonCode | null = null;
  if (config.mode !== "pilot") {
    pilotBlockReason = "pilot_paused";
  } else if (config.paused) {
    pilotBlockReason = "pilot_paused";
  } else if (config.maxCostUsdPerObjective === null) {
    pilotBlockReason = "cost_cap_required";
  } else if (!providerPilotSupported) {
    pilotBlockReason = "provider_unsupported_for_pilot";
  } else if (contract.allowedAction === "edit_and_verify" && !config.allowIsolatedWorktreeEdits) {
    pilotBlockReason = "write_not_authorized";
  } else if (environmentSlotBusy) {
    pilotBlockReason = "environment_slot_busy";
  }

  return finish({
    destination: "can_resume",
    primaryCause: "premature_return",
    primaryReason: "eligible_for_resume",
    ownerKind: "continuity_pilot",
    explanation:
      pilotBlockReason === null
        ? "Authorized step is pending in an isolated checkout and eligible for admission."
        : "Authorized step is eligible. Automatic dispatch is currently held back by policy.",
    nextStepLabel,
    canAutoAdmitInPilot: pilotBlockReason === null,
    pilotBlockReason,
  });
}

export function buildCausalKey(input: {
  readonly threadId: string;
  readonly contractId: string | null;
  readonly contractRevision: number | null;
  readonly observedRunId: RunId | null;
  readonly primaryReason: ContinuityReasonCode;
}): string {
  return [
    CONTINUITY_POLICY_VERSION,
    input.threadId,
    input.contractId ?? "none",
    input.contractRevision ?? 0,
    input.observedRunId ?? "none",
    input.primaryReason,
  ].join(":");
}

export function buildScopedContinuationPrompt(
  contract: Pick<
    ContinuityContract,
    "objective" | "exitCriteria" | "nextStep" | "allowedAction" | "allowedPaths" | "maxExtraMinutes"
  >,
): string {
  const scopeLine =
    contract.allowedAction === "edit_and_verify"
      ? contract.allowedPaths.length > 0
        ? `Allowed action: edit and verify strictly within: ${contract.allowedPaths.join(", ")}.`
        : "Allowed action: edit and verify strictly within this isolated worktree."
      : "Allowed action: verification and read-only checks only. Do not modify files.";

  return [
    "Continue only the authorized next step of the active task contract.",
    `Objective: ${contract.objective}`,
    `Next authorized step: ${contract.nextStep}`,
    `Exit criteria: ${contract.exitCriteria}`,
    scopeLine,
    `Time budget: stop within ${contract.maxExtraMinutes} minutes.`,
    "Hard limits: never run git push, merge PRs, deploy to production, spend money, access secrets, communicate externally, or edit outside scope. If any approval, ambiguity, or repeated failure arises, stop and report the blocker clearly.",
  ].join("\n");
}
