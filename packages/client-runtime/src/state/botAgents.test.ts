import {
  botThreadId,
  EnvironmentId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type BotPeerWorkSnapshot,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { scopeThreadRef } from "../environment/index.ts";
import { deriveBotWorkAgents, orderBotQuestionsForTimeline } from "./botAgents.ts";
import { botQuestionsByMessage, parseBotQuestionGroups, type BotQuestion } from "./botWork.ts";
import type { EnvironmentThreadShell } from "./models.ts";

const envPrimary = EnvironmentId.make("environment-mbp4");
const envPeer = EnvironmentId.make("environment-mbp3");
const botThreadPrimary = botThreadId(envPrimary);
const botThreadPeer = botThreadId(envPeer);
const instanceId = ProviderInstanceId.make("claudeAgent");
const projectId = ProjectId.make("project-1");

const utc = (iso: string) => DateTime.makeUnsafe(iso);

function makeThreadShell(input: {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly title: string;
  readonly updatedAt: string;
  readonly connectionPhase?: EnvironmentThreadShell["connectionPhase"];
  readonly groupId?: string;
  readonly createdBy?: OrchestrationV2ThreadShell["createdBy"];
  readonly creationSource?: OrchestrationV2ThreadShell["creationSource"];
  readonly parentThreadId?: ThreadId | null;
  readonly relationshipToParent?: "subagent" | null;
  readonly delegatedFrom?: OrchestrationV2ThreadShell["delegatedFrom"];
  readonly settledOverride?: "settled" | "active" | null;
  readonly settledAt?: string | null;
  readonly activeRunId?: RunId | null;
}): EnvironmentThreadShell {
  const source: OrchestrationV2ThreadShell = {
    id: input.id,
    projectId,
    title: input.title,
    modelSelection: { instanceId, model: "claude-opus-4-6" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "feat/test",
    worktreePath: null,
    lineage: {
      rootThreadId: input.parentThreadId ?? input.id,
      parentThreadId: input.parentThreadId ?? null,
      relationshipToParent: input.relationshipToParent ?? null,
    },
    forkedFrom: null,
    delegatedFrom: input.delegatedFrom ?? null,
    createdBy: input.createdBy ?? "agent",
    creationSource: input.creationSource ?? "mcp",
    createdAt: utc(input.updatedAt),
    updatedAt: utc(input.updatedAt),
    archivedAt: null,
    settledOverride: input.settledOverride ?? null,
    settledAt: input.settledAt ? utc(input.settledAt) : null,
    activeRunId: input.activeRunId ?? null,
    latestRunId: null,
    latestRunStatus: "completed",
    latestRunCompletedAt: utc(input.updatedAt),
    latestRunError: null,
    lastVisitedAt: null,
    pendingApprovalCount: 0,
    pendingUserInputCount: 0,
    pendingSecretRequestCount: 0,
    pendingLinkRequestCount: 0,
    pendingFeedbackRequestCount: 0,
    pendingHandoffRequestCount: 0,
    pendingBackgroundTasks: [],
    queuedRunCount: 0,
    pullRequests: [],
    group: input.groupId ? { id: input.groupId, title: "Bot" } : null,
    snoozedUntil: null,
    wokeAt: null,
    goal: null,
    deliveryStatus: null,
  } as unknown as OrchestrationV2ThreadShell;

  return {
    environmentId: input.environmentId,
    connectionPhase: input.connectionPhase ?? "connected",
    id: input.id,
    projectId,
    title: input.title,
    modelSelection: source.modelSelection,
    runtimeMode: source.runtimeMode,
    interactionMode: source.interactionMode,
    branch: source.branch,
    worktreePath: null,
    createdAt: input.updatedAt,
    updatedAt: input.updatedAt,
    archivedAt: null,
    settledOverride: input.settledOverride ?? null,
    settledAt: input.settledAt ?? null,
    lastVisitedAt: null,
    runtime: {
      status: input.activeRunId ? "running" : "completed",
      activeRunId: input.activeRunId ?? null,
      providerInstanceId: instanceId,
      providerName: "claudeAgent",
      lastError: null,
      updatedAt: input.updatedAt,
    },
    latestRun: {
      id: RunId.make("run-1"),
      status: input.activeRunId ? "running" : "completed",
      completedAt: input.activeRunId ? null : input.updatedAt,
    },
    pendingApprovalCount: 0,
    pendingUserInputCount: 0,
    pendingSecretRequestCount: 0,
    pendingLinkRequestCount: 0,
    pendingFeedbackRequestCount: 0,
    pendingHandoffRequestCount: 0,
    pendingBackgroundTasks: [],
    queuedRunCount: 0,
    pullRequests: [],
    group: source.group,
    snoozedUntil: null,
    wokeAt: null,
    goal: null,
    deliveryStatus: null,
    source,
  } as unknown as EnvironmentThreadShell;
}

describe("deriveBotWorkAgents", () => {
  it("deduplicates tasks against thread shells, merges offline synced snapshots, and sorts newest first", () => {
    const localChildId = ThreadId.make("thread-child-local");
    const launchedId = ThreadId.make("thread-launched");
    const offlineSyncedId = ThreadId.make("thread-offline-peer");
    const subagentNodeId = NodeId.make("subagent-1");

    const localChildShell = makeThreadShell({
      environmentId: envPrimary,
      id: localChildId,
      title: "Delegated fix",
      updatedAt: "2026-12-21T02:00:00.000Z",
      parentThreadId: botThreadPrimary,
      relationshipToParent: "subagent",
      groupId: "group-bot",
    });

    const launchedShell = makeThreadShell({
      environmentId: envPrimary,
      id: launchedId,
      title: "Launched PR work",
      updatedAt: "2026-12-21T03:00:00.000Z",
      groupId: "group-bot",
      activeRunId: RunId.make("run-live"),
    });

    const subagent: OrchestrationV2Subagent = {
      id: subagentNodeId,
      threadId: botThreadPrimary,
      runId: RunId.make("run-bot"),
      parentNodeId: null,
      origin: "t3_delegate",
      childThreadId: localChildId,
      title: "Delegated fix",
      role: "implementation",
      status: "completed",
      model: "claude-opus-4-6",
      executedModel: "claude-opus-4-6",
      startedAt: utc("2026-12-21T01:50:00.000Z"),
      completedAt: utc("2026-12-21T02:00:00.000Z"),
      updatedAt: utc("2026-12-21T02:00:00.000Z"),
    } as unknown as OrchestrationV2Subagent;

    const snapshot: BotPeerWorkSnapshot = {
      version: 1,
      sourceEnvironmentId: envPeer,
      sourceMachineLabel: "MBP3",
      capturedAt: "2026-12-21T02:30:00.000Z",
      contentHash: "a".repeat(64),
      agents: [
        {
          key: `thread:${envPeer}:${offlineSyncedId}`,
          kind: "thread",
          environmentId: envPeer,
          threadId: offlineSyncedId,
          subagentId: null,
          title: "Offline peer agent",
          group: "finished",
          status: "ready",
          model: "gpt-5.4",
          projectTitle: "t3code",
          machineLabel: "MBP3",
          startedAt: null,
          activityAt: "2026-12-21T02:30:00.000Z",
          settledAt: null,
          pullRequest: null,
        },
        // Already covered live on primary; must be deduplicated out.
        {
          key: `task:${subagentNodeId}`,
          kind: "task",
          environmentId: envPrimary,
          threadId: localChildId,
          subagentId: subagentNodeId,
          title: "Duplicate task",
          group: "finished",
          status: "completed",
          model: "claude-opus-4-6",
          projectTitle: "t3code",
          machineLabel: "MBP4",
          startedAt: null,
          activityAt: "2026-12-21T02:00:00.000Z",
          settledAt: null,
          pullRequest: null,
        },
      ],
      tokenItems: [],
      tokenBuckets: [],
      pricing: "fresh",
    };

    const result = deriveBotWorkAgents({
      botRef: scopeThreadRef(envPrimary, botThreadPrimary),
      shells: [localChildShell, launchedShell],
      projection: { runs: [], subagents: [subagent] },
      subagentShells: [localChildShell.source],
      reopenedRemoteTasks: new Set(),
      pairedWork: {
        peers: [
          { environmentId: envPrimary, threadId: botThreadPrimary, peerLabel: null },
          { environmentId: envPeer, threadId: botThreadPeer, peerLabel: "MBP3" },
        ],
        botGroupIds: new Set(["group-bot"]),
        peerDelegations: [],
        connectedEnvironmentIds: new Set([envPrimary]),
        peerWorkSnapshots: [snapshot],
      },
    });

    expect(result.agents.map((entry) => [entry.kind, entry.group])).toEqual([
      ["thread", "running"],
      ["synced", "finished"],
      ["task", "finished"],
    ]);
    expect(result.agents[0]?.key).toBe(`thread:${envPrimary}:${launchedId}`);
    expect(result.threadsById.get(launchedId)).toBe(launchedShell);
    expect(result.tasksById.get(subagentNodeId)?.row.childThreadId).toBe(localChildId);
    expect(result.tasksById.get(localChildId)?.row.childThreadId).toBe(localChildId);
  });
});

const time = (minute: number) =>
  DateTime.makeUnsafe(`2026-12-20T10:${String(minute).padStart(2, "0")}:00.000Z`);

const row = (id: string, runId: string, minute: number, fields: Record<string, unknown>) => ({
  item: {
    id,
    runId,
    ordinal: minute,
    status: "completed",
    providerTurnId: `turn-${runId}`,
    nativeItemRef: null,
    startedAt: time(minute),
    updatedAt: time(minute),
    ...fields,
  } as unknown as OrchestrationV2TurnItem,
});

const sent = (id: string, runId: string, minute: number, text: string, final = false) =>
  row(id, runId, minute, {
    type: "dynamic_tool",
    toolName: "mcp__t3-code__send_message",
    nativeItemRef: { driver: "claudeAgent", nativeId: `toolu_${id}`, strength: "strong" },
    output: { sentMessage: text, emotion: { label: "thinking" }, final },
  });

const reply = (id: string, runId: string, minute: number, text: string) =>
  row(id, runId, minute, { type: "assistant_message", messageId: `message-${id}`, text });

const makeQuestion = (
  id: number,
  overrides: Partial<BotQuestion> & Pick<BotQuestion, "status" | "askedAt">,
): BotQuestion => ({
  id,
  text: `Question ${id}`,
  options: ["Option A", "Option B"],
  recommended: "Option A",
  reason: null,
  answer: overrides.status === "answered" ? "Option A" : null,
  resolvedAt: null,
  closeReason: null,
  ...overrides,
});

describe("orderBotQuestionsForTimeline", () => {
  it("orders answered, cancelled, and pending questions chronologically with deterministic id tie-breaks", () => {
    const groups = parseBotQuestionGroups(
      JSON.stringify({
        version: 1,
        questions: [
          makeQuestion(10, {
            status: "answered",
            askedAt: "2026-12-20T10:05:00.000Z",
            resolvedAt: "2026-12-20T10:15:00.000Z",
            answer: "Option B",
            messageToolUseId: "toolu_multi",
          }),
          makeQuestion(11, {
            status: "cancelled",
            askedAt: "2026-12-20T10:05:00.000Z",
            resolvedAt: "2026-12-20T10:16:00.000Z",
            closeReason: "Superseded",
            messageToolUseId: "toolu_multi",
          }),
          makeQuestion(12, {
            status: "pending",
            askedAt: "2026-12-20T10:05:00.000Z",
            messageToolUseId: "toolu_multi",
          }),
          makeQuestion(2, {
            status: "cancelled",
            askedAt: "2026-12-20T10:01:00.000Z",
            resolvedAt: "2026-12-20T10:02:00.000Z",
            closeReason: "No longer needed",
            messageToolUseId: "toolu_early",
          }),
          makeQuestion(9, {
            status: "answered",
            askedAt: "2026-12-20T10:05:00.000Z",
            resolvedAt: "2026-12-20T10:20:00.000Z",
            answer: "Option A",
            messageToolUseId: "toolu_multi",
          }),
        ],
      }),
    );

    expect(groups).not.toBeNull();
    const ordered = orderBotQuestionsForTimeline(groups!);
    expect(ordered.map((question) => [question.id, question.status])).toEqual([
      [2, "cancelled"],
      [9, "answered"],
      [10, "answered"],
      [11, "cancelled"],
      [12, "pending"],
    ]);

    const rows = [
      sent("early", "run-1", 1, "Cancelled early question"),
      sent("multi", "run-2", 5, "Multiple questions in one message", true),
      reply("multi-settled", "run-2", 5, "Multiple questions in one message"),
    ];
    const byMessage = botQuestionsByMessage({
      questions: ordered,
      rows,
      history: { hasMoreHistory: false },
    });

    expect([...byMessage].map(([itemId, items]) => [itemId, items.map((q) => q.id)])).toEqual([
      ["early", [2]],
      ["multi-settled", [9, 10, 11, 12]],
    ]);
  });

  it("handles string ids and invalid timestamps without throwing", () => {
    const groups = parseBotQuestionGroups(
      JSON.stringify({
        version: 1,
        questions: [
          {
            ...makeQuestion(1, { status: "pending", askedAt: "not-a-date" }),
            id: "b-question",
          },
          {
            ...makeQuestion(2, {
              status: "answered",
              askedAt: "not-a-date",
              resolvedAt: "2026-12-20T10:20:00.000Z",
            }),
            id: "a-question",
          },
        ],
      }),
    );

    expect(orderBotQuestionsForTimeline(groups!).map((question) => question.id)).toEqual([
      "a-question",
      "b-question",
    ]);
  });
});
