import {
  botThreadId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  TurnItemId,
  type BotPeerWorkSnapshot,
  type BotSyncStatus,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ThreadShell,
  type ScopedThreadRef,
  type ServerConfig,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  createBotEnvironmentIdsAtom,
  createBotWorkspaceRootAtom,
  createConnectedEnvironmentIdsAtom,
  createPairedBotPeersAtom,
  createPairedBotPeerWorkSnapshotsAtom,
  createPairedBotTokensSupportedAtom,
  createPairedBotWorkSourcesAtom,
  findLatestActiveBotAssistantItemId,
  formatBotAgentTextSnippet,
  resolveBotAgentText,
  resolveBotComposerSendState,
  resolveBotTarget,
  resolvePairedBotPeers,
  type BotTurnItemRow,
} from "./bot.ts";
import type { EnvironmentCatalogState } from "./connections.ts";
import {
  BOT_SYNC_INELIGIBLE_NO_BOT,
  botSyncAgeSeconds,
  deriveBotSyncPresentation,
  resolveBotSyncCandidates,
} from "./botSync.ts";
import type { ThreadStructure } from "./models.ts";

describe("resolveBotTarget", () => {
  const laptop = EnvironmentId.make("environment-laptop");
  const server = EnvironmentId.make("environment-server");
  const desktop = EnvironmentId.make("environment-desktop");
  const target = (environmentId: EnvironmentId) => ({
    environmentId,
    threadId: botThreadId(environmentId),
  });

  it("prefers the chosen machine, then the primary, then the first that offers a bot", () => {
    const resolve = (input: {
      readonly chosen: EnvironmentId | null;
      readonly withBot: ReadonlyArray<EnvironmentId>;
    }) =>
      resolveBotTarget({
        chosenEnvironmentId: input.chosen,
        primaryEnvironmentId: laptop,
        environmentIds: [server, desktop, laptop],
        botOf: (environmentId) =>
          input.withBot.includes(environmentId)
            ? { threadId: botThreadId(environmentId), workspaceRoot: "/bot" }
            : undefined,
      });

    expect(resolve({ chosen: desktop, withBot: [server, desktop, laptop] })).toEqual(
      target(desktop),
    );
    expect(resolve({ chosen: desktop, withBot: [server, laptop] })).toEqual(target(laptop));
    expect(resolve({ chosen: null, withBot: [server, desktop, laptop] })).toEqual(target(laptop));
    expect(resolve({ chosen: null, withBot: [desktop, server] })).toEqual(target(server));
    expect(
      resolve({ chosen: EnvironmentId.make("environment-forgotten"), withBot: [desktop] }),
    ).toEqual(target(desktop));
    expect(resolve({ chosen: null, withBot: [] })).toBeNull();
  });

  it("automatically follows the promoted paired primary on outage, recovery, and failback while keeping unpaired machines independent", () => {
    const mkStatus = (
      overrides: Partial<BotSyncStatus> & { environmentId: EnvironmentId },
    ): BotSyncStatus => ({
      enabled: true,
      peerEnvironmentId: null,
      peerLabel: null,
      role: "primary",
      primaryEnvironmentId: overrides.environmentId,
      preferredPrimaryId: laptop,
      epoch: 1,
      autoFailover: true,
      autoFailback: false,
      failoverTimeoutSeconds: 120,
      heartbeatIntervalSeconds: 15,
      gitAutoPush: true,
      peerConnection: "connected",
      lastHeartbeatAt: "2026-12-20T00:00:00.000Z",
      lastSyncAt: "2026-12-20T00:00:00.000Z",
      lastSyncError: null,
      lastGitPushAt: null,
      lastGitPushError: null,
      gitAheadCount: 0,
      takeoverAt: null,
      fencing: false,
      diverged: false,
      pendingRunCount: 0,
      scheduledTaskCount: 1,
      stale: false,
      serverTime: "2026-12-20T00:00:00.000Z",
      ...overrides,
    });

    const botOfAll = (id: EnvironmentId) => ({
      threadId: botThreadId(id),
      workspaceRoot: "/bot",
    });

    // 1. Primary laptop dies (disconnected & no bot config yet on cold start), paired desktop promoted to epoch 2.
    const statusAfterOutage = new Map<EnvironmentId, BotSyncStatus>([
      [
        desktop,
        mkStatus({
          environmentId: desktop,
          peerEnvironmentId: laptop,
          role: "primary",
          primaryEnvironmentId: desktop,
          epoch: 2,
          peerConnection: "unreachable",
        }),
      ],
    ]);
    expect(
      resolveBotTarget({
        chosenEnvironmentId: laptop,
        primaryEnvironmentId: laptop,
        environmentIds: [laptop, desktop, server],
        botOf: (id) => (id === laptop ? undefined : botOfAll(id)),
        isConnectedOf: (id) => id !== laptop,
        botSyncStatusOf: (id) => statusAfterOutage.get(id) ?? null,
      }),
    ).toEqual({ ...target(desktop), failoverFrom: laptop });

    // 2. While laptop is down but desktop is still standby waiting on timeout, do not prematurely switch.
    const statusBeforeTimeout = new Map<EnvironmentId, BotSyncStatus>([
      [
        laptop,
        mkStatus({
          environmentId: laptop,
          peerEnvironmentId: desktop,
          role: "primary",
          epoch: 1,
        }),
      ],
      [
        desktop,
        mkStatus({
          environmentId: desktop,
          peerEnvironmentId: laptop,
          role: "standby",
          primaryEnvironmentId: laptop,
          epoch: 1,
          peerConnection: "unreachable",
        }),
      ],
    ]);
    expect(
      resolveBotTarget({
        chosenEnvironmentId: laptop,
        primaryEnvironmentId: laptop,
        environmentIds: [laptop, desktop],
        botOf: botOfAll,
        isConnectedOf: (id) => id === desktop,
        botSyncStatusOf: (id) => statusBeforeTimeout.get(id) ?? null,
      }),
    ).toEqual(target(laptop));

    // 3. Returning laptop reconnects as standby at epoch 2 -> client stays on active primary desktop.
    const statusAfterReturn = new Map<EnvironmentId, BotSyncStatus>([
      [
        laptop,
        mkStatus({
          environmentId: laptop,
          peerEnvironmentId: desktop,
          role: "standby",
          primaryEnvironmentId: desktop,
          epoch: 2,
        }),
      ],
      [
        desktop,
        mkStatus({
          environmentId: desktop,
          peerEnvironmentId: laptop,
          role: "primary",
          primaryEnvironmentId: desktop,
          epoch: 2,
        }),
      ],
    ]);
    expect(
      resolveBotTarget({
        chosenEnvironmentId: laptop,
        primaryEnvironmentId: laptop,
        environmentIds: [laptop, desktop, server],
        botOf: botOfAll,
        isConnectedOf: () => true,
        botSyncStatusOf: (id) => statusAfterReturn.get(id) ?? null,
      }),
    ).toEqual({ ...target(desktop), failoverFrom: laptop });

    // 4. Failback handover returns primary to laptop at epoch 3 -> client automatically switches back.
    const statusAfterFailback = new Map<EnvironmentId, BotSyncStatus>([
      [
        laptop,
        mkStatus({
          environmentId: laptop,
          peerEnvironmentId: desktop,
          role: "primary",
          primaryEnvironmentId: laptop,
          epoch: 3,
        }),
      ],
      [
        desktop,
        mkStatus({
          environmentId: desktop,
          peerEnvironmentId: laptop,
          role: "standby",
          primaryEnvironmentId: laptop,
          epoch: 3,
        }),
      ],
    ]);
    expect(
      resolveBotTarget({
        chosenEnvironmentId: laptop,
        primaryEnvironmentId: laptop,
        environmentIds: [laptop, desktop, server],
        botOf: botOfAll,
        isConnectedOf: () => true,
        botSyncStatusOf: (id) => statusAfterFailback.get(id) ?? null,
      }),
    ).toEqual(target(laptop));

    // 5. Unpaired 3rd machine remains independent.
    expect(
      resolveBotTarget({
        chosenEnvironmentId: server,
        primaryEnvironmentId: laptop,
        environmentIds: [laptop, desktop, server],
        botOf: botOfAll,
        isConnectedOf: () => true,
        botSyncStatusOf: (id) => statusAfterReturn.get(id) ?? null,
      }),
    ).toEqual(target(server));
  });
});

describe("deriveBotSyncPresentation", () => {
  const hostA = EnvironmentId.make("environment-a");
  const hostB = EnvironmentId.make("environment-b");
  const baseStatus: BotSyncStatus = {
    enabled: true,
    environmentId: hostA,
    peerEnvironmentId: hostB,
    peerLabel: "mbp3",
    role: "primary",
    primaryEnvironmentId: hostA,
    preferredPrimaryId: hostA,
    epoch: 1,
    autoFailover: true,
    autoFailback: false,
    failoverTimeoutSeconds: 120,
    heartbeatIntervalSeconds: 15,
    gitAutoPush: true,
    peerConnection: "connected",
    lastHeartbeatAt: "2026-12-20T00:00:00.000Z",
    lastSyncAt: "2026-12-20T00:00:00.000Z",
    lastSyncError: null,
    lastGitPushAt: null,
    lastGitPushError: null,
    gitAheadCount: 0,
    takeoverAt: null,
    fencing: false,
    diverged: false,
    pendingRunCount: 0,
    scheduledTaskCount: 5,
    stale: false,
    serverTime: "2026-12-20T00:00:10.000Z",
  };

  it("highlights off, stale, peer-offline, and failover-active states prominently", () => {
    expect(deriveBotSyncPresentation(null)).toBeNull();
    expect(deriveBotSyncPresentation({ ...baseStatus, enabled: false })).toEqual({
      kind: "off",
      tone: "warning",
      prominent: true,
    });
    expect(deriveBotSyncPresentation({ ...baseStatus, role: null, autoFailover: false })).toEqual({
      kind: "failover-off",
      tone: "warning",
      prominent: true,
    });
    expect(deriveBotSyncPresentation({ ...baseStatus, stale: true })).toEqual({
      kind: "stale",
      tone: "warning",
      prominent: true,
    });
    expect(deriveBotSyncPresentation({ ...baseStatus, peerConnection: "unreachable" })).toEqual({
      kind: "peer-offline",
      tone: "error",
      prominent: true,
    });
    expect(
      deriveBotSyncPresentation({ ...baseStatus, preferredPrimaryId: hostB, role: "primary" }),
    ).toEqual({
      kind: "failover-active",
      tone: "warning",
      prominent: true,
    });
    expect(deriveBotSyncPresentation(baseStatus)).toEqual({
      kind: "healthy-primary",
      tone: "success",
      prominent: false,
    });
    expect(
      botSyncAgeSeconds("2026-12-20T00:00:00.000Z", Date.parse("2026-12-20T00:00:45.000Z")),
    ).toBe(45);
  });
});

describe("resolveBotSyncCandidates", () => {
  const peerA = EnvironmentId.make("environment-a");
  const peerB = EnvironmentId.make("environment-b");
  const peerC = EnvironmentId.make("environment-c");

  it("prioritizes the already-syncing peer as default and moves machines without bots to ineligible", () => {
    const resolved = resolveBotSyncCandidates({
      currentPeerId: peerC,
      candidates: [
        {
          environmentId: peerA,
          label: "Alpha-NoBot",
          access: "full-access",
          status: "reachable",
          eligible: true,
          ineligibleReason: null,
        },
        {
          environmentId: peerB,
          label: "Beta-Eligible",
          access: "full-access",
          status: "reachable",
          eligible: true,
          ineligibleReason: null,
        },
        {
          environmentId: peerC,
          label: "Gamma-Syncing",
          access: "full-access",
          status: "reachable",
          eligible: true,
          ineligibleReason: null,
        },
      ],
      hasBotOf: (id) => id !== peerA,
    });

    expect(resolved.defaultPeerId).toBe(peerC);
    expect(resolved.eligible.map((entry) => entry.environmentId)).toEqual([peerC, peerB]);
    expect(resolved.ineligible).toEqual([
      expect.objectContaining({
        environmentId: peerA,
        eligible: false,
        ineligibleReason: BOT_SYNC_INELIGIBLE_NO_BOT,
      }),
    ]);
  });
});

describe("resolvePairedBotPeers", () => {
  const mbp4 = EnvironmentId.make("environment-mbp4");
  const mbp3 = EnvironmentId.make("environment-mbp3");
  const unrelated = EnvironmentId.make("environment-work");

  const statusOf = (
    environmentId: EnvironmentId,
    peerEnvironmentId: EnvironmentId | null,
    peerLabel: string | null = null,
  ): BotSyncStatus => ({
    enabled: peerEnvironmentId !== null,
    environmentId,
    peerEnvironmentId,
    peerLabel,
    role: peerEnvironmentId === null ? null : "primary",
    primaryEnvironmentId: peerEnvironmentId === null ? null : environmentId,
    preferredPrimaryId: peerEnvironmentId === null ? null : environmentId,
    epoch: 1,
    autoFailover: true,
    autoFailback: false,
    failoverTimeoutSeconds: 120,
    heartbeatIntervalSeconds: 15,
    gitAutoPush: true,
    peerConnection: "connected",
    lastHeartbeatAt: null,
    lastSyncAt: null,
    lastSyncError: null,
    lastGitPushAt: null,
    lastGitPushError: null,
    gitAheadCount: null,
    takeoverAt: null,
    fencing: false,
    diverged: false,
    pendingRunCount: 0,
    scheduledTaskCount: 0,
    stale: false,
    serverTime: "2026-12-20T12:00:00.000Z",
  });

  it("returns the current bot first followed by its paired peers, excluding unpaired bots", () => {
    const statuses = new Map<EnvironmentId, BotSyncStatus>([
      [mbp4, statusOf(mbp4, mbp3, "MBP3")],
      [mbp3, statusOf(mbp3, mbp4, "MBP4")],
      [unrelated, statusOf(unrelated, null)],
    ]);
    const peers = resolvePairedBotPeers({
      target: { environmentId: mbp3, threadId: botThreadId(mbp3) },
      environmentIds: [mbp4, mbp3, unrelated],
      botOf: (id) => ({ threadId: botThreadId(id), workspaceRoot: "/bot" }),
      botSyncStatusOf: (id) => statuses.get(id) ?? null,
    });
    expect(peers).toEqual([
      { environmentId: mbp3, threadId: botThreadId(mbp3), peerLabel: null },
      { environmentId: mbp4, threadId: botThreadId(mbp4), peerLabel: "MBP4" },
    ]);
  });

  it("discovers a pair in reverse when the viewed host is an older server without status", () => {
    const statuses = new Map<EnvironmentId, BotSyncStatus>([[mbp3, statusOf(mbp3, mbp4, "MBP4")]]);
    const peers = resolvePairedBotPeers({
      target: { environmentId: mbp4, threadId: botThreadId(mbp4) },
      environmentIds: [mbp4, mbp3],
      botOf: (id) => ({ threadId: botThreadId(id), workspaceRoot: "/bot" }),
      botSyncStatusOf: (id) => statuses.get(id) ?? null,
    });
    expect(peers.map((peer) => peer.environmentId)).toEqual([mbp4, mbp3]);
  });

  it("keeps an unpaired bot isolated to itself", () => {
    const peers = resolvePairedBotPeers({
      target: { environmentId: unrelated, threadId: botThreadId(unrelated) },
      environmentIds: [mbp4, mbp3, unrelated],
      botOf: (id) => ({ threadId: botThreadId(id), workspaceRoot: "/bot" }),
      botSyncStatusOf: (id) => (id === mbp4 ? statusOf(mbp4, mbp3) : null),
    });
    expect(peers).toEqual([
      { environmentId: unrelated, threadId: botThreadId(unrelated), peerLabel: null },
    ]);
  });
});

function userMessage(
  id: string,
  inputIntent: "turn_start" | "steer" = "turn_start",
): BotTurnItemRow {
  return { item: { id: TurnItemId.make(id), type: "user_message", inputIntent } };
}

function assistantMessage(id: string, text: string): BotTurnItemRow {
  return { item: { id: TurnItemId.make(id), type: "assistant_message", text } };
}

function reasoningItem(id: string, text: string): BotTurnItemRow {
  return { item: { id: TurnItemId.make(id), type: "reasoning", text } };
}

function commandItem(id: string): BotTurnItemRow {
  return { item: { id: TurnItemId.make(id), type: "command_execution" } };
}

describe("resolveBotAgentText", () => {
  it("strips markdown and skips fenced code blocks when extracting agent prose", () => {
    expect(
      formatBotAgentTextSnippet(
        "단축키 저장 코드를 확인했습니다.\n```bash\nvp test run apps/server/src/keybindings.test.ts\n```\n이제 [KeybindingsSettings.tsx](file:///tmp/a)를 수정하고 있습니다.",
        "assistant",
      ),
    ).toBe("이제 KeybindingsSettings.tsx를 수정하고 있습니다.");

    expect(
      formatBotAgentTextSnippet(
        "설정을 반영합니다:\n```sh\ngit status && vp run check",
        "assistant",
      ),
    ).toBe("설정을 반영합니다:");

    expect(formatBotAgentTextSnippet("원인을 찾았습니다.\n-", "assistant")).toBe(
      "원인을 찾았습니다.",
    );

    expect(
      formatBotAgentTextSnippet(
        "**Inspecting keybindings**\nLooking at line 1604\n**Checking mixed servers**\nComparing digests",
        "reasoning",
      ),
    ).toBe("Checking mixed servers");
  });

  it("ignores CLI commands and reads live streaming assistant text within the active turn", () => {
    const items = [
      userMessage("u1"),
      assistantMessage("a1", "이전 턴의 답변입니다."),
      userMessage("u2"),
      reasoningItem("r1", ""),
      assistantMessage("a2", "설정 파일을 확인하고 있습니다."),
      commandItem("c1"),
    ];

    const liveId = findLatestActiveBotAssistantItemId(items);
    expect(liveId).toBe("a2");
    expect(resolveBotAgentText(items, liveId, null)).toEqual({
      text: "설정 파일을 확인하고 있습니다.",
      hasReasoning: true,
      emotion: null,
    });

    expect(
      resolveBotAgentText(items, liveId, "설정 파일을 확인하고 있습니다.\n수정 후 검증 중입니다."),
    ).toEqual({
      text: "수정 후 검증 중입니다.",
      hasReasoning: true,
      emotion: null,
    });
  });

  it("falls back to earlier turn text while a new assistant message is blank and stops at turn boundaries", () => {
    const withBlankStream = [
      userMessage("u1"),
      reasoningItem("r1", "**단축키 마이그레이션 검토**\n세부 확인 중"),
      assistantMessage("a1", "   "),
    ];
    expect(resolveBotAgentText(withBlankStream, "a1", "   ")).toEqual({
      text: "단축키 마이그레이션 검토",
      hasReasoning: true,
      emotion: null,
    });

    const freshTurnOnlyCli = [
      userMessage("u1"),
      assistantMessage("a1", "이전 답변은 새 턴에 나오면 안 됩니다."),
      userMessage("u2"),
      commandItem("c1"),
    ];
    expect(findLatestActiveBotAssistantItemId(freshTurnOnlyCli)).toBeUndefined();
    expect(resolveBotAgentText(freshTurnOnlyCli, undefined, null)).toEqual({
      text: null,
      hasReasoning: false,
      emotion: null,
    });

    const steerKeepsTurn = [
      userMessage("u1"),
      assistantMessage("a1", "첫 분석 결과입니다."),
      userMessage("u2", "steer"),
      commandItem("c1"),
    ];
    expect(resolveBotAgentText(steerKeepsTurn, "a1", null)).toEqual({
      text: "첫 분석 결과입니다.",
      hasReasoning: false,
      emotion: null,
    });
  });

  it("captures the latest send_message emotion in the active turn even after a final assistant copy", () => {
    const items: ReadonlyArray<BotTurnItemRow> = [
      userMessage("u1"),
      {
        item: {
          id: TurnItemId.make("t1"),
          type: "dynamic_tool",
          status: "completed",
          toolName: "mcp__t3-code__send_message",
          output: { sentMessage: "확인 중이에요.", emotion: { label: "thinking" }, final: false },
        },
      },
      {
        item: {
          id: TurnItemId.make("t2"),
          type: "dynamic_tool",
          status: "completed",
          toolName: "mcp__t3-code__send_message",
          output: { sentMessage: "완료했어요!", emotion: { label: "happy" }, final: true },
        },
      },
      assistantMessage("a1", "완료했어요!"),
    ];
    expect(resolveBotAgentText(items, "a1", null)).toEqual({
      text: "완료했어요!",
      hasReasoning: false,
      emotion: "happy",
    });
  });
});

describe("resolveBotComposerSendState", () => {
  const ENV_ID = EnvironmentId.make("env-bot-test");
  const THREAD_ID = botThreadId(ENV_ID);
  const INSTANCE_ID = ProviderInstanceId.make("claudeAgent");
  const DRIVER = ProviderDriverKind.make("claudeAgent");
  const PROVIDER_THREAD_ID = ProviderThreadId.make("pt-1");
  const SESSION_ID = ProviderSessionId.make("ps-1");
  const AT = DateTime.makeUnsafe("2026-12-20T07:00:00.000Z");
  const MODEL = { instanceId: INSTANCE_ID, model: "claude-opus-4-6" } as const;

  const baseCapabilities: OrchestrationV2ProviderCapabilities = {
    sessions: {
      supportsMultipleProviderThreadsPerSession: false,
      supportsModelSwitchInSession: true,
      supportsProviderSwitchingViaHandoff: true,
      supportsRuntimeModeSwitchInSession: true,
      pendingRequestsSurviveRestart: false,
    },
    threads: {
      canCreateEmptyThread: true,
      canReadThreadSnapshot: true,
      canRollbackThread: false,
      canForkThread: false,
      canForkFromTurn: false,
      canForkFromSubagentThread: false,
      exposesNativeThreadId: true,
    },
    turns: {
      exposesNativeTurnId: true,
      emitsTurnStarted: true,
      emitsTurnCompleted: true,
      supportsInterrupt: true,
      supportsNativeResume: true,
      supportsActiveSteering: true,
      supportsSteeringByInterruptRestart: true,
      supportsQueuedMessages: true,
      terminalStatusQuality: "strong",
    },
    streaming: {
      streamsAssistantText: true,
      streamsReasoning: true,
      streamsToolOutput: true,
      streamsPlanText: true,
      emitsMessageCompleted: true,
    },
    tools: {
      exposesToolItemIds: true,
      emitsToolStarted: true,
      emitsToolCompleted: true,
      emitsToolOutput: true,
      supportsMcpTools: true,
      supportsDynamicToolCallbacks: true,
    },
    approvals: {
      supportsCommandApproval: true,
      supportsFileReadApproval: true,
      supportsFileChangeApproval: true,
      supportsApplyPatchApproval: true,
      approvalsHaveNativeRequestIds: true,
      approvalCallbacksAreLiveOnly: false,
      approvalsCanOriginateFromSubagents: true,
    },
    planning: {
      emitsPlanUpdated: true,
      emitsTodoList: true,
      emitsProposedPlan: false,
      supportsStructuredQuestions: true,
      planDeltasHaveItemIds: true,
    },
    subagents: {
      supportsSubagents: true,
      exposesSubagentThreadIds: true,
      emitsSubagentLifecycle: true,
      canWaitForSubagents: true,
      canCloseSubagents: true,
      canForkSubagentThread: false,
    },
    context: {
      acceptsSystemContext: true,
      acceptsDeveloperContext: true,
      acceptsSyntheticUserContext: true,
      canGenerateSummaries: true,
      canConsumeHandoffSummaries: true,
      supportsDeltaHandoff: true,
      supportsFullThreadHandoff: true,
      maxRecommendedHandoffChars: null,
    },
    checkpointing: {
      appCanCheckpointFilesystem: true,
      supportsNestedCheckpointScopes: false,
      providerCanRollbackConversation: false,
      providerRollbackReturnsSnapshot: false,
      providerCanReadConversationSnapshot: false,
    },
    identity: {
      nativeThreadIds: "strong",
      nativeTurnIds: "strong",
      nativeItemIds: "strong",
      nativeRequestIds: "strong",
    },
    runtimePolicy: { enforcement: "native" },
  };

  function makeShell(
    status: "preparing" | "starting" | "running" | "waiting" | "queued" | "completed" | "idle",
    activeRunId: RunId | null,
  ) {
    return {
      runtime: {
        status,
        activeRunId,
        providerInstanceId: INSTANCE_ID,
        providerName: "claudeAgent",
        lastError: null,
        updatedAt: "2026-12-20T07:00:00.000Z",
      },
    };
  }

  function makeProjection(options: {
    readonly runs: ReadonlyArray<{
      readonly id: RunId;
      readonly ordinal: number;
      readonly userMessageId: MessageId;
      readonly status: ThreadStructure["runs"][number]["status"];
      readonly queueHeld?: boolean;
    }>;
    readonly messages?: ReadonlyArray<{ readonly id: MessageId; readonly text: string }>;
    readonly turnItems?: ThreadStructure["turnItems"];
    readonly turnCapabilities?: Partial<OrchestrationV2ProviderCapabilities["turns"]>;
  }): ThreadStructure {
    return {
      thread: {
        id: THREAD_ID,
        projectId: ProjectId.make("project-bot"),
        title: "Bot",
        providerInstanceId: INSTANCE_ID,
        modelSelection: MODEL,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: PROVIDER_THREAD_ID,
        lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
        forkedFrom: null,
        createdBy: "user",
        creationSource: "web",
        createdAt: AT,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        deletedAt: null,
      },
      runs: options.runs.map((run) => ({
        id: run.id,
        threadId: THREAD_ID,
        ordinal: run.ordinal,
        providerInstanceId: INSTANCE_ID,
        modelSelection: MODEL,
        providerThreadId: PROVIDER_THREAD_ID,
        userMessageId: run.userMessageId,
        rootNodeId: null,
        activeAttemptId: null,
        status: run.status,
        ...(run.queueHeld ? { queueHeld: true } : {}),
        requestedAt: AT,
        startedAt: run.status === "preparing" || run.status === "queued" ? null : AT,
        completedAt: run.status === "completed" ? AT : null,
        checkpointId: null,
        contextHandoffId: null,
      })),
      attempts: [],
      nodes: [],
      subagents: [],
      providerSessions: [
        {
          id: SESSION_ID,
          driver: DRIVER,
          providerInstanceId: INSTANCE_ID,
          cwd: "/bot",
          model: MODEL.model,
          status: "running",
          capabilities: {
            ...baseCapabilities,
            turns: { ...baseCapabilities.turns, ...options.turnCapabilities },
          },
          lastError: null,
          createdAt: AT,
          updatedAt: AT,
        },
      ],
      providerThreads: [
        {
          id: PROVIDER_THREAD_ID,
          driver: DRIVER,
          providerInstanceId: INSTANCE_ID,
          providerSessionId: SESSION_ID,
          appThreadId: THREAD_ID,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          pendingBackgroundTasks: [],
          contextUsage: null,
          nativeMetadata: null,
          goal: null,
          createdAt: AT,
          updatedAt: AT,
        },
      ],
      providerTurns: [],
      runtimeRequests: [],
      messages: (options.messages ?? []).map((message) => ({
        id: message.id,
        threadId: THREAD_ID,
        runId: null,
        nodeId: null,
        role: "user" as const,
        text: message.text,
        attachments: [],
        streaming: false,
        createdBy: "user" as const,
        creationSource: "web" as const,
        createdAt: AT,
        updatedAt: AT,
      })),
      plans: [],
      turnItems: options.turnItems ?? [],
      checkpointScopes: [],
      checkpoints: [],
      contextHandoffs: [],
      contextTransfers: [],
      visibleTurnItems: [],
    };
  }

  it("steers when the shell is active before projection hydrates", () => {
    const runId = RunId.make("run-starting");
    expect(
      resolveBotComposerSendState({
        shell: makeShell("starting", runId),
        projection: null,
      }),
    ).toEqual({
      running: true,
      activeRunId: runId,
      canSteer: true,
      dispatchMode: "steer",
    });
  });

  it("ignores an older held queued run when resolving activeRunId and idle state", () => {
    const heldRunId = RunId.make("run-held");
    const runningRunId = RunId.make("run-running");
    const heldMsg = MessageId.make("msg-held");
    const runningMsg = MessageId.make("msg-running");

    expect(
      resolveBotComposerSendState({
        shell: makeShell("completed", null),
        projection: makeProjection({
          runs: [
            {
              id: heldRunId,
              ordinal: 1,
              userMessageId: heldMsg,
              status: "queued",
              queueHeld: true,
            },
          ],
        }),
      }),
    ).toEqual({
      running: false,
      activeRunId: null,
      canSteer: true,
      dispatchMode: "auto",
    });

    expect(
      resolveBotComposerSendState({
        shell: makeShell("running", runningRunId),
        projection: makeProjection({
          runs: [
            {
              id: heldRunId,
              ordinal: 1,
              userMessageId: heldMsg,
              status: "queued",
              queueHeld: true,
            },
            { id: runningRunId, ordinal: 2, userMessageId: runningMsg, status: "running" },
          ],
          messages: [{ id: runningMsg, text: "working" }],
        }),
      }),
    ).toEqual({
      running: true,
      activeRunId: runningRunId,
      canSteer: true,
      dispatchMode: "steer",
    });
  });

  it("ignores stale shell runtime when projection already shows that run finished", () => {
    const finishedRunId = RunId.make("run-finished");
    expect(
      resolveBotComposerSendState({
        shell: makeShell("running", finishedRunId),
        projection: makeProjection({
          runs: [
            {
              id: finishedRunId,
              ordinal: 1,
              userMessageId: MessageId.make("msg-finished"),
              status: "completed",
            },
          ],
        }),
      }),
    ).toEqual({
      running: false,
      activeRunId: null,
      canSteer: true,
      dispatchMode: "auto",
    });
  });

  it("steers unprojected rapid sends and queues when steering is genuinely blocked", () => {
    const activeRunId = RunId.make("run-active");
    const userMsgId = MessageId.make("msg-user");
    const idleProjection = makeProjection({
      runs: [
        { id: RunId.make("run-done"), ordinal: 1, userMessageId: userMsgId, status: "completed" },
      ],
      messages: [{ id: userMsgId, text: "done" }],
    });

    expect(
      resolveBotComposerSendState({
        shell: makeShell("completed", null),
        projection: idleProjection,
        pendingMessages: [{ id: "msg-rapid-1", text: "first rapid send" }],
      }),
    ).toMatchObject({ running: true, canSteer: true, dispatchMode: "steer" });

    // Once that message is already projected, it no longer keeps an idle thread marked running.
    expect(
      resolveBotComposerSendState({
        shell: makeShell("completed", null),
        projection: idleProjection,
        pendingMessages: [{ id: userMsgId, text: "done" }],
      }),
    ).toMatchObject({ running: false, dispatchMode: "auto" });

    // Non-steerable provider queues instead of attempting to steer.
    expect(
      resolveBotComposerSendState({
        shell: makeShell("running", activeRunId),
        projection: makeProjection({
          runs: [{ id: activeRunId, ordinal: 1, userMessageId: userMsgId, status: "running" }],
          turnCapabilities: {
            supportsActiveSteering: false,
            supportsSteeringByInterruptRestart: false,
          },
        }),
      }),
    ).toMatchObject({ running: true, canSteer: false, dispatchMode: "queue" });

    // Explicit /compact and auto-compaction without activeSteeringDuringCompaction queue.
    expect(
      resolveBotComposerSendState({
        shell: makeShell("running", activeRunId),
        projection: makeProjection({
          runs: [{ id: activeRunId, ordinal: 1, userMessageId: userMsgId, status: "running" }],
          messages: [{ id: userMsgId, text: "/compact" }],
        }),
      }),
    ).toMatchObject({ running: true, canSteer: false, dispatchMode: "queue" });

    const autoCompactionItem: ThreadStructure["turnItems"][number] = {
      id: TurnItemId.make("compact-1"),
      threadId: THREAD_ID,
      runId: activeRunId,
      nodeId: null,
      providerThreadId: PROVIDER_THREAD_ID,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2,
      status: "running",
      title: null,
      startedAt: AT,
      completedAt: null,
      updatedAt: AT,
      type: "compaction",
      driver: DRIVER,
    };
    expect(
      resolveBotComposerSendState({
        shell: makeShell("running", activeRunId),
        projection: makeProjection({
          runs: [{ id: activeRunId, ordinal: 1, userMessageId: userMsgId, status: "running" }],
          messages: [{ id: userMsgId, text: "regular prompt" }],
          turnItems: [autoCompactionItem],
          turnCapabilities: { activeSteeringDuringCompaction: false },
        }),
      }),
    ).toMatchObject({ running: true, canSteer: false, dispatchMode: "queue" });

    expect(
      resolveBotComposerSendState({
        shell: makeShell("running", activeRunId),
        projection: makeProjection({
          runs: [{ id: activeRunId, ordinal: 1, userMessageId: userMsgId, status: "running" }],
          messages: [{ id: userMsgId, text: "regular prompt" }],
          turnItems: [autoCompactionItem],
          turnCapabilities: { activeSteeringDuringCompaction: true },
        }),
      }),
    ).toMatchObject({ running: true, canSteer: true, dispatchMode: "steer" });
  });
});

describe("shared paired bot state atom factories", () => {
  const mbp4 = EnvironmentId.make("environment-mbp4");
  const mbp3 = EnvironmentId.make("environment-mbp3");
  const extra = EnvironmentId.make("environment-extra");

  it("derives connected IDs, newest peer snapshots, work sources, token support, workspace root, and bot IDs with identity stability", () => {
    const registry = AtomRegistry.make();
    const catalogAtom = Atom.make<EnvironmentCatalogState>({
      entries: new Map([
        [
          mbp4,
          {
            enabled: true,
            target: { _tag: "PrimaryConnectionTarget", label: "MBP4" },
          },
        ],
        [
          mbp3,
          {
            enabled: true,
            target: { _tag: "RemoteConnectionTarget", label: "MBP3" },
          },
        ],
        [
          extra,
          {
            enabled: false,
            target: { _tag: "RemoteConnectionTarget", label: "Extra" },
          },
        ],
      ]),
    } as unknown as EnvironmentCatalogState);

    const connByEnv = new Map([
      [mbp4, Atom.make(AsyncResult.success({ phase: "connected" }))],
      [mbp3, Atom.make(AsyncResult.success({ phase: "disconnected" }))],
      [extra, Atom.make(AsyncResult.success({ phase: "connected" }))],
    ]);

    const configByEnv = new Map([
      [
        mbp4,
        Atom.make<Pick<ServerConfig, "bot" | "environment"> | null>({
          bot: { threadId: botThreadId(mbp4), workspaceRoot: "/bot-mbp4" },
          environment: { capabilities: { botTokenUsage: false } },
        } as unknown as Pick<ServerConfig, "bot" | "environment">),
      ],
      [
        mbp3,
        Atom.make<Pick<ServerConfig, "bot" | "environment"> | null>({
          bot: { threadId: botThreadId(mbp3), workspaceRoot: "/bot-mbp3" },
          environment: { capabilities: { botTokenUsage: false } },
        } as unknown as Pick<ServerConfig, "bot" | "environment">),
      ],
    ]);

    const statusByEnv = new Map([
      [
        mbp4,
        Atom.make<BotSyncStatus | null>({
          enabled: true,
          environmentId: mbp4,
          peerEnvironmentId: mbp3,
          peerLabel: "MBP3",
          role: "primary",
        } as unknown as BotSyncStatus),
      ],
      [mbp3, Atom.make<BotSyncStatus | null>(null)],
    ]);

    const olderSnapshot: BotPeerWorkSnapshot = {
      version: 1,
      sourceEnvironmentId: mbp3,
      sourceMachineLabel: "MBP3",
      capturedAt: "2026-12-21T01:00:00.000Z",
      contentHash: "a".repeat(64),
      agents: [],
      tokenItems: [],
      tokenBuckets: [],
      pricing: "fresh",
    };
    const newerSnapshot: BotPeerWorkSnapshot = {
      ...olderSnapshot,
      capturedAt: "2026-12-21T02:00:00.000Z",
      contentHash: "b".repeat(64),
    };
    const peerWorkByEnv = new Map([
      [mbp4, Atom.make<ReadonlyArray<BotPeerWorkSnapshot>>([newerSnapshot])],
      [mbp3, Atom.make<ReadonlyArray<BotPeerWorkSnapshot>>([olderSnapshot])],
    ]);

    const shellGroupByEnv = new Map([
      [mbp4, Atom.make({ group: { id: "group-mbp4", name: "Bot" } })],
      [mbp3, Atom.make({ group: { id: "group-mbp3", name: "Bot" } })],
    ]);
    const peerDelegationShell = { id: "child-on-mbp3" } as unknown as OrchestrationV2ThreadShell;
    const subagentsByEnv = new Map([
      [mbp4, Atom.make<ReadonlyArray<OrchestrationV2ThreadShell>>([])],
      [mbp3, Atom.make<ReadonlyArray<OrchestrationV2ThreadShell>>([peerDelegationShell])],
    ]);

    const connectedAtom = createConnectedEnvironmentIdsAtom({
      catalogValueAtom: catalogAtom,
      connectionStateAtom: (id) => connByEnv.get(id)!,
    });
    const peersAtom = createPairedBotPeersAtom({
      catalogValueAtom: catalogAtom,
      serverConfigValueAtom: (id) => configByEnv.get(id) ?? Atom.make(null),
      botSyncStatusValueAtom: (id) => statusByEnv.get(id) ?? Atom.make(null),
    });
    const snapshotsAtom = createPairedBotPeerWorkSnapshotsAtom({
      pairedBotPeersAtom: peersAtom,
      peerWorkValueAtom: (id) => peerWorkByEnv.get(id) ?? Atom.make([]),
    });
    const workSourcesAtom = createPairedBotWorkSourcesAtom({
      pairedBotPeersAtom: peersAtom,
      connectedEnvironmentIdsAtom: connectedAtom,
      pairedBotPeerWorkSnapshotsAtom: snapshotsAtom,
      quietThreadShellAtom: (ref: ScopedThreadRef) =>
        shellGroupByEnv.get(ref.environmentId) ?? Atom.make(null),
      descendantSubagentsAtom: (ref: ScopedThreadRef) =>
        subagentsByEnv.get(ref.environmentId) ?? Atom.make([]),
    });
    const tokensSupportedAtom = createPairedBotTokensSupportedAtom({
      pairedBotPeersAtom: peersAtom,
      pairedBotPeerWorkSnapshotsAtom: snapshotsAtom,
      serverConfigValueAtom: (id) => configByEnv.get(id) ?? Atom.make(null),
    });
    const workspaceRootAtom = createBotWorkspaceRootAtom({
      serverConfigValueAtom: (id) => configByEnv.get(id) ?? Atom.make(null),
    });
    const botIdsAtom = createBotEnvironmentIdsAtom({
      catalogValueAtom: catalogAtom,
      serverConfigValueAtom: (id) => configByEnv.get(id) ?? Atom.make(null),
    });

    const target = { environmentId: mbp4, threadId: botThreadId(mbp4) };

    const connectedFirst = registry.get(connectedAtom);
    expect([...connectedFirst]).toEqual([mbp4]);
    const snapshotsFirst = registry.get(snapshotsAtom(target));
    expect(snapshotsFirst).toEqual([newerSnapshot]);
    const workFirst = registry.get(workSourcesAtom(target));
    expect([...workFirst.botGroupIds].sort()).toEqual(["group-mbp3", "group-mbp4"]);
    expect(workFirst.peerDelegations).toHaveLength(1);
    expect(workFirst.peerDelegations[0]?.shells).toEqual([peerDelegationShell]);
    expect(registry.get(tokensSupportedAtom(target))).toBe(true);
    expect(registry.get(workspaceRootAtom(mbp4))).toBe("/bot-mbp4");
    expect(registry.get(botIdsAtom)).toEqual([mbp4, mbp3]);

    // Triggering an equivalent update preserves set/object references.
    registry.set(connByEnv.get(mbp4)!, AsyncResult.success({ phase: "connected" }));
    expect(registry.get(connectedAtom)).toBe(connectedFirst);
    expect(registry.get(workSourcesAtom(target))).toBe(workFirst);
  });
});
