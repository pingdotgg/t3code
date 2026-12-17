import {
  EnvironmentId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  type BotRouterInboxItem,
  type BotRouterInboxItemKind,
  type BotRouterOverviewSnapshot,
  type BotSupervisionLaneSummary,
  type IsoDateTime,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  type BotInboxActionKind,
  BOT_ROUTER_INBOX_KIND_LABELS,
  BOT_SUPERVISION_LANE_ERROR_LABEL,
  BOT_SUPERVISION_VIEWS,
  canDismissBotRouterInboxItem,
  compareBotSupervisionLanes,
  formatBotInboxPrimaryActionLabel,
  formatBotInboxSettledActionLabel,
  formatBotInboxSubject,
  formatBotInboxSummary,
  formatBotSupervisionLaneHeadline,
  formatDeliveryPullRequestShortRef,
  formatIssueTrackerLabel,
  hasBotSupervisionLaneError,
  hasQueueDockContent,
  parseBotInstructionBullets,
  parseBotMemoryEntries,
  partitionBotRouterInboxItems,
  rankBotRouterInboxItems,
  reconcileBotRouterInboxItemsWithShells,
  reconcileBotRouterOverviewWithShells,
  reconcileBotSupervisionLanesWithShells,
  resolveBotHeaderBadgeState,
  resolveBotInboxPrimaryKind,
  resolveBotPendingDecisionCount,
  resolveBotSupervisionLaneHeadline,
  resolveBotSupervisionLaneState,
  summarizeBotSupervisionLanes,
  upsertSettledReceipt,
  visibleSettledReceipts,
  type BotSupervisionLiveShell,
} from "./botInbox.ts";

const CREATED_AT = "2026-08-20T00:00:00.000Z" as IsoDateTime;

function item(id: string, kind: BotRouterInboxItemKind): BotRouterInboxItem {
  return {
    id,
    kind,
    targetThreadId: null,
    targetTitle: id,
    laneThreadId: null,
    summary: id,
    detail: null,
    requestId: null,
    createdAt: CREATED_AT,
    resolvedAt: null,
  };
}

describe("bot inbox", () => {
  it("labels every kind with product copy and exposes the three shared views", () => {
    const expectedLabels: Readonly<Record<BotRouterInboxItemKind, string>> = {
      approval: "Approval",
      user_input: "Question",
      milestone_ready: "Milestone",
      watchdog_circuit_open: "Auto-retry paused",
      watchdog_confirmation: "Needs confirmation",
      lane_attention: "Supervision",
      mention: "Mention",
      delivery_attention: "Delivery check",
      issue_create_confirm: "Create issue",
      triage_proposal: "New issue",
    };
    for (const kind of Object.keys(expectedLabels) as BotRouterInboxItemKind[]) {
      expect(BOT_ROUTER_INBOX_KIND_LABELS[kind]).toBeDefined();
      expect(mSource(BOT_ROUTER_INBOX_KIND_LABELS[kind])).toBe(expectedLabels[kind]);
    }
    expect([...BOT_SUPERVISION_VIEWS]).toEqual(["router", "lanes", "watchdog", "ledger"]);
  });

  it("ranks all ten kinds by the shared priority", () => {
    const input = [
      item("mention", "mention"),
      item("triage", "triage_proposal"),
      item("milestone", "milestone_ready"),
      item("delivery", "delivery_attention"),
      item("issue", "issue_create_confirm"),
      item("question", "user_input"),
      item("approval", "approval"),
      item("laneAttention", "lane_attention"),
      item("confirmation", "watchdog_confirmation"),
      item("circuit", "watchdog_circuit_open"),
    ];
    expect(rankBotRouterInboxItems(input).map((entry) => entry.id)).toEqual([
      "circuit",
      "confirmation",
      "laneAttention",
      "approval",
      "question",
      "issue",
      "delivery",
      "milestone",
      "triage",
      "mention",
    ]);
  });

  it("drops resolved items and keeps newest first within one rank", () => {
    const older = {
      ...item("older", "user_input"),
      createdAt: "2026-08-19T00:00:00.000Z" as IsoDateTime,
    };
    const newer = {
      ...item("newer", "user_input"),
      createdAt: "2026-08-21T00:00:00.000Z" as IsoDateTime,
    };
    const resolved = { ...item("resolved", "user_input"), resolvedAt: CREATED_AT };
    expect(rankBotRouterInboxItems([older, resolved, newer]).map((entry) => entry.id)).toEqual([
      "newer",
      "older",
    ]);
  });
});

const allPermissions = {
  canAct: true,
  canMutateWorkItem: true,
  canRefreshDelivery: true,
  canConfirmIssueCreate: true,
  canActOnTriage: true,
  canRespondToRuntimeRequest: true,
};

const approvalItem = (
  overrides: {
    readonly responseCapability?: "live" | "not_resumable";
    readonly requestThreadId?: ThreadId | null;
    readonly targetThreadId?: ThreadId | null;
  } = {},
) =>
  ({
    ...item("approval-live", "approval"),
    targetThreadId: overrides.targetThreadId ?? null,
    ...(overrides.requestThreadId === undefined
      ? {}
      : { requestThreadId: overrides.requestThreadId }),
    approval: {
      requestId: "req:1",
      requestKind: "command",
      responseCapability: overrides.responseCapability ?? "live",
    },
  }) as unknown as BotRouterInboxItem;

const triageItem = (tracker: "meituan" | "github", displayKey: string) =>
  ({
    ...item("triage", "triage_proposal"),
    targetTitle: "Fix the card",
    triage: { tracker, displayKey },
  }) as unknown as BotRouterInboxItem;

const matchedTriageItem = () =>
  ({
    ...item("triage", "triage_proposal"),
    targetTitle: "Fix the card",
    triage: {
      tracker: "meituan",
      displayKey: "#2048002",
      matchedThread: {
        threadId: ThreadId.make("thread:existing"),
        projectId: "proj:1",
        projectTitle: "Business",
        title: "Existing work",
        branch: "lg/existing-work",
        reason: "Same module",
      },
    },
  }) as unknown as BotRouterInboxItem;

const deliveryItem = (overrides: {
  canConfirmScope: boolean;
  canRefreshDelivery: boolean;
  canCreateMcm?: boolean;
  activeMcmThreadId?: ThreadId;
}) =>
  ({
    ...item("delivery", "delivery_attention"),
    targetTitle: "Ship it",
    delivery: {
      provider: "meituan",
      issueId: "42",
      canConfirmScope: overrides.canConfirmScope,
      canRefreshDelivery: overrides.canRefreshDelivery,
      ...(overrides.canCreateMcm === undefined ? {} : { canCreateMcm: overrides.canCreateMcm }),
      ...(overrides.activeMcmThreadId === undefined
        ? {}
        : { activeMcmThreadId: overrides.activeMcmThreadId }),
    },
  }) as unknown as BotRouterInboxItem;

describe("bot inbox primary action", () => {
  it("picks the one primary decision each card offers", () => {
    expect(
      resolveBotInboxPrimaryKind(
        {
          ...item("circuit", "watchdog_circuit_open"),
          targetThreadId: ThreadId.make("thread:1"),
        },
        allPermissions,
      ),
    ).toBe("reset_circuit");
    expect(
      resolveBotInboxPrimaryKind(
        {
          ...item("confirm", "watchdog_confirmation"),
          targetThreadId: ThreadId.make("thread:1"),
        },
        allPermissions,
      ),
    ).toBe("recover_now");
    expect(
      resolveBotInboxPrimaryKind(
        {
          ...item("laneAttention", "lane_attention"),
          targetThreadId: ThreadId.make("thread:1"),
        },
        allPermissions,
      ),
    ).toBeNull();
    expect(resolveBotInboxPrimaryKind(triageItem("meituan", "#2048001"), allPermissions)).toBe(
      "start_lane",
    );
    expect(resolveBotInboxPrimaryKind(matchedTriageItem(), allPermissions)).toBe("continue_thread");
    expect(
      resolveBotInboxPrimaryKind(matchedTriageItem(), allPermissions, {
        selectedProjectId: ProjectId.make("proj:1"),
      }),
    ).toBe("continue_thread");
    expect(
      resolveBotInboxPrimaryKind(matchedTriageItem(), allPermissions, {
        selectedProjectId: ProjectId.make("proj:2"),
      }),
    ).toBe("start_lane");
    expect(
      resolveBotInboxPrimaryKind(
        deliveryItem({ canConfirmScope: true, canRefreshDelivery: true }),
        allPermissions,
      ),
    ).toBe("confirm_scope");
    expect(
      resolveBotInboxPrimaryKind(
        deliveryItem({ canConfirmScope: false, canRefreshDelivery: true }),
        allPermissions,
      ),
    ).toBe("refresh_delivery");
    expect(
      resolveBotInboxPrimaryKind(
        deliveryItem({ canConfirmScope: false, canRefreshDelivery: true, canCreateMcm: true }),
        allPermissions,
      ),
    ).toBe("create_mcm");
    expect(
      resolveBotInboxPrimaryKind(
        deliveryItem({ canConfirmScope: false, canRefreshDelivery: true, canCreateMcm: true }),
        { ...allPermissions, canCreateMcm: false },
      ),
    ).toBe("refresh_delivery");
    expect(
      resolveBotInboxPrimaryKind(
        deliveryItem({ canConfirmScope: false, canRefreshDelivery: false, canCreateMcm: true }),
        {
          ...allPermissions,
          canMutateWorkItem: false,
          canRefreshDelivery: false,
          canCreateMcm: true,
        },
      ),
    ).toBe("create_mcm");
    expect(resolveBotInboxPrimaryKind(item("create", "issue_create_confirm"), allPermissions)).toBe(
      "confirm_create",
    );
    const skipRelease: BotInboxActionKind = "skip_release";
    expect(skipRelease).toBe("skip_release");
    expect(resolveBotInboxPrimaryKind(item("approval", "approval"), allPermissions)).toBeNull();
  });

  it("offers allow for live approval requests when the reader can respond", () => {
    const threadId = ThreadId.make("thread:approval");
    expect(
      resolveBotInboxPrimaryKind(approvalItem({ requestThreadId: threadId }), allPermissions),
    ).toBe("approve");
    expect(
      resolveBotInboxPrimaryKind(approvalItem({ targetThreadId: threadId }), allPermissions),
    ).toBe("approve");
    expect(
      resolveBotInboxPrimaryKind(approvalItem({ requestThreadId: threadId }), {
        ...allPermissions,
        canRespondToRuntimeRequest: false,
      }),
    ).toBeNull();
    expect(
      resolveBotInboxPrimaryKind(approvalItem({ requestThreadId: threadId }), {
        canAct: true,
        canMutateWorkItem: true,
        canRefreshDelivery: true,
        canConfirmIssueCreate: true,
        canActOnTriage: true,
      }),
    ).toBeNull();
    expect(
      resolveBotInboxPrimaryKind(
        approvalItem({ requestThreadId: threadId, responseCapability: "not_resumable" }),
        allPermissions,
      ),
    ).toBeNull();
    expect(
      resolveBotInboxPrimaryKind(
        approvalItem({ requestThreadId: null, targetThreadId: null }),
        allPermissions,
      ),
    ).toBeNull();
  });

  it("opens a running MCM session without write permission", () => {
    const activeMcmThreadId = ThreadId.make("thread:mcm");
    expect(
      resolveBotInboxPrimaryKind(
        deliveryItem({
          canConfirmScope: false,
          canRefreshDelivery: true,
          canCreateMcm: false,
          activeMcmThreadId,
        }),
        allPermissions,
      ),
    ).toBe("create_mcm");
    expect(
      resolveBotInboxPrimaryKind(
        deliveryItem({
          canConfirmScope: false,
          canRefreshDelivery: false,
          canCreateMcm: false,
          activeMcmThreadId,
        }),
        {
          ...allPermissions,
          canMutateWorkItem: false,
          canRefreshDelivery: false,
          canCreateMcm: false,
        },
      ),
    ).toBe("create_mcm");
  });

  it("falls back to no primary action when the reader lacks permission", () => {
    expect(
      resolveBotInboxPrimaryKind(triageItem("meituan", "#1"), {
        ...allPermissions,
        canActOnTriage: false,
      }),
    ).toBeNull();
    expect(
      resolveBotInboxPrimaryKind(
        deliveryItem({ canConfirmScope: true, canRefreshDelivery: true }),
        {
          ...allPermissions,
          canMutateWorkItem: false,
          canRefreshDelivery: false,
        },
      ),
    ).toBeNull();
  });
});

describe("bot inbox action labels", () => {
  it("formats every primary action label without duplicating switches per app", () => {
    const activeMcmItem = deliveryItem({
      canConfirmScope: false,
      canRefreshDelivery: true,
      activeMcmThreadId: ThreadId.make("thread:mcm"),
    });
    const plainDeliveryItem = deliveryItem({ canConfirmScope: false, canRefreshDelivery: true });
    expect(formatBotInboxPrimaryActionLabel("approve", approvalItem())).toBe("Allow");
    expect(
      formatBotInboxPrimaryActionLabel("reset_circuit", item("c", "watchdog_circuit_open")),
    ).toBe("Resume & retry");
    expect(
      formatBotInboxPrimaryActionLabel("recover_now", item("c", "watchdog_confirmation")),
    ).toBe("Recover now");
    expect(formatBotInboxPrimaryActionLabel("confirm_scope", plainDeliveryItem)).toBe(
      "Confirm scope",
    );
    expect(formatBotInboxPrimaryActionLabel("create_mcm", plainDeliveryItem)).toBe("Create MCM");
    expect(formatBotInboxPrimaryActionLabel("create_mcm", activeMcmItem)).toBe("Open MCM session");
    expect(formatBotInboxPrimaryActionLabel("refresh_delivery", plainDeliveryItem)).toBe(
      "Refresh delivery",
    );
    expect(
      formatBotInboxPrimaryActionLabel("confirm_create", item("i", "issue_create_confirm")),
    ).toBe("Confirm create");
    expect(formatBotInboxPrimaryActionLabel("continue_thread", triageItem("meituan", "#1"))).toBe(
      "Continue thread",
    );
    expect(formatBotInboxPrimaryActionLabel("start_lane", triageItem("github", "#2"))).toBe(
      "Start thread",
    );
    expect(formatBotInboxPrimaryActionLabel("clarify", item("t", "triage_proposal"))).toBe(
      "Clarify",
    );
    expect(formatBotInboxPrimaryActionLabel("add_todo", item("t", "triage_proposal"))).toBe(
      "Save to To do",
    );
    expect(formatBotInboxPrimaryActionLabel("ignore", item("t", "triage_proposal"))).toBe("Ignore");
  });

  it("formats clean past-tense labels for every action kind", () => {
    const expected: Readonly<Record<BotInboxActionKind, string>> = {
      approve: "Allowed",
      decline: "Declined",
      answer_user_input: "Answered",
      mute_1h: "Muted for 1h",
      reset_circuit: "Resumed auto-retry",
      recover_now: "Recovery started",
      confirm_scope: "Scope confirmed",
      create_mcm: "MCM plan created",
      skip_release: "Skipped release",
      refresh_delivery: "Refreshed delivery",
      confirm_create: "Issue created",
      continue_thread: "Continued in thread",
      start_lane: "Started thread",
      clarify: "Clarification queued",
      add_todo: "Saved to To do",
      ignore: "Ignored",
      dismiss: "Dismissed",
    };
    for (const kind of Object.keys(expected) as BotInboxActionKind[]) {
      expect(formatBotInboxSettledActionLabel(kind)).toBe(expected[kind]);
    }
  });

  it("only allows dismissing persisted inbox kinds, never live-derived or triage items", () => {
    expect(canDismissBotRouterInboxItem({ kind: "approval" })).toBe(false);
    expect(canDismissBotRouterInboxItem({ kind: "user_input" })).toBe(false);
    expect(canDismissBotRouterInboxItem({ kind: "delivery_attention" })).toBe(false);
    expect(canDismissBotRouterInboxItem({ kind: "triage_proposal" })).toBe(false);
    expect(canDismissBotRouterInboxItem({ kind: "lane_attention" })).toBe(true);
    expect(canDismissBotRouterInboxItem({ kind: "issue_create_confirm" })).toBe(true);
    expect(canDismissBotRouterInboxItem({ kind: "watchdog_circuit_open" })).toBe(true);
    expect(canDismissBotRouterInboxItem({ kind: "watchdog_confirmation" })).toBe(true);
    expect(canDismissBotRouterInboxItem({ kind: "milestone_ready" })).toBe(true);
    expect(canDismissBotRouterInboxItem({ kind: "mention" })).toBe(true);
  });

  it("counts pending decisions from the router overview for shared badges", () => {
    expect(resolveBotPendingDecisionCount(null)).toBe(0);
    expect(resolveBotPendingDecisionCount(undefined)).toBe(0);
    const overview = {
      enabled: true,
      botThreadId: null,
      routerContextTokens: null,
      routerContextWindowTokens: null,
      totalBypassedEventCount: NonNegativeInt.make(0),
      totalEscalatedEventCount: NonNegativeInt.make(0),
      inboxItems: [
        { ...item("approval-live", "approval"), targetThreadId: ThreadId.make("thread:1") },
        item("question", "user_input"),
        item("milestone", "milestone_ready"),
        item("mention", "mention"),
        { ...item("resolved", "approval"), resolvedAt: CREATED_AT },
      ],
      lanes: [],
      updatedAt: CREATED_AT,
    } satisfies BotRouterOverviewSnapshot;
    expect(resolveBotPendingDecisionCount(overview)).toBe(2);
  });
});

describe("bot inbox subject", () => {
  it("names the tracker and key without translating user content", () => {
    expect(formatBotInboxSubject(triageItem("meituan", "#2048001"))).toBe(
      "ONES #2048001 · Fix the card",
    );
    expect(formatBotInboxSubject(triageItem("github", "#77"))).toBe("GitHub #77 · Fix the card");
    expect(
      formatBotInboxSubject(deliveryItem({ canConfirmScope: true, canRefreshDelivery: true })),
    ).toBe("ONES #42 · Ship it");
    expect(formatBotInboxSubject(item("plain", "approval"))).toBe("plain");
  });

  it("maps every tracker id to one stable product label", () => {
    expect(formatIssueTrackerLabel("meituan")).toBe("ONES");
    expect(formatIssueTrackerLabel("github")).toBe("GitHub");
    expect(formatIssueTrackerLabel("gitlab")).toBe("GitLab");
    expect(formatIssueTrackerLabel("linear")).toBe("Linear");
    expect(formatIssueTrackerLabel("jira")).toBe("jira");
  });
});

describe("bot inbox summary", () => {
  const withItem = (
    kind: BotRouterInboxItemKind,
    overrides: Partial<BotRouterInboxItem>,
  ): BotRouterInboxItem => ({ ...item(kind, kind), ...overrides });

  const deliverySummary = (overrides: {
    provider?: "meituan" | "github";
    reason?: string;
    requiredPullRequests?: number;
    mergedPullRequests?: number;
    changedServices?: number;
    activeMcmThreadId?: ThreadId;
    errorDetail?: string | null;
  }) =>
    withItem("delivery_attention", {
      targetTitle: "Ship it",
      summary: "Server English summary",
      delivery: {
        provider: overrides.provider ?? "meituan",
        issueId: "42",
        reason: overrides.reason ?? "needs_confirmation",
        requiredPullRequests: overrides.requiredPullRequests ?? 2,
        mergedPullRequests: overrides.mergedPullRequests ?? 1,
        changedServices: overrides.changedServices ?? 2,
        errorDetail: overrides.errorDetail ?? null,
        ...(overrides.activeMcmThreadId === undefined
          ? {}
          : { activeMcmThreadId: overrides.activeMcmThreadId }),
      } as never,
    });

  it("localizes every delivery reason and provider shape", () => {
    expect(
      formatBotInboxSummary(
        deliverySummary({ provider: "meituan", changedServices: 0, requiredPullRequests: 2 }),
      ),
    ).toBe("Confirm PR-only delivery for #42 (1/2 PRs merged, no MCM services).");
    expect(formatBotInboxSummary(deliverySummary({ provider: "meituan" }))).toBe(
      "Confirm delivery scope for #42: 2 PRs and 2 changed services.",
    );
    expect(
      formatBotInboxSummary(
        deliverySummary({ provider: "meituan", requiredPullRequests: 1, changedServices: 3 }),
      ),
    ).toBe("Confirm delivery scope for #42: 1 PR and 3 changed services.");
    expect(
      formatBotInboxSummary(
        deliverySummary({ provider: "meituan", requiredPullRequests: 2, changedServices: 1 }),
      ),
    ).toBe("Confirm delivery scope for #42: 2 PRs and 1 changed service.");
    expect(
      formatBotInboxSummary(
        deliverySummary({ provider: "github", requiredPullRequests: 1, changedServices: 0 }),
      ),
    ).toBe("Confirm delivery scope for #42: 1 PR.");
    expect(
      formatBotInboxSummary(
        deliverySummary({ reason: "awaiting_plan", activeMcmThreadId: ThreadId.make("t-1") }),
      ),
    ).toBe("An MCM plan session is running for #42; open the session or skip release to finish.");
    expect(
      formatBotInboxSummary(
        deliverySummary({ reason: "awaiting_plan", changedServices: 1, requiredPullRequests: 0 }),
      ),
    ).toBe(
      "All required PRs for #42 are merged; create an MCM plan for 1 service or skip release to finish.",
    );
    expect(formatBotInboxSummary(deliverySummary({ reason: "missing_completion_state" }))).toBe(
      "All delivery steps for #42 are complete, but the ONES completion state is missing. Choose a completed state to finish.",
    );
    expect(
      formatBotInboxSummary(deliverySummary({ reason: "sync_error", errorDetail: "timeout" })),
    ).toBe("Delivery sync failed for #42: timeout");
    expect(formatBotInboxSummary(deliverySummary({ reason: "sync_error" }))).toBe(
      "Delivery sync failed for #42.",
    );
    expect(
      formatBotInboxSummary(
        deliverySummary({ reason: "delivery_exception", errorDetail: "reopened" }),
      ),
    ).toBe("Delivery exception on #42: reopened");
    expect(formatBotInboxSummary(deliverySummary({ reason: "delivery_exception" }))).toBe(
      "Delivery sync reported an exception for #42.",
    );
  });

  it("never passes through server English for approvals, questions, triage, or issue proposals", () => {
    expect(
      formatBotInboxSummary(
        withItem("approval", {
          summary: 'Waiting for human approval on "rm -rf"',
          approval: {
            requestId: "req:1",
            requestKind: "command",
            responseCapability: "live",
            appName: "Terminal",
            reason: "allow rm",
          } as never,
        }),
      ),
    ).toBe("Terminal: allow rm");
    expect(
      formatBotInboxSummary(
        withItem("approval", {
          approval: {
            requestId: "req:1",
            requestKind: "file-read",
            responseCapability: "live",
          } as never,
        }),
      ),
    ).toBe("Requests approval to access or modify files.");
    expect(
      formatBotInboxSummary(
        withItem("approval", {
          approval: {
            requestId: "req:1",
            requestKind: "command",
            responseCapability: "live",
          } as never,
        }),
      ),
    ).toBe("Requests approval to run a command.");
    expect(
      formatBotInboxSummary(
        withItem("approval", {
          approval: {
            requestId: "req:1",
            requestKind: "permission",
            responseCapability: "live",
          } as never,
        }),
      ),
    ).toBe("Waiting for your approval to continue.");
    expect(
      formatBotInboxSummary(
        withItem("user_input", {
          summary: 'Asked a question on "Thread"',
          userInput: {
            requestId: "req:2",
            responseCapability: "live",
            questions: [{ question: " Which branch?", header: "Branch", options: [] }],
          } as never,
        }),
      ),
    ).toBe("Which branch?");
    expect(
      formatBotInboxSummary(
        withItem("user_input", {
          summary: 'Asked a question on "Thread"',
          userInput: {
            requestId: "req:2",
            responseCapability: "live",
            questions: [],
          } as never,
        }),
      ),
    ).toBe("Waiting for your answer to continue.");
    expect(
      formatBotInboxSummary(
        withItem("triage_proposal", {
          triage: {
            displayKey: "#2048001",
            problemSummary: "Checkout crashes on empty cart.",
          } as never,
        }),
      ),
    ).toBe("Checkout crashes on empty cart.");
    expect(
      formatBotInboxSummary(
        withItem("triage_proposal", {
          triage: { displayKey: "#2048001", problemSummary: "" } as never,
        }),
      ),
    ).toBe("New issue #2048001 is ready for triage.");
    expect(
      formatBotInboxSummary(
        withItem("issue_create_confirm", {
          summary: "Create meituan issue: Fix checkout",
          issueCreate: {
            projectId: "project",
            tracker: "meituan",
            scope: "Checkout",
            title: "Fix checkout",
          } as never,
        }),
      ),
    ).toBe("Confirm creating ONES issue in Checkout: Fix checkout");
    expect(
      formatBotInboxSummary(
        withItem("issue_create_confirm", {
          issueCreate: {
            projectId: "project",
            tracker: "github",
            title: "Add retry",
          } as never,
        }),
      ),
    ).toBe("Confirm creating GitHub issue: Add retry");
  });

  it("localizes watchdog payloads and falls back when structured fields are absent", () => {
    expect(
      formatBotInboxSummary(
        withItem("watchdog_circuit_open", {
          summary: "Recovery attempt limit reached",
          detail: "restart_orphan:abc",
          watchdog: {
            faultKind: "restart_orphan",
            recoveryCount: 2,
            maxRecoveryAttempts: 3,
            fingerprint: "restart_orphan:abc",
          },
        }),
      ),
    ).toBe(
      "Auto-retry paused after 2/3 failed recovery attempts: the interrupted task could not be resumed automatically.",
    );
    expect(
      formatBotInboxSummary(
        withItem("watchdog_circuit_open", {
          summary: "Recovery attempt limit reached",
          detail: null,
          watchdog: { recoveryCount: 3, maxRecoveryAttempts: 3 },
        }),
      ),
    ).toBe("Auto-retry paused after 3/3 failed recovery attempts.");
    expect(
      formatBotInboxSummary(
        withItem("watchdog_circuit_open", {
          summary: "Recovery attempt limit reached",
        }),
      ),
    ).toBe("Auto-retry paused after repeated failures. Review and resume when ready.");
    expect(
      formatBotInboxSummary(
        withItem("watchdog_confirmation", {
          watchdog: { tier2Stagnant: true },
        }),
      ),
    ).toBe("Inspection detected stalled progress. Confirm to resume.");
    expect(
      formatBotInboxSummary(
        withItem("watchdog_confirmation", {
          watchdog: { faultKind: "restart_orphan", withheldReason: "high-risk boundary" },
        }),
      ),
    ).toBe("Automatic resume was withheld: high-risk boundary");
    expect(
      formatBotInboxSummary(
        withItem("watchdog_confirmation", { summary: "Automatic resume withheld" }),
      ),
    ).toBe("Automatic recovery requires your confirmation before resuming.");
  });

  it("keeps free-form supervision summaries and extracts short PR references", () => {
    expect(
      formatBotInboxSummary(
        withItem("lane_attention", { summary: "  Lane blocked on tests  ", detail: null }),
      ),
    ).toBe("Lane blocked on tests");
    expect(
      formatBotInboxSummary(withItem("lane_attention", { summary: "  ", detail: "Run details" })),
    ).toBe("Run details");
    expect(formatDeliveryPullRequestShortRef("https://github.com/acme/app/pull/118")).toBe(
      "app #118",
    );
    expect(formatDeliveryPullRequestShortRef("https://github.com/acme/app/pull/1")).toBe("app #1");
    expect(
      formatDeliveryPullRequestShortRef(
        "https://dev.sankuai.com/code/repo-detail/sa/beidou-bigdata/pr/118/overview",
      ),
    ).toBe("beidou-bigdata #118");
    expect(
      formatDeliveryPullRequestShortRef(
        "https://dev.sankuai.com/code/repo-detail/sa/beidou-bigdata/pr/118",
      ),
    ).toBe("beidou-bigdata #118");
    expect(
      formatDeliveryPullRequestShortRef(
        "https://gitlab.example.com/group/repo/-/merge_requests/42",
      ),
    ).toBe("repo #42");
    expect(formatDeliveryPullRequestShortRef("https://example.com/pull/9")).toBe("#9");
    expect(formatDeliveryPullRequestShortRef("not a url")).toBe("not a url");
  });
});

describe("settled receipts", () => {
  it("keeps one receipt per item, newest first, and caps the session", () => {
    const receipt = (itemId: string) => ({ itemId });
    let receipts = upsertSettledReceipt<{ readonly itemId: string }>([], receipt("a"), 3);
    receipts = upsertSettledReceipt(receipts, receipt("b"), 3);
    receipts = upsertSettledReceipt(receipts, receipt("a"), 3);
    expect(receipts.map((entry) => entry.itemId)).toEqual(["a", "b"]);

    receipts = upsertSettledReceipt(receipts, receipt("c"), 3);
    receipts = upsertSettledReceipt(receipts, receipt("d"), 3);
    expect(receipts.map((entry) => entry.itemId)).toEqual(["d", "c", "a"]);
  });

  it("hides a receipt while its item is still pending", () => {
    const receipts = [{ itemId: "a" }, { itemId: "b" }];
    expect(visibleSettledReceipts(receipts, new Set(["b"])).map((entry) => entry.itemId)).toEqual([
      "a",
    ]);
  });

  it("draws the queue dock only when there is a decision, lane, or handled receipt", () => {
    expect(hasQueueDockContent({ items: 0, lanes: 0 })).toBe(false);
    expect(hasQueueDockContent({ items: 0, lanes: 0, receipts: 0 })).toBe(false);
    expect(hasQueueDockContent({ items: 1, lanes: 0 })).toBe(true);
    expect(hasQueueDockContent({ items: 0, lanes: 1 })).toBe(true);
    expect(hasQueueDockContent({ items: 0, lanes: 0, receipts: 1 })).toBe(true);
  });
});

describe("bot inbox partitioning, dedupe, and memory parsing", () => {
  it("groups milestone and repeated mentions per thread separately from needsYou decisions", () => {
    const threadA = ThreadId.make("thread:a");
    const threadB = ThreadId.make("thread:b");
    const buckets = partitionBotRouterInboxItems([
      {
        ...item("m1", "milestone_ready"),
        targetThreadId: threadA,
        targetTitle: "Sync upstream",
        createdAt: "2026-08-20T01:00:00.000Z" as IsoDateTime,
      },
      {
        ...item("men1", "mention"),
        targetThreadId: threadA,
        targetTitle: "Sync upstream",
        createdAt: "2026-08-20T02:00:00.000Z" as IsoDateTime,
      },
      {
        ...item("men2", "mention"),
        targetThreadId: threadA,
        targetTitle: "Sync upstream",
        createdAt: "2026-08-20T03:00:00.000Z" as IsoDateTime,
      },
      {
        ...item("app1", "approval"),
        targetThreadId: threadB,
        targetTitle: "Approve command",
      },
    ]);

    expect(buckets.needsYou.map((entry) => entry.id)).toEqual(["app1"]);
    expect(buckets.updates).toHaveLength(1);
    expect(buckets.updates[0]).toMatchObject({
      targetThreadId: threadA,
      targetTitle: "Sync upstream",
      milestoneCount: 1,
      mentionCount: 2,
      itemIds: ["m1", "men2", "men1"],
    });

    expect(resolveBotHeaderBadgeState(buckets)).toEqual({
      count: 2,
      urgent: true,
      danger: false,
    });
  });

  it("extracts memory entries without starter boilerplate and parses instruction bullets", () => {
    expect(
      parseBotMemoryEntries(`# Bot Memory

Persistent coordination notes, user preferences, and active fleet context.

## Preferences
- (Record user communication preferences, default repositories, and conventions here.)
- Always use HTML mockups for UI designs.
2. Keep PR descriptions in Simplified Chinese.
`),
    ).toEqual([
      "Always use HTML mockups for UI designs.",
      "Keep PR descriptions in Simplified Chinese.",
    ]);

    expect(
      parseBotInstructionBullets("- Escalate blockers immediately.\n\n* Never edit app repos."),
    ).toEqual(["Escalate blockers immediately.", "Never edit app repos."]);
  });
});

const laneSummary = (
  overrides: Partial<BotSupervisionLaneSummary> = {},
): BotSupervisionLaneSummary => ({
  targetThreadId: ThreadId.make("thread:target"),
  laneThreadId: ThreadId.make("bot:lane:thread:target"),
  targetTitle: "Lane work",
  laneStatus: null,
  laneExists: true,
  bypassedEventCount: NonNegativeInt.make(0),
  escalatedEventCount: NonNegativeInt.make(0),
  lastEventAt: null,
  lastEventSummary: null,
  lanePath: null,
  ...overrides,
});

describe("bot supervision lane state", () => {
  it("derives attention, failed, running, and idle states with backward compatibility", () => {
    expect(
      resolveBotSupervisionLaneState(
        laneSummary({ targetHasPendingApprovals: true, targetStatus: "running" }),
      ),
    ).toBe("attention");
    expect(
      resolveBotSupervisionLaneState(
        laneSummary({ targetHasPendingUserInput: true, targetStatus: "failed" }),
      ),
    ).toBe("attention");
    expect(resolveBotSupervisionLaneState(laneSummary({ laneStatus: "failed" }))).toBe("failed");
    expect(resolveBotSupervisionLaneState(laneSummary({ targetStatus: "failed" }))).toBe("failed");
    for (const status of ["queued", "preparing", "starting", "running", "waiting"] as const) {
      expect(resolveBotSupervisionLaneState(laneSummary({ targetStatus: status }))).toBe("running");
    }
    expect(resolveBotSupervisionLaneState(laneSummary({ laneStatus: "running" }))).toBe("running");
    expect(resolveBotSupervisionLaneState(laneSummary({ targetStatus: "completed" }))).toBe("idle");
    expect(resolveBotSupervisionLaneState(laneSummary({ targetStatus: "idle" }))).toBe("idle");
    // Older servers omit targetStatus: idle/terminal lane statuses must not read as running.
    expect(resolveBotSupervisionLaneState(laneSummary())).toBe("idle");
    expect(resolveBotSupervisionLaneState(laneSummary({ laneStatus: "completed" }))).toBe("idle");
    expect(resolveBotSupervisionLaneState(laneSummary({ laneStatus: "idle" }))).toBe("idle");
  });

  it("sorts failed, attention, running, then idle and summarizes the counts", () => {
    const failed = laneSummary({
      targetThreadId: ThreadId.make("thread:failed"),
      targetStatus: "failed",
    });
    const attention = laneSummary({
      targetThreadId: ThreadId.make("thread:attention"),
      targetHasPendingUserInput: true,
    });
    const running = laneSummary({
      targetThreadId: ThreadId.make("thread:running"),
      targetStatus: "running",
    });
    const idle = laneSummary({ targetThreadId: ThreadId.make("thread:idle") });
    const otherIdle = laneSummary({
      targetThreadId: ThreadId.make("thread:idle-2"),
      targetStatus: "completed",
    });

    const sorted = [idle, running, attention, failed, otherIdle].toSorted(
      compareBotSupervisionLanes,
    );
    expect(sorted.map((entry) => entry.targetThreadId)).toEqual([
      failed.targetThreadId,
      attention.targetThreadId,
      running.targetThreadId,
      idle.targetThreadId,
      otherIdle.targetThreadId,
    ]);
    expect(summarizeBotSupervisionLanes(sorted)).toEqual({
      total: 5,
      runningCount: 1,
      attentionCount: 1,
      failedCount: 1,
      idleCount: 2,
    });
    expect(summarizeBotSupervisionLanes([])).toEqual({
      total: 0,
      runningCount: 0,
      attentionCount: 0,
      failedCount: 0,
      idleCount: 0,
    });
  });

  it("resolves one headline with failed > attention > running > idle priority", () => {
    const failed = laneSummary({
      targetThreadId: ThreadId.make("thread:failed"),
      targetStatus: "failed",
    });
    const attention = laneSummary({
      targetThreadId: ThreadId.make("thread:attention"),
      targetHasPendingUserInput: true,
    });
    const running = laneSummary({
      targetThreadId: ThreadId.make("thread:running"),
      targetStatus: "running",
    });
    const idle = laneSummary({ targetThreadId: ThreadId.make("thread:idle") });

    expect(
      resolveBotSupervisionLaneHeadline(summarizeBotSupervisionLanes([failed, running])),
    ).toEqual({ state: "failed", count: 1 });
    expect(
      resolveBotSupervisionLaneHeadline(summarizeBotSupervisionLanes([attention, running])),
    ).toEqual({ state: "attention", count: 1 });
    expect(
      resolveBotSupervisionLaneHeadline(summarizeBotSupervisionLanes([running, idle])),
    ).toEqual({ state: "running", count: 1 });
    expect(resolveBotSupervisionLaneHeadline(summarizeBotSupervisionLanes([idle, idle]))).toEqual({
      state: "idle",
      count: 2,
    });
    expect(resolveBotSupervisionLaneHeadline(summarizeBotSupervisionLanes([]))).toBeNull();
  });

  it("formats one headline label per state with correct pluralization", () => {
    expect(formatBotSupervisionLaneHeadline({ state: "running", count: 1 })).toBe("1 task running");
    expect(formatBotSupervisionLaneHeadline({ state: "running", count: 2 })).toBe(
      "2 tasks running",
    );
    expect(formatBotSupervisionLaneHeadline({ state: "failed", count: 1 })).toBe("1 task failed");
    expect(formatBotSupervisionLaneHeadline({ state: "failed", count: 2 })).toBe("2 tasks failed");
    expect(formatBotSupervisionLaneHeadline({ state: "attention", count: 1 })).toBe(
      "1 task needs input",
    );
    expect(formatBotSupervisionLaneHeadline({ state: "attention", count: 3 })).toBe(
      "3 tasks need input",
    );
    expect(formatBotSupervisionLaneHeadline({ state: "idle", count: 1 })).toBe("1 supervised task");
    expect(formatBotSupervisionLaneHeadline({ state: "idle", count: 4 })).toBe(
      "4 supervised tasks",
    );
  });

  it("never marks a known non-failed target as failed because its lane failed", () => {
    expect(mSource(BOT_SUPERVISION_LANE_ERROR_LABEL)).toBe("Supervision error");
    for (const targetStatus of ["completed", "running", "idle"] as const) {
      const lane = laneSummary({ targetStatus, laneStatus: "failed" });
      expect(hasBotSupervisionLaneError(lane)).toBe(true);
      expect(resolveBotSupervisionLaneState(lane)).not.toBe("failed");
    }
    expect(
      hasBotSupervisionLaneError(laneSummary({ targetStatus: "failed", laneStatus: null })),
    ).toBe(false);
    expect(hasBotSupervisionLaneError(laneSummary({ laneStatus: "failed" }))).toBe(false);
    expect(resolveBotSupervisionLaneState(laneSummary({ targetStatus: "failed" }))).toBe("failed");
    expect(resolveBotSupervisionLaneState(laneSummary({ laneStatus: "failed" }))).toBe("failed");
    expect(
      resolveBotSupervisionLaneState(
        laneSummary({ targetStatus: "completed", laneStatus: "running" }),
      ),
    ).toBe("running");
    expect(resolveBotSupervisionLaneState(laneSummary({ targetStatus: "idle" }))).toBe("idle");

    const laneError = laneSummary({
      targetThreadId: ThreadId.make("thread:error"),
      targetStatus: "completed",
      laneStatus: "failed",
    });
    const clean = laneSummary({
      targetThreadId: ThreadId.make("thread:clean"),
      targetStatus: "completed",
      laneStatus: "completed",
    });
    expect([clean, laneError].toSorted(compareBotSupervisionLanes)).toEqual([laneError, clean]);
  });
});

const liveShell = (input: {
  readonly environmentId?: EnvironmentId;
  readonly id: string;
  readonly title?: string;
  readonly archivedAt?: string | null;
  readonly deletedAt?: string | null;
  readonly settledOverride?: "settled" | "active" | null;
  readonly settledAt?: string | null;
  readonly status?: OrchestrationV2ThreadShell["status"];
  readonly activityRunStatus?: OrchestrationV2ThreadShell["activityRunStatus"];
  readonly pendingBackgroundTasks?: ReadonlyArray<unknown>;
  readonly hasPendingApprovals?: boolean;
  readonly hasPendingUserInput?: boolean;
}): BotSupervisionLiveShell => ({
  environmentId: input.environmentId ?? EnvironmentId.make("env:1"),
  id: ThreadId.make(input.id),
  title: input.title ?? input.id,
  archivedAt: input.archivedAt ?? null,
  deletedAt: input.deletedAt ?? null,
  settledOverride: input.settledOverride ?? null,
  settledAt: input.settledAt ?? null,
  hasPendingApprovals: input.hasPendingApprovals ?? false,
  hasPendingUserInput: input.hasPendingUserInput ?? false,
  source: {
    status: input.status ?? "idle",
    activityRunStatus: input.activityRunStatus,
    pendingBackgroundTasks: input.pendingBackgroundTasks ?? [],
  } as never,
});

describe("bot supervision lane shell reconciliation", () => {
  const ENV = EnvironmentId.make("env:1");

  it("recovers failed -> running -> completed from live shells and clears lane errors", () => {
    const lane = laneSummary({
      targetStatus: "failed",
      laneStatus: "failed",
      targetHasPendingApprovals: false,
    });
    const targetId = "thread:target";
    const laneId = "bot:lane:thread:target";

    const targetRunning = reconcileBotSupervisionLanesWithShells([lane], ENV, [
      liveShell({ id: targetId, title: "Recovered", status: "running" }),
      liveShell({ id: laneId, status: "failed" }),
    ]);
    expect(targetRunning).toHaveLength(1);
    expect(targetRunning[0]).toMatchObject({
      targetTitle: "Recovered",
      targetStatus: "running",
      laneStatus: "failed",
      laneExists: true,
    });
    expect(hasBotSupervisionLaneError(targetRunning[0]!)).toBe(true);
    expect(resolveBotSupervisionLaneState(targetRunning[0]!)).toBe("running");

    const running = reconcileBotSupervisionLanesWithShells([targetRunning[0]!], ENV, [
      liveShell({ id: targetId, title: "Recovered", status: "running" }),
      liveShell({ id: laneId, status: "failed", activityRunStatus: "running" }),
    ]);
    expect(running[0]).toMatchObject({
      targetStatus: "running",
      laneStatus: "running",
      laneExists: true,
    });
    expect(hasBotSupervisionLaneError(running[0]!)).toBe(false);
    expect(resolveBotSupervisionLaneState(running[0]!)).toBe("running");

    const completed = reconcileBotSupervisionLanesWithShells([running[0]!], ENV, [
      liveShell({ id: targetId, title: "Recovered", status: "completed" }),
      liveShell({ id: laneId, status: "completed", activityRunStatus: null }),
    ]);
    expect(completed[0]).toMatchObject({
      targetStatus: "completed",
      laneStatus: "completed",
    });
    expect(hasBotSupervisionLaneError(completed[0]!)).toBe(false);
    expect(resolveBotSupervisionLaneState(completed[0]!)).toBe("idle");
  });

  it("preserves the lanes and overview references when live shells match existing fields", () => {
    const lane = laneSummary({
      targetThreadId: ThreadId.make("thread:stable"),
      laneThreadId: ThreadId.make("bot:lane:thread:stable"),
      targetTitle: "Stable",
      targetStatus: "running",
      targetHasPendingApprovals: false,
      targetHasPendingUserInput: false,
      laneStatus: "running",
      laneExists: true,
    });
    const lanes = [lane];
    const shells = [
      liveShell({
        id: "thread:stable",
        title: "Stable",
        status: "running",
        hasPendingApprovals: false,
        hasPendingUserInput: false,
      }),
      liveShell({ id: "bot:lane:thread:stable", status: "running" }),
    ];
    const overview: BotRouterOverviewSnapshot = {
      enabled: true,
      botThreadId: null,
      routerContextTokens: null,
      routerContextWindowTokens: null,
      totalBypassedEventCount: NonNegativeInt.make(0),
      totalEscalatedEventCount: NonNegativeInt.make(0),
      inboxItems: [],
      lanes,
      updatedAt: CREATED_AT,
    };

    expect(reconcileBotSupervisionLanesWithShells(lanes, ENV, shells)).toBe(lanes);
    expect(reconcileBotRouterOverviewWithShells(overview, ENV, shells)).toBe(overview);
    expect(reconcileBotRouterOverviewWithShells(null, ENV, shells)).toBeNull();
  });

  it("drops settled, archived, and deleted targets and recovers a deleted lane", () => {
    const lanes = [
      laneSummary({ targetThreadId: ThreadId.make("thread:settled") }),
      laneSummary({ targetThreadId: ThreadId.make("thread:archived") }),
      laneSummary({ targetThreadId: ThreadId.make("thread:deleted") }),
      laneSummary({
        targetThreadId: ThreadId.make("thread:live"),
        targetStatus: "failed",
        laneStatus: "failed",
      }),
    ];
    const reconciled = reconcileBotSupervisionLanesWithShells(lanes, ENV, [
      liveShell({ id: "thread:settled", settledOverride: "settled" }),
      liveShell({ id: "thread:archived", archivedAt: "2026-01-01T00:00:00.000Z" }),
      liveShell({ id: "thread:deleted", deletedAt: "2026-01-01T00:00:00.000Z" }),
      liveShell({ id: "thread:live", status: "completed" }),
      liveShell({
        id: "bot:lane:thread:target",
        deletedAt: "2026-01-01T00:00:00.000Z",
      }),
    ]);
    expect(reconciled.map((lane) => lane.targetThreadId)).toEqual([ThreadId.make("thread:live")]);
    expect(reconciled[0]).toMatchObject({
      targetStatus: "completed",
      laneExists: false,
      laneStatus: null,
    });
  });

  it("keeps entries without matching shells, derives pending flags, and isolates environments", () => {
    const missing = laneSummary({
      targetThreadId: ThreadId.make("thread:missing"),
      laneThreadId: ThreadId.make("bot:lane:thread:missing"),
      targetStatus: "failed",
    });
    const envLane = laneSummary({
      targetThreadId: ThreadId.make("thread:env"),
      laneThreadId: ThreadId.make("bot:lane:thread:env"),
      targetStatus: "failed",
    });
    const pending = laneSummary({
      targetThreadId: ThreadId.make("thread:pending"),
      laneThreadId: ThreadId.make("bot:lane:thread:pending"),
    });
    const shells: ReadonlyArray<BotSupervisionLiveShell> = [
      liveShell({
        id: "thread:env",
        title: "Other env",
        environmentId: EnvironmentId.make("env:2"),
      }),
      liveShell({
        id: "bot:lane:thread:env",
        environmentId: EnvironmentId.make("env:2"),
      }),
      liveShell({
        id: "thread:pending",
        title: "Waiting",
        status: "completed",
        hasPendingApprovals: true,
        hasPendingUserInput: true,
        pendingBackgroundTasks: [{ taskId: "sub:1", kind: "subagent" }],
      }),
    ];
    const reconciled = reconcileBotSupervisionLanesWithShells(
      [missing, envLane, pending],
      ENV,
      shells,
    );
    expect(reconciled).toHaveLength(3);
    expect(reconciled[0]).toBe(missing);
    expect(reconciled[1]).toBe(envLane);
    expect(reconciled[2]).toMatchObject({
      targetTitle: "Waiting",
      targetStatus: "waiting",
      targetHasPendingApprovals: true,
      targetHasPendingUserInput: true,
    });

    const lanes = [missing];
    expect(reconcileBotSupervisionLanesWithShells(lanes, ENV, [])).toBe(lanes);
    expect(reconcileBotSupervisionLanesWithShells([], ENV, shells)).toEqual([]);
  });
});

describe("bot router inbox shell reconciliation", () => {
  const ENV = EnvironmentId.make("env:1");
  const botThreadId = ThreadId.make("bot:router");
  const targetId = ThreadId.make("thread:target");
  const supervisionKinds = [
    "milestone_ready",
    "approval",
    "user_input",
    "watchdog_circuit_open",
    "watchdog_confirmation",
    "lane_attention",
    "mention",
  ] as const satisfies ReadonlyArray<BotRouterInboxItemKind>;

  const card = (
    id: string,
    kind: BotRouterInboxItemKind,
    overrides?: Partial<BotRouterInboxItem>,
  ): BotRouterInboxItem => ({
    ...item(id, kind),
    targetThreadId: targetId,
    targetTitle: "Old title",
    ...overrides,
  });

  it("updates supervision card titles live and leaves specialized cards untouched", () => {
    const cards = [
      ...supervisionKinds.map((kind) => card(`card-${kind}`, kind)),
      card("issue", "issue_create_confirm", { targetTitle: "Proposed issue" }),
      card("delivery", "delivery_attention", { targetTitle: "Ship it" }),
      card("triage", "triage_proposal", { targetTitle: "Triage title" }),
    ];
    const shells = [liveShell({ id: String(targetId), title: "  Renamed  " })];
    const reconciled = reconcileBotRouterInboxItemsWithShells(cards, ENV, shells, botThreadId);
    expect(reconciled).not.toBe(cards);
    for (const kind of supervisionKinds) {
      const entry = reconciled.find((candidate) => candidate.id === `card-${kind}`);
      expect(entry?.targetTitle).toBe("Renamed");
    }
    expect(reconciled.find((entry) => entry.id === "issue")?.targetTitle).toBe("Proposed issue");
    expect(reconciled.find((entry) => entry.id === "delivery")?.targetTitle).toBe("Ship it");
    expect(reconciled.find((entry) => entry.id === "triage")?.targetTitle).toBe("Triage title");
    expect(reconcileBotRouterInboxItemsWithShells(reconciled, ENV, shells, botThreadId)).toBe(
      reconciled,
    );
  });

  it("drops settled, archived, and deleted supervision cards and protects Bot self-health cards", () => {
    const settledId = ThreadId.make("thread:settled");
    const archivedId = ThreadId.make("thread:archived");
    const deletedId = ThreadId.make("thread:deleted");
    const liveId = ThreadId.make("thread:live");
    const cards = [
      card("settled", "milestone_ready", { targetThreadId: settledId }),
      card("archived", "lane_attention", { targetThreadId: archivedId }),
      card("deleted", "mention", { targetThreadId: deletedId }),
      card("live", "approval", { targetThreadId: liveId, targetTitle: "Before" }),
      card("bot-self", "watchdog_circuit_open", {
        targetThreadId: botThreadId,
        targetTitle: "Bot self-heal",
      }),
      card("bot-mention", "mention", {
        targetThreadId: botThreadId,
        targetTitle: "Bot mention",
      }),
    ];
    const shells = [
      liveShell({ id: String(settledId), settledOverride: "settled", title: "Settled" }),
      liveShell({
        id: String(archivedId),
        archivedAt: "2026-01-01T00:00:00.000Z",
        title: "Archived",
      }),
      liveShell({
        id: String(deletedId),
        deletedAt: "2026-01-01T00:00:00.000Z",
        title: "Deleted",
      }),
      liveShell({ id: String(liveId), title: "After" }),
      liveShell({
        id: String(botThreadId),
        settledOverride: "settled",
        archivedAt: "2026-01-01T00:00:00.000Z",
        title: "Bot renamed",
      }),
    ];
    const reconciled = reconcileBotRouterInboxItemsWithShells(cards, ENV, shells, botThreadId);
    expect(reconciled.map((entry) => entry.id)).toEqual(["live", "bot-self", "bot-mention"]);
    expect(reconciled.find((entry) => entry.id === "live")?.targetTitle).toBe("After");
    expect(reconciled.find((entry) => entry.id === "bot-self")?.targetTitle).toBe("Bot renamed");
    expect(reconciled.find((entry) => entry.id === "bot-mention")?.targetTitle).toBe("Bot renamed");
  });

  it("keeps existing titles for blank shell names and isolates environments", () => {
    const cards = [card("blank", "milestone_ready")];
    const blank = [liveShell({ id: String(targetId), title: "   " })];
    expect(reconcileBotRouterInboxItemsWithShells(cards, ENV, blank, null)).toBe(cards);
    const otherEnv = [
      liveShell({
        id: String(targetId),
        title: "Other env",
        environmentId: EnvironmentId.make("env:2"),
      }),
    ];
    expect(reconcileBotRouterInboxItemsWithShells(cards, ENV, otherEnv, null)).toBe(cards);
    expect(reconcileBotRouterInboxItemsWithShells(cards, ENV, [], null)).toBe(cards);
  });

  it("reconciles overview inbox items with live shells and preserves references when unchanged", () => {
    const settledId = ThreadId.make("thread:overview-settled");
    const liveId = ThreadId.make("thread:overview-live");
    const inboxItems = [
      card("settled-card", "milestone_ready", {
        targetThreadId: settledId,
        targetTitle: "Settled",
      }),
      card("live-card", "approval", { targetThreadId: liveId, targetTitle: "Before" }),
    ];
    const overview: BotRouterOverviewSnapshot = {
      enabled: true,
      botThreadId,
      routerContextTokens: null,
      routerContextWindowTokens: null,
      totalBypassedEventCount: NonNegativeInt.make(0),
      totalEscalatedEventCount: NonNegativeInt.make(0),
      inboxItems,
      lanes: [],
      updatedAt: CREATED_AT,
    };
    const shells = [
      liveShell({ id: String(settledId), settledAt: "2026-01-01T00:00:00.000Z" }),
      liveShell({ id: String(liveId), title: "After" }),
    ];
    const reconciled = reconcileBotRouterOverviewWithShells(overview, ENV, shells);
    expect(reconciled).not.toBe(overview);
    expect(reconciled?.lanes).toBe(overview.lanes);
    expect(reconciled?.inboxItems.map((entry) => entry.id)).toEqual(["live-card"]);
    expect(reconciled?.inboxItems[0]?.targetTitle).toBe("After");
    expect(reconcileBotRouterOverviewWithShells(reconciled, ENV, shells)).toBe(reconciled);
  });

  it("keeps a non-empty group title when partition sees a blank newest title", () => {
    const newer = {
      ...item("newer", "mention"),
      targetThreadId: targetId,
      targetTitle: "   ",
      createdAt: "2026-08-21T00:00:00.000Z" as IsoDateTime,
    };
    const older = {
      ...item("older", "mention"),
      targetThreadId: targetId,
      targetTitle: "Real title",
      createdAt: "2026-08-20T00:00:00.000Z" as IsoDateTime,
    };
    const buckets = partitionBotRouterInboxItems([newer, older]);
    expect(buckets.updates).toHaveLength(1);
    expect(buckets.updates[0]?.targetTitle).toBe("Real title");
  });
});
