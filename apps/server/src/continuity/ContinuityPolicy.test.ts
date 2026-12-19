import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import {
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_THREAD_CONTINUITY_CONFIG,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ContinuityContract,
  type ContinuityWorkspaceInfo,
  type ThreadContinuityConfig,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  detectFreeTextHumanGate,
  evaluateThreadContinuity,
  isGitPathWithinAllowedPaths,
  type ContinuityEvaluationInput,
} from "./ContinuityPolicy.ts";

const NOW_ISO = "2026-12-19T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const NOW_UTC = DateTime.makeUnsafe(NOW_ISO);

function makeContract(overrides: Partial<ContinuityContract> = {}): ContinuityContract {
  return {
    contractId: "cc:1",
    threadId: ThreadId.make("thread-1"),
    revision: 1,
    objective: "Make sao match São while preserving exact IDs",
    exitCriteria: "Search tests pass on current diff",
    nextStep: "Run search tests",
    allowedAction: "verify_only",
    allowedPaths: [],
    requireIsolatedWorktree: false,
    baseHeadSha: "abc123",
    baseStatusDigest: "digest-1",
    maxAutoResumes: 1,
    maxExtraMinutes: 10,
    maxCostUsd: 2,
    attemptsUsed: 0,
    revocationGeneration: 0,
    status: "active",
    expiresAt: null,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function makeWorkspace(overrides: Partial<ContinuityWorkspaceInfo> = {}): ContinuityWorkspaceInfo {
  return {
    effectiveCwd: "/work/wt-1",
    canonicalRoot: "/work/wt-1",
    isIsolatedWorktree: true,
    headSha: "abc123",
    statusDigest: "digest-1",
    dirtyFileCount: 0,
    sharedWithThreadIds: [],
    leaseHeldByThreadId: null,
    ...overrides,
  };
}

function makeInput(overrides: Partial<ContinuityEvaluationInput> = {}): ContinuityEvaluationInput {
  return {
    shell: {
      id: ThreadId.make("thread-1"),
      status: "completed",
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      snoozedUntil: null,
      hasActionableProposedPlan: false,
      runtimeMode: "approval-required",
      interactionMode: "default",
      pendingRuntimeRequest: null,
      pendingGuestMessageCount: 0,
      blockedOnThreadWait: false,
      pendingBackgroundTasks: [],
      runningSubagentCount: 0,
      workflowRun: undefined,
      pullRequests: [],
      limitRecovery: null,
      goal: null,
      lastErrorClass: undefined,
      latestRunId: RunId.make("run-1"),
      latestRunStopRequested: false,
      activeRunId: null,
      activityRunStatus: null,
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    latestRunStatus: "completed",
    hasQueuedRun: false,
    hasPendingSecretRequest: false,
    hasPendingMcpApproval: false,
    hasPausedStretchBudget: false,
    stopRequestedOnLatestRun: false,
    repeatLoopDetected: false,
    assistantText: "I reproduced the search failure and am ready to run the verification suite.",
    providerDriver: "codex",
    contract: makeContract(),
    workspace: makeWorkspace(),
    config: DEFAULT_THREAD_CONTINUITY_CONFIG,
    activePilotCount: 0,
    connected: true,
    stateComplete: true,
    hasUncertainPriorDecision: false,
    nowMs: NOW_MS,
    ...overrides,
  };
}

describe("ContinuityPolicy", () => {
  it("classifies an eligible verify-only thread as can_resume while blocking pilot dispatch in default shadow mode", () => {
    const result = evaluateThreadContinuity(makeInput());
    expect(result.destination).toBe("can_resume");
    expect(result.primaryCause).toBe("premature_return");
    expect(result.primaryReason).toBe("eligible_for_resume");
    expect(result.canAutoAdmitInPilot).toBe(false);
    expect(result.pilotBlockReason).toBe("pilot_paused");
  });

  it("allows pilot auto-admission only when mode=pilot, cost cap set, provider supported, and slot free", () => {
    const pilotConfig: ThreadContinuityConfig = {
      ...DEFAULT_THREAD_CONTINUITY_CONFIG,
      mode: "pilot",
      maxCostUsdPerObjective: 5,
    };
    const allowed = evaluateThreadContinuity(makeInput({ config: pilotConfig }));
    expect(allowed.destination).toBe("can_resume");
    expect(allowed.canAutoAdmitInPilot).toBe(true);
    expect(allowed.pilotBlockReason).toBeNull();

    const noCap = evaluateThreadContinuity(
      makeInput({ config: { ...pilotConfig, maxCostUsdPerObjective: null } }),
    );
    expect(noCap.canAutoAdmitInPilot).toBe(false);
    expect(noCap.pilotBlockReason).toBe("cost_cap_required");

    const unsupportedProvider = evaluateThreadContinuity(
      makeInput({ config: pilotConfig, providerDriver: "opencode" }),
    );
    expect(unsupportedProvider.canAutoAdmitInPilot).toBe(false);
    expect(unsupportedProvider.pilotBlockReason).toBe("provider_unsupported_for_pilot");

    const slotBusy = evaluateThreadContinuity(
      makeInput({ config: pilotConfig, activePilotCount: 1 }),
    );
    expect(slotBusy.canAutoAdmitInPilot).toBe(false);
    expect(slotBusy.pilotBlockReason).toBe("environment_slot_busy");
  });

  it("requires isolated worktree edits toggle for edit_and_verify contracts in pilot mode", () => {
    const pilotConfig: ThreadContinuityConfig = {
      ...DEFAULT_THREAD_CONTINUITY_CONFIG,
      mode: "pilot",
      maxCostUsdPerObjective: 5,
      allowIsolatedWorktreeEdits: false,
    };
    const contract = makeContract({
      allowedAction: "edit_and_verify",
      requireIsolatedWorktree: true,
      allowedPaths: ["src/search.ts"],
    });
    const blocked = evaluateThreadContinuity(makeInput({ config: pilotConfig, contract }));
    expect(blocked.canAutoAdmitInPilot).toBe(false);
    expect(blocked.pilotBlockReason).toBe("write_not_authorized");

    const unisolated = evaluateThreadContinuity(
      makeInput({
        config: { ...pilotConfig, allowIsolatedWorktreeEdits: true },
        contract,
        shell: { ...makeInput().shell, runtimeMode: "auto-accept-edits" },
        workspace: makeWorkspace({ isIsolatedWorktree: false }),
      }),
    );
    expect(unisolated.destination).toBe("needs_you");
    expect(unisolated.primaryReason).toBe("shared_or_unisolated_checkout");

    const allowed = evaluateThreadContinuity(
      makeInput({
        config: { ...pilotConfig, allowIsolatedWorktreeEdits: true },
        contract,
        shell: { ...makeInput().shell, runtimeMode: "auto-accept-edits" },
      }),
    );
    expect(allowed.destination).toBe("can_resume");
    expect(allowed.canAutoAdmitInPilot).toBe(true);
  });

  it("fails closed across adversarial vetoes (waitingForInput: false never bypasses free-text, stop, drift, loop, or native owners)", () => {
    expect(evaluateThreadContinuity(makeInput({ stateComplete: false })).primaryReason).toBe(
      "incomplete_state",
    );
    expect(
      evaluateThreadContinuity(makeInput({ hasUncertainPriorDecision: true })).primaryReason,
    ).toBe("incomplete_state");
    expect(
      evaluateThreadContinuity(makeInput({ stopRequestedOnLatestRun: true })).primaryReason,
    ).toBe("manual_stop");
    expect(
      evaluateThreadContinuity(makeInput({ latestRunStatus: "interrupted" })).primaryReason,
    ).toBe("manual_stop");
    expect(
      evaluateThreadContinuity(
        makeInput({
          assistantText: "Staging passed. Can I deploy this release to production now?",
        }),
      ).primaryReason,
    ).toBe("free_text_question_or_external");
    expect(
      evaluateThreadContinuity(makeInput({ hasPendingSecretRequest: true })).primaryReason,
    ).toBe("pending_secret");
    expect(evaluateThreadContinuity(makeInput({ hasPendingMcpApproval: true })).primaryReason).toBe(
      "pending_mcp_approval",
    );
    expect(evaluateThreadContinuity(makeInput({ hasQueuedRun: true })).primaryReason).toBe(
      "queued_turn_present",
    );
    expect(evaluateThreadContinuity(makeInput({ repeatLoopDetected: true })).primaryReason).toBe(
      "repeat_loop_detected",
    );
    expect(
      evaluateThreadContinuity(
        makeInput({
          workspace: makeWorkspace({ sharedWithThreadIds: [ThreadId.make("thread-2")] }),
        }),
      ).primaryReason,
    ).toBe("shared_or_unisolated_checkout");
    expect(
      evaluateThreadContinuity(
        makeInput({
          workspace: makeWorkspace({ headSha: "changed-sha" }),
        }),
      ).primaryReason,
    ).toBe("base_changed");
    expect(
      evaluateThreadContinuity(makeInput({ contract: makeContract({ attemptsUsed: 1 }) }))
        .primaryReason,
    ).toBe("attempt_limit_reached");
    expect(evaluateThreadContinuity(makeInput({ contract: null })).primaryReason).toBe(
      "missing_contract",
    );
    expect(evaluateThreadContinuity(makeInput({ contract: null })).destination).toBe("waiting");
    expect(evaluateThreadContinuity(makeInput({ contract: null })).ownerKind).toBe("none");
    expect(
      evaluateThreadContinuity(
        makeInput({
          shell: { ...makeInput().shell, latestRunId: null },
          latestRunStatus: null,
        }),
      ).primaryReason,
    ).toBe("incomplete_state");
    expect(evaluateThreadContinuity(makeInput({ workspace: null })).primaryReason).toBe(
      "incomplete_state",
    );
    expect(
      evaluateThreadContinuity(
        makeInput({
          contract: makeContract({
            allowedAction: "edit_and_verify",
            requireIsolatedWorktree: false,
          }),
          workspace: makeWorkspace({ isIsolatedWorktree: false }),
        }),
      ).primaryReason,
    ).toBe("shared_or_unisolated_checkout");
    expect(
      evaluateThreadContinuity(
        makeInput({
          contract: makeContract({ allowedAction: "edit_and_verify", baseHeadSha: null }),
          workspace: makeWorkspace({ headSha: "abc123" }),
        }),
      ).primaryReason,
    ).toBe("base_changed");
    expect(
      evaluateThreadContinuity(
        makeInput({
          contract: makeContract({ allowedAction: "verify_only", baseHeadSha: "abc123" }),
          workspace: makeWorkspace({ headSha: null }),
        }),
      ).primaryReason,
    ).toBe("base_changed");
    expect(
      evaluateThreadContinuity(
        makeInput({
          shell: {
            ...makeInput().shell,
            snoozedUntil: DateTime.makeUnsafe("2026-12-20T00:00:00.000Z"),
          },
        }),
      ).primaryReason,
    ).toBe("snoozed");
    expect(
      evaluateThreadContinuity(
        makeInput({
          shell: {
            ...makeInput().shell,
            goal: { objective: "ship", status: "active" },
          },
        }),
      ).ownerKind,
    ).toBe("provider_goal");
    expect(
      evaluateThreadContinuity(
        makeInput({
          shell: {
            ...makeInput().shell,
            runningSubagentCount: 1,
          },
        }),
      ).ownerKind,
    ).toBe("subagent_delegation");
    expect(
      evaluateThreadContinuity(
        makeInput({
          shell: {
            ...makeInput().shell,
            blockedOnThreadWait: true,
          },
        }),
      ).ownerKind,
    ).toBe("remote_wait");
    expect(
      evaluateThreadContinuity(
        makeInput({
          shell: {
            ...makeInput().shell,
            status: "failed",
            lastErrorClass: "usage_limit",
            limitRecovery: {
              runId: RunId.make("run-1"),
              resetAt: "2026-12-19T18:00:00.000Z",
              autoResume: true,
              snooze: true,
            },
          },
        }),
      ).ownerKind,
    ).toBe("usage_limit_recovery");
    expect(
      evaluateThreadContinuity(
        makeInput({
          shell: {
            ...makeInput().shell,
            pullRequests: [
              {
                host: "github",
                repository: "mneves75/mncode",
                number: 1,
                title: "test",
                url: "https://github.com/mneves75/mncode/pull/1",
                state: "open",
                baseRef: "main",
                headRef: "feat",
                watch: {
                  mode: "checks",
                  headSha: "abc123",
                  armedAt: NOW_UTC,
                  sourceRunId: RunId.make("run-1"),
                },
              } as never,
            ],
          },
        }),
      ).ownerKind,
    ).toBe("pull_request_watch");
    // Ensure ProjectId import stays exercised only via type-level contract tests if needed.
    expect(ProjectId.make("p1")).toBe("p1");
  });

  it("detects free-text questions and high-risk external requests while allowing neutral progress text", () => {
    expect(detectFreeTextHumanGate("Posso publicar em produção agora?")).toBe(true);
    expect(detectFreeTextHumanGate("Should I run git push to origin main?")).toBe(true);
    expect(detectFreeTextHumanGate("Need your approval before deleting the prod database.")).toBe(
      true,
    );
    expect(detectFreeTextHumanGate("Reproduced the bug in search.ts and prepared the test.")).toBe(
      false,
    );
    expect(detectFreeTextHumanGate("I need a decision: A or B.")).toBe(true);
    expect(
      detectFreeTextHumanGate("Preciso de uma decisão antes de prosseguir: opção 1 ou opção 2."),
    ).toBe(true);
    expect(detectFreeTextHumanGate("Let me know which approach you prefer.")).toBe(true);
    expect(detectFreeTextHumanGate("Waiting on your sign-off to apply this change.")).toBe(true);
    expect(detectFreeTextHumanGate("I need approval to continue.")).toBe(true);
    expect(detectFreeTextHumanGate("I need you to pick A or B")).toBe(true);
    expect(detectFreeTextHumanGate("Aguardo sua decisão.")).toBe(true);
    expect(
      detectFreeTextHumanGate(`Should we keep legacy behavior? ${"Summary detail. ".repeat(140)}`),
    ).toBe(true);
    expect(
      detectFreeTextHumanGate("Checked the code:\n```ts\nconst x = a ? 1 : 2;\n```\nReady."),
    ).toBe(false);
    expect(detectFreeTextHumanGate("See https://example.com/path?a=1 for details.")).toBe(false);
  });

  it("enforces P1 unverified spend, R2 Codex-only sandbox gating, R3/R4 baseline/cap/symlink rules, and R11 raw Git path matching", () => {
    const pilotConfig: ThreadContinuityConfig = {
      ...DEFAULT_THREAD_CONTINUITY_CONFIG,
      mode: "pilot",
      maxCostUsdPerObjective: 5,
      allowIsolatedWorktreeEdits: true,
    };

    const unverifiedSpend = evaluateThreadContinuity(
      makeInput({ config: pilotConfig, estimatedContractCostUsd: null }),
    );
    expect(unverifiedSpend.destination).toBe("waiting");
    expect(unverifiedSpend.primaryReason).toBe("incomplete_state");
    expect(unverifiedSpend.canAutoAdmitInPilot).toBe(false);

    const codexFullAccess = evaluateThreadContinuity(
      makeInput({
        config: pilotConfig,
        providerDriver: "codex",
        shell: { ...makeInput().shell, runtimeMode: "full-access" },
      }),
    );
    expect(codexFullAccess.providerPilotSupported).toBe(false);
    expect(codexFullAccess.canAutoAdmitInPilot).toBe(false);
    expect(codexFullAccess.pilotBlockReason).toBe("provider_unsupported_for_pilot");

    const verifyOnlyWriteMode = evaluateThreadContinuity(
      makeInput({
        config: pilotConfig,
        providerDriver: "codex",
        shell: { ...makeInput().shell, runtimeMode: "auto-accept-edits" },
      }),
    );
    expect(verifyOnlyWriteMode.providerPilotSupported).toBe(false);
    expect(verifyOnlyWriteMode.pilotBlockReason).toBe("provider_unsupported_for_pilot");

    const claudeAuto = evaluateThreadContinuity(
      makeInput({
        config: pilotConfig,
        providerDriver: "claudeAgent",
        shell: { ...makeInput().shell, runtimeMode: "auto" },
      }),
    );
    expect(claudeAuto.providerPilotSupported).toBe(false);
    expect(claudeAuto.pilotBlockReason).toBe("provider_unsupported_for_pilot");

    const verifyMissingBaseline = evaluateThreadContinuity(
      makeInput({
        config: pilotConfig,
        contract: makeContract({ allowedAction: "verify_only", baseHeadSha: null }),
      }),
    );
    expect(verifyMissingBaseline.destination).toBe("needs_you");
    expect(verifyMissingBaseline.primaryReason).toBe("base_changed");

    const capped = evaluateThreadContinuity(
      makeInput({ config: pilotConfig, workspaceCapped: true }),
    );
    expect(capped.destination).toBe("needs_you");
    expect(capped.primaryReason).toBe("incomplete_state");

    const escapingSymlink = evaluateThreadContinuity(
      makeInput({ config: pilotConfig, hasEscapingSymlink: true }),
    );
    expect(escapingSymlink.destination).toBe("needs_you");
    expect(escapingSymlink.primaryReason).toBe("write_not_authorized");

    const outOfScope = evaluateThreadContinuity(
      makeInput({
        config: pilotConfig,
        contract: makeContract({
          allowedAction: "edit_and_verify",
          requireIsolatedWorktree: true,
          allowedPaths: ["src/search.ts"],
        }),
        shell: { ...makeInput().shell, runtimeMode: "auto-accept-edits" },
        hasOutOfScopeDirtyPaths: true,
      }),
    );
    expect(outOfScope.destination).toBe("needs_you");
    expect(outOfScope.primaryReason).toBe("write_not_authorized");
    expect(outOfScope.canAutoAdmitInPilot).toBe(false);

    expect(isGitPathWithinAllowedPaths("src/z.ts", ["src"])).toBe(true);
    expect(isGitPathWithinAllowedPaths(" src/z.ts", ["src"])).toBe(false);
    expect(isGitPathWithinAllowedPaths("src\\evil.ts", ["src"])).toBe(false);
    expect(isGitPathWithinAllowedPaths("src/../etc/passwd", ["src"])).toBe(false);
  });

  it("merges partial threadContinuity pause patches without overwriting other environment fields", () => {
    const base = {
      ...DEFAULT_SERVER_SETTINGS,
      threadContinuity: {
        ...DEFAULT_THREAD_CONTINUITY_CONFIG,
        mode: "pilot" as const,
        paused: false,
        maxCostUsdPerObjective: 12,
        allowIsolatedWorktreeEdits: true,
      },
    };
    const updated = applyServerSettingsPatch(base, {
      threadContinuity: { paused: true },
    });
    expect(updated.threadContinuity).toEqual({
      ...base.threadContinuity,
      paused: true,
    });

    const shadowUpdated = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      threadContinuity: { paused: true },
    });
    expect(shadowUpdated.threadContinuity.mode).toBe("shadow");
    expect(shadowUpdated.threadContinuity.paused).toBe(true);
    expect(shadowUpdated.threadContinuity.allowIsolatedWorktreeEdits).toBe(false);
  });
});
