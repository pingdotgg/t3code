import {
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { forkQuestionsPrompt } from "./forkBots.ts";
import { applyOrchestrationV2ProjectionEvent } from "./orchestrationV2Projection.ts";

const now = DateTime.makeUnsafe("2026-11-23T00:00:00.000Z");
const later = DateTime.makeUnsafe("2026-11-23T01:00:00.000Z");
const threadId = ThreadId.make("thread-bot");
const projection = {
  thread: {
    id: threadId,
    projectId: ProjectId.make("project-bot"),
    title: "Needs you",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  },
  runs: [],
  attempts: [],
  nodes: [],
  subagents: [],
  providerSessions: [],
  providerThreads: [],
  providerTurns: [],
  runtimeRequests: [],
  messages: [],
  plans: [],
  turnItems: [],
  checkpointScopes: [],
  checkpoints: [],
  contextHandoffs: [],
  contextTransfers: [],
  visibleTurnItems: [],
  updatedAt: now,
} as OrchestrationV2ThreadProjection;

const botSet = (botId: string | null) =>
  ({
    id: `event-bot-${botId}`,
    type: "thread.bot-set",
    threadId,
    occurredAt: later,
    payload: { ...projection.thread, botId, updatedAt: later },
  }) as OrchestrationV2DomainEvent;

describe("thread.bot-set", () => {
  it("sets and clears the bot without counting as activity", () => {
    const set = applyOrchestrationV2ProjectionEvent(projection, botSet("coordinator"));
    expect(set?.thread.botId).toBe("coordinator");
    expect(set?.updatedAt).toEqual(now);
    const cleared = applyOrchestrationV2ProjectionEvent(set!, botSet(null));
    expect(cleared?.thread.botId).toBeNull();
  });
});

describe("forkQuestionsPrompt", () => {
  it("starts a session in a bot's thread, and works through questions anywhere else", () => {
    expect(forkQuestionsPrompt("cfo")).toBe("/here");
    expect(forkQuestionsPrompt(null)).toBe("/q");
    expect(forkQuestionsPrompt(undefined)).toBe("/q");
  });
});
