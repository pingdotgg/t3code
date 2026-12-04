import {
  CHAT_THREAD_TAG,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { filterChatModeQueuedRuns } from "./chatModeQueuedRuns.ts";
import { applyOrchestrationV2ProjectionEvent } from "../state/orchestrationV2Projection.ts";
import { createEnvironmentThreadDetailAtoms } from "../state/threadDetail.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "../state/threadState.ts";
import {
  deriveThreadQueueWorkflowState,
  getUserQueuedThreadRuns,
} from "../state/threadWorkflows.ts";

const ENV_ID = EnvironmentId.make("env:chat-queued");
const PROJECT_ID = ProjectId.make("project:chat-queued");
const THREAD_ID = ThreadId.make("thread:chat-queued");
const INSTANCE_ID = ProviderInstanceId.make("codex");
const MODEL = { instanceId: INSTANCE_ID, model: "gpt-5.4" };
const NOW = DateTime.makeUnsafe("2026-12-04T00:00:00.000Z");

const makeRun = (
  id: string,
  ordinal: number,
  userMessageId: string,
  overrides: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run => ({
  id: RunId.make(id),
  threadId: THREAD_ID,
  ordinal,
  providerInstanceId: INSTANCE_ID,
  modelSelection: MODEL,
  providerThreadId: null,
  userMessageId: MessageId.make(userMessageId),
  rootNodeId: NodeId.make(`node:${id}`),
  activeAttemptId: null,
  status: "queued",
  queuePosition: ordinal,
  requestedAt: NOW,
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

const makeUserMessage = (
  id: string,
  runId: string,
  text: string,
  overrides: Partial<OrchestrationV2ConversationMessage> = {},
): OrchestrationV2ConversationMessage => ({
  id: MessageId.make(id),
  threadId: THREAD_ID,
  runId: RunId.make(runId),
  nodeId: NodeId.make(`node:${runId}`),
  role: "user",
  createdBy: "user",
  creationSource: "web",
  text,
  attachments: [],
  streaming: false,
  createdAt: NOW,
  updatedAt: NOW,
  ...overrides,
});

const makeProjection = (options: {
  readonly tags?: ReadonlyArray<string>;
  readonly runs?: ReadonlyArray<OrchestrationV2Run>;
  readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
}): OrchestrationV2ThreadProjection => ({
  thread: {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Chat Queued Runs",
    providerInstanceId: INSTANCE_ID,
    modelSelection: MODEL,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    ...(options.tags === undefined ? {} : { tags: [...options.tags] }),
    activeProviderThreadId: null,
    lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  },
  runs: [...(options.runs ?? [])],
  attempts: [],
  nodes: [],
  subagents: [],
  providerSessions: [],
  providerThreads: [],
  providerTurns: [],
  runtimeRequests: [],
  messages: [...(options.messages ?? [])],
  plans: [],
  turnItems: [],
  checkpointScopes: [],
  checkpoints: [],
  contextHandoffs: [],
  contextTransfers: [],
  visibleTurnItems: [],
  updatedAt: NOW,
});

describe("Chat mode queued runs filtering", () => {
  it("hides server-filtered internal queued runs in Chat mode while preserving held state", () => {
    const activeRun = makeRun("run:active", 1, "msg:user:active", { status: "running" });
    const prWatchRun = makeRun("run:pr-watch", 2, "msg:pr-watch-1", { queueHeld: true });
    const delegatedRun = makeRun("run:delegated", 3, "msg:delegated-1");
    const projection = makeProjection({
      tags: [CHAT_THREAD_TAG],
      runs: [activeRun, prWatchRun, delegatedRun],
      // On t3:chat threads, ChatFilter strips hidden internal user messages from projection.messages.
      messages: [makeUserMessage("msg:user:active", "run:active", "Watch this PR")],
    });

    expect(getUserQueuedThreadRuns(projection)).toEqual([]);

    const workflow = deriveThreadQueueWorkflowState(projection);
    expect(workflow.activeRun?.id).toBe(activeRun.id);
    expect(workflow.queuedRuns).toEqual([]);
    expect(workflow.isHeld).toBe(true);

    const ref = { environmentId: ENV_ID, threadId: THREAD_ID };
    const stateAtom = Atom.make(
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(projection) }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
    const registry = AtomRegistry.make();
    try {
      expect(registry.get(details.queuedCountAtom(ref))).toBe(0);
      expect(registry.get(details.queueWorkflowAtom(ref))?.queuedRuns).toEqual([]);
    } finally {
      registry.dispose();
    }
  });

  it("keeps real human-queued messages visible alongside server-filtered internal runs in Chat mode", () => {
    const activeRun = makeRun("run:active", 1, "msg:user:active", { status: "running" });
    const prWatchRun = makeRun("run:pr-watch", 2, "msg:pr-watch-1");
    const humanQueuedRun = makeRun("run:human-queued", 3, "msg:user:queued");
    const humanQueuedMessage = makeUserMessage(
      "msg:user:queued",
      "run:human-queued",
      "Check the failing test next",
    );
    const projection = makeProjection({
      tags: [CHAT_THREAD_TAG],
      runs: [activeRun, prWatchRun, humanQueuedRun],
      messages: [
        makeUserMessage("msg:user:active", "run:active", "Start work"),
        humanQueuedMessage,
      ],
    });

    expect(getUserQueuedThreadRuns(projection).map((run) => run.id)).toEqual([humanQueuedRun.id]);

    const workflow = deriveThreadQueueWorkflowState(projection);
    expect(workflow.queuedRuns.map(({ run, text }) => [run.id, text])).toEqual([
      [humanQueuedRun.id, "Check the failing test next"],
    ]);

    const ref = { environmentId: ENV_ID, threadId: THREAD_ID };
    const stateAtom = Atom.make(
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(projection) }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
    const registry = AtomRegistry.make();
    try {
      expect(registry.get(details.queuedCountAtom(ref))).toBe(1);
      expect(registry.get(details.queueWorkflowAtom(ref))?.queuedRuns.map((q) => q.text)).toEqual([
        "Check the failing test next",
      ]);
    } finally {
      registry.dispose();
    }
  });

  it("ignores live internal run.created events without message.updated and reveals human runs once their message lands", () => {
    const initial = makeProjection({
      tags: [CHAT_THREAD_TAG],
      runs: [makeRun("run:active", 1, "msg:user:active", { status: "running" })],
      messages: [makeUserMessage("msg:user:active", "run:active", "Start work")],
    });

    const ref = { environmentId: ENV_ID, threadId: THREAD_ID };
    const stateAtom = Atom.make(
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(initial) }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
    const queueAtom = details.queueWorkflowAtom(ref);
    const countAtom = details.queuedCountAtom(ref);
    const registry = AtomRegistry.make();
    try {
      registry.mount(queueAtom);
      registry.mount(countAtom);

      let projection = initial;
      const apply = (event: Parameters<typeof applyOrchestrationV2ProjectionEvent>[1]) => {
        projection = applyOrchestrationV2ProjectionEvent(projection, event)!;
        registry.set(
          stateAtom,
          AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(projection) }),
        );
      };

      // Server ChatStream forwards run.created for a PR-watch wake but filters out its message.updated.
      apply({
        id: EventId.make("ev:1"),
        type: "run.created",
        threadId: THREAD_ID,
        occurredAt: NOW,
        payload: makeRun("run:pr-watch", 2, "msg:pr-watch-1"),
      });
      expect(registry.get(countAtom)).toBe(0);
      expect(registry.get(queueAtom)?.queuedRuns).toEqual([]);

      // A real human follow-up emits run.created followed by message.updated.
      const humanRun = makeRun("run:human-queued", 3, "msg:user:queued");
      const humanMessage = makeUserMessage("msg:user:queued", "run:human-queued", "Ship after CI");
      apply({
        id: EventId.make("ev:2"),
        type: "run.created",
        threadId: THREAD_ID,
        occurredAt: NOW,
        payload: humanRun,
      });
      expect(registry.get(countAtom)).toBe(0);

      apply({
        id: EventId.make("ev:3"),
        type: "message.updated",
        threadId: THREAD_ID,
        occurredAt: NOW,
        payload: humanMessage,
      });
      expect(registry.get(countAtom)).toBe(1);
      expect(registry.get(queueAtom)?.queuedRuns.map(({ run, text }) => [run.id, text])).toEqual([
        [humanRun.id, "Ship after CI"],
      ]);
    } finally {
      registry.dispose();
    }
  });

  it("preserves Classic mode queued run fallback and notification hiding unchanged", () => {
    const missingMessageRun = makeRun("run:classic-pending", 2, "msg:classic-pending");
    const notificationRun = makeRun("run:classic-notif", 3, "msg:classic-notif");
    const projection = makeProjection({
      tags: [],
      runs: [
        makeRun("run:active", 1, "msg:user:active", { status: "running" }),
        missingMessageRun,
        notificationRun,
      ],
      messages: [
        makeUserMessage("msg:user:active", "run:active", "Classic start"),
        makeUserMessage("msg:classic-notif", "run:classic-notif", "PR checks passed", {
          createdBy: "system",
          notification: {
            source: { kind: "monitor" },
            outcome: "updated",
            summary: "PR checks passed",
          },
        }),
      ],
    });

    expect(getUserQueuedThreadRuns(projection).map((run) => run.id)).toEqual([
      missingMessageRun.id,
    ]);
    const workflow = deriveThreadQueueWorkflowState(projection);
    expect(workflow.queuedRuns.map(({ run, text }) => [run.id, text])).toEqual([
      [missingMessageRun.id, "Queued message"],
    ]);

    const ref = { environmentId: ENV_ID, threadId: THREAD_ID };
    const stateAtom = Atom.make(
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(projection) }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
    const registry = AtomRegistry.make();
    try {
      expect(registry.get(details.queuedCountAtom(ref))).toBe(1);
    } finally {
      registry.dispose();
    }
  });

  it("recomputes queuedCountAtom only when Chat tag membership changes and not on unrelated thread edits", () => {
    const missingMessageRun = makeRun("run:queued", 2, "msg:hidden");
    const classicProjection = makeProjection({
      tags: [],
      runs: [makeRun("run:active", 1, "msg:user:active", { status: "running" }), missingMessageRun],
      messages: [makeUserMessage("msg:user:active", "run:active", "Start")],
    });
    const ref = { environmentId: ENV_ID, threadId: THREAD_ID };
    const stateAtom = Atom.make(
      AsyncResult.success({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        data: Option.some(classicProjection),
      }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
    const countAtom = details.queuedCountAtom(ref);
    const registry = AtomRegistry.make();
    try {
      registry.mount(countAtom);
      expect(registry.get(countAtom)).toBe(1);

      // Unrelated thread metadata updates keep the same Chat status and count.
      const renamedProjection: OrchestrationV2ThreadProjection = {
        ...classicProjection,
        thread: { ...classicProjection.thread, title: "Renamed thread" },
      };
      registry.set(
        stateAtom,
        AsyncResult.success({
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          data: Option.some(renamedProjection),
        }),
      );
      expect(registry.get(countAtom)).toBe(1);

      // Flipping to a Chat thread invalidates queuedCountAtom via isChatThread(projection.thread).
      const chatProjection: OrchestrationV2ThreadProjection = {
        ...renamedProjection,
        thread: { ...renamedProjection.thread, tags: [CHAT_THREAD_TAG] },
      };
      registry.set(
        stateAtom,
        AsyncResult.success({
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          data: Option.some(chatProjection),
        }),
      );
      expect(registry.get(countAtom)).toBe(0);
    } finally {
      registry.dispose();
    }
  });

  it("filterChatModeQueuedRuns short-circuits empty runs and non-Chat threads", () => {
    const queued = [makeRun("run:q1", 2, "msg:missing")];
    const classicProjection = makeProjection({ tags: [], runs: queued, messages: [] });
    const chatProjection = makeProjection({ tags: [CHAT_THREAD_TAG], runs: queued, messages: [] });

    expect(filterChatModeQueuedRuns(classicProjection, queued)).toBe(queued);
    expect(filterChatModeQueuedRuns(chatProjection, [])).toEqual([]);
    expect(filterChatModeQueuedRuns(chatProjection, queued)).toEqual([]);
  });
});
