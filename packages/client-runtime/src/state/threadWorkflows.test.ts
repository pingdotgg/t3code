import { describe, expect, it } from "vite-plus/test";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  canForkProjectedAssistantItem,
  deriveThreadQueueWorkflowState,
  resolveLatestMergeBackRun,
  threadCanSteer,
  threadSupportsProviderHandoff,
} from "./threadWorkflows.ts";

const capabilities = (input?: {
  readonly queued?: boolean;
  readonly steer?: boolean;
  readonly restartSteer?: boolean;
  readonly interrupt?: boolean;
  readonly nativeFork?: boolean;
  readonly portableFork?: boolean;
}) =>
  ({
    turns: {
      supportsQueuedMessages: input?.queued ?? false,
      supportsActiveSteering: input?.steer ?? false,
      supportsSteeringByInterruptRestart: input?.restartSteer ?? false,
      supportsInterrupt: input?.interrupt ?? false,
    },
    threads: {
      canForkThread: input?.nativeFork ?? false,
      canForkFromTurn: input?.nativeFork ?? false,
    },
    identity: { nativeThreadIds: input?.nativeFork ? "strong" : "none" },
    context: { supportsFullThreadHandoff: input?.portableFork ?? false },
  }) as never;

describe("thread workflows", () => {
  it.each([
    ["queue only", { queued: true }, false, false, false],
    ["session still attaching", undefined, false, false, true],
    ["native steering", { steer: true }, false, false, true],
    ["interrupt and restart", { interrupt: true, restartSteer: true }, false, false, true],
    ["explicit compaction", { steer: true }, true, false, false],
    ["a run Stop has reached", { steer: true }, false, true, false],
  ] as const)(
    "gates composer steering for %s",
    (_, turns, compactCommandIsActive, stopRequested, expected) => {
      const projection = {
        thread: { id: "thread", activeProviderThreadId: "provider-thread" },
        runs: [{ id: "active", status: "running", providerThreadId: "provider-thread" }],
        providerThreads: [{ id: "provider-thread", providerSessionId: "session" }],
        providerSessions: [
          ...(turns === undefined
            ? []
            : [{ id: "session", status: "running", capabilities: capabilities(turns) }]),
          { id: "other", status: "ready", capabilities: capabilities({ steer: true }) },
        ],
        messages: [],
        turnItems: stopRequested ? [{ runId: "active", type: "run_interrupt_request" }] : [],
      } as unknown as OrchestrationV2ThreadProjection;
      expect(
        threadCanSteer(projection, {
          compactCommandIsActive,
          compactionRunning: false,
          activeRunId: projection.runs[0]!.id,
        }),
      ).toBe(expected);
    },
  );

  it("allows a completed thread to switch providers after its session detaches", () => {
    const projection = {
      thread: {
        id: "thread",
        activeProviderThreadId: "provider-thread",
        modelSelection: { instanceId: "cursor", model: "grok-4.7" },
      },
      runs: [{ id: "run", status: "completed" }],
      providerSessions: [],
      providerThreads: [
        {
          id: "provider-thread",
          appThreadId: "thread",
          providerInstanceId: "cursor",
          providerSessionId: "detached-session",
          nativeThreadRef: { driver: "cursor", nativeId: "agent-123", strength: "strong" },
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;

    expect(threadSupportsProviderHandoff(projection)).toBe(true);
    expect(
      threadSupportsProviderHandoff({
        ...projection,
        runs: [{ ...projection.runs[0]!, status: "running" }],
      }),
    ).toBe(false);
    expect(
      threadSupportsProviderHandoff({
        ...projection,
        providerThreads: [{ ...projection.providerThreads[0]!, nativeThreadRef: null }],
      }),
    ).toBe(true);
    expect(threadSupportsProviderHandoff({ ...projection, providerThreads: [] })).toBe(false);
  });

  it("sorts queued messages and gates promotion from capabilities", () => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: "provider-thread" },
      turnItems: [],
      runs: [
        {
          id: "active",
          status: "running",
          providerThreadId: "provider-thread",
          activeAttemptId: "attempt-active",
          ordinal: 1,
        },
        { id: "later", status: "queued", userMessageId: "message-later", ordinal: 3 },
        {
          id: "first",
          status: "queued",
          userMessageId: "message-first",
          ordinal: 2,
          queuePosition: 1,
        },
      ],
      messages: [
        {
          id: "message-first",
          text: "First",
          attachments: [
            {
              type: "image",
              id: "attachment-first",
              name: "first.png",
              mimeType: "image/png",
              sizeBytes: 64,
            },
          ],
        },
        { id: "message-later", text: "Later" },
      ],
      providerTurns: [
        {
          id: "provider-turn-active",
          runAttemptId: "attempt-active",
          status: "running",
        },
      ],
      providerThreads: [
        {
          id: "provider-thread",
          appThreadId: "thread",
          providerSessionId: "provider-session",
        },
      ],
      providerSessions: [
        {
          id: "provider-session",
          status: "running",
          capabilities: capabilities({ queued: true, interrupt: true, restartSteer: true }),
        },
      ],
    } as never);

    expect(state.queuedRuns.map(({ run, text }) => [run.id, text])).toEqual([
      ["first", "First"],
      ["later", "Later"],
    ]);
    expect(state.queuedRuns.map(({ attachments }) => attachments.map(({ id }) => id))).toEqual([
      ["attachment-first"],
      [],
    ]);
    expect(state.activeRun?.id).toBe("active");
    expect(state.canPromoteToSteer).toBe(true);
    expect(state.canSendNow).toBe(false);
  });

  it.each([
    ["a message before Stop", "Follow up", false, false, "steer"],
    ["a message once Stop reaches the run", "Follow up", true, true, "blocked"],
    ["a command before Stop", "/review", false, false, "interrupt_and_run"],
    ["a position-1 command once Stop reaches the run", "/review", true, true, "blocked"],
  ] as const)("gates promoting %s", (_, text, stopped, blocked, action) => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: "provider-thread", worktreePath: "/repo" },
      runs: [
        {
          id: "active",
          ordinal: 1,
          status: "running",
          userMessageId: "first",
          activeAttemptId: "attempt",
        },
        { id: "queued", ordinal: 2, status: "queued", userMessageId: "second" },
      ],
      messages: [
        { id: "first", text: "First", attachments: [] },
        { id: "second", text, attachments: [] },
      ],
      providerThreads: [
        { id: "provider-thread", appThreadId: "thread", providerSessionId: "session" },
      ],
      providerSessions: [
        {
          id: "session",
          status: "running",
          capabilities: capabilities({ steer: true, interrupt: true }),
        },
      ],
      providerTurns: [{ runAttemptId: "attempt", status: "running" }],
      turnItems: stopped ? [{ runId: "active", type: "run_interrupt_request" }] : [],
    } as never);

    expect(state.canPromoteToSteer).toBe(true);
    expect(state.stopRequested).toBe(stopped);
    expect(
      state.queuedRuns.map(({ run, stopBlocksPromotion, promotionAction }) => [
        run.id,
        stopBlocksPromotion,
        promotionAction,
      ]),
    ).toEqual([["queued", blocked, action]]);
  });

  it.each([
    [
      "Stop already requested",
      {
        worktreePath: "/repo",
        activeStatus: "running" as const,
        activeText: "First",
        interrupt: true,
        stopped: true,
      },
    ],
    [
      "active /logout turn",
      {
        worktreePath: "/repo",
        activeStatus: "running" as const,
        activeText: "/logout",
        interrupt: true,
        stopped: false,
      },
    ],
    [
      "provider with supportsInterrupt: false",
      {
        worktreePath: "/repo",
        activeStatus: "running" as const,
        activeText: "First",
        interrupt: false,
        stopped: false,
      },
    ],
    [
      "active worktree preparation",
      {
        worktreePath: null,
        activeStatus: "preparing" as const,
        activeText: "First",
        interrupt: true,
        stopped: false,
        workspacePreparation: { type: "worktree" as const, baseRef: "main" },
      },
    ],
    [
      "worktree setup script after the path is bound",
      {
        worktreePath: "/repo/.worktrees/thread",
        activeStatus: "preparing" as const,
        activeText: "First",
        interrupt: true,
        stopped: false,
        workspacePreparation: { type: "worktree" as const, baseRef: "main" },
      },
    ],
  ])("blocks position-1 command promotion and offers move_first at position 2 for %s", (_, cfg) => {
    const state = deriveThreadQueueWorkflowState({
      thread: {
        id: "thread",
        activeProviderThreadId: "provider-thread",
        worktreePath: cfg.worktreePath,
      },
      runs: [
        {
          id: "active",
          ordinal: 1,
          status: cfg.activeStatus,
          userMessageId: "first",
          activeAttemptId: "attempt",
          ...("workspacePreparation" in cfg
            ? { workspacePreparation: cfg.workspacePreparation }
            : {}),
        },
        { id: "cmd1", ordinal: 2, status: "queued", userMessageId: "m1" },
        { id: "cmd2", ordinal: 3, status: "queued", userMessageId: "m2" },
      ],
      messages: [
        { id: "first", text: cfg.activeText, attachments: [] },
        { id: "m1", text: "/first", attachments: [] },
        { id: "m2", text: "/second", attachments: [] },
      ],
      providerThreads: [
        { id: "provider-thread", appThreadId: "thread", providerSessionId: "session" },
      ],
      providerSessions: [
        {
          id: "session",
          status: "running",
          capabilities: capabilities({ steer: true, interrupt: cfg.interrupt }),
        },
      ],
      providerTurns: [{ runAttemptId: "attempt", status: "running" }],
      turnItems: cfg.stopped ? [{ runId: "active", type: "run_interrupt_request" }] : [],
    } as never);

    expect(state.canPromoteToSteer).toBe(true);
    expect(
      state.queuedRuns.map(({ run, stopBlocksPromotion, promotionAction }) => [
        run.id,
        stopBlocksPromotion,
        promotionAction,
      ]),
    ).toEqual([
      ["cmd1", true, "blocked"],
      ["cmd2", false, "move_first"],
    ]);
  });

  it("allows moving a later queued command first while the active run is waiting", () => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: "provider-thread", worktreePath: "/repo" },
      runs: [
        {
          id: "active",
          ordinal: 1,
          status: "waiting",
          userMessageId: "first",
          activeAttemptId: "attempt",
        },
        { id: "cmd1", ordinal: 2, status: "queued", userMessageId: "m1" },
        { id: "cmd2", ordinal: 3, status: "queued", userMessageId: "m2" },
      ],
      messages: [
        { id: "first", text: "First", attachments: [] },
        { id: "m1", text: "/first", attachments: [] },
        { id: "m2", text: "/second", attachments: [] },
      ],
      providerThreads: [
        { id: "provider-thread", appThreadId: "thread", providerSessionId: "session" },
      ],
      providerSessions: [
        {
          id: "session",
          status: "running",
          capabilities: capabilities({ steer: true, interrupt: true }),
        },
      ],
      providerTurns: [{ runAttemptId: "attempt", status: "completed" }],
      turnItems: [],
    } as never);

    expect(state.canPromoteToSteer).toBe(false);
    expect(
      state.queuedRuns.map(({ run, stopBlocksPromotion, promotionAction }) => [
        run.id,
        stopBlocksPromotion,
        promotionAction,
      ]),
    ).toEqual([
      ["cmd1", false, "blocked"],
      ["cmd2", false, "move_first"],
    ]);
  });

  it("keeps a queued plain message at position 2 blocked while the active run is waiting", () => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: "provider-thread", worktreePath: "/repo" },
      runs: [
        {
          id: "active",
          ordinal: 1,
          status: "waiting",
          userMessageId: "first",
          activeAttemptId: "attempt",
        },
        { id: "cmd1", ordinal: 2, status: "queued", userMessageId: "m1" },
        { id: "plain", ordinal: 3, status: "queued", userMessageId: "m2" },
      ],
      messages: [
        { id: "first", text: "First", attachments: [] },
        { id: "m1", text: "/first", attachments: [] },
        { id: "m2", text: "Ordinary follow up", attachments: [] },
      ],
      providerThreads: [
        { id: "provider-thread", appThreadId: "thread", providerSessionId: "session" },
      ],
      providerSessions: [
        {
          id: "session",
          status: "running",
          capabilities: capabilities({ steer: true, interrupt: true }),
        },
      ],
      providerTurns: [{ runAttemptId: "attempt", status: "completed" }],
      turnItems: [],
    } as never);

    expect(state.canPromoteToSteer).toBe(false);
    expect(
      state.queuedRuns.map(({ run, stopBlocksPromotion, promotionAction }) => [
        run.id,
        stopBlocksPromotion,
        promotionAction,
      ]),
    ).toEqual([
      ["cmd1", false, "blocked"],
      ["plain", false, "blocked"],
    ]);
  });

  it("interrupts a running turn for a queued command before its provider turn starts", () => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: "provider-thread", worktreePath: "/repo" },
      runs: [
        {
          id: "active",
          ordinal: 1,
          status: "running",
          userMessageId: "first",
          activeAttemptId: "attempt",
        },
        { id: "cmd", ordinal: 2, status: "queued", userMessageId: "m-cmd" },
        { id: "plain", ordinal: 3, status: "queued", userMessageId: "m-plain" },
      ],
      messages: [
        { id: "first", text: "First", attachments: [] },
        { id: "m-cmd", text: "/review", attachments: [] },
        { id: "m-plain", text: "Ordinary follow up", attachments: [] },
      ],
      providerThreads: [
        { id: "provider-thread", appThreadId: "thread", providerSessionId: "session" },
      ],
      providerSessions: [
        {
          id: "session",
          status: "running",
          capabilities: capabilities({ steer: true, interrupt: true }),
        },
      ],
      providerTurns: [],
      turnItems: [],
    } as never);

    expect(state.canPromoteToSteer).toBe(false);
    expect(
      state.queuedRuns.map(({ run, stopBlocksPromotion, promotionAction }) => [
        run.id,
        stopBlocksPromotion,
        promotionAction,
      ]),
    ).toEqual([
      ["cmd", false, "interrupt_and_run"],
      ["plain", false, "blocked"],
    ]);
  });

  it("marks queued commands and fresh-context runs as interrupt_and_run during compaction", () => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: "provider-thread", worktreePath: "/repo" },
      runs: [
        { id: "compact", ordinal: 1, status: "running", userMessageId: "m-compact" },
        { id: "cmd", ordinal: 2, status: "queued", userMessageId: "m-cmd" },
        {
          id: "fresh",
          ordinal: 3,
          status: "queued",
          userMessageId: "m-fresh",
          freshContext: true,
        },
      ],
      messages: [
        { id: "m-compact", role: "user", text: "/compact", attachments: [] },
        { id: "m-cmd", role: "user", text: "/ce-plan fix", attachments: [] },
        { id: "m-fresh", role: "user", text: "Start fresh", attachments: [] },
      ],
      providerThreads: [],
      providerSessions: [],
      providerTurns: [],
      turnItems: [],
    } as never);

    expect(state.promoteSkipsCompaction).toBe(true);
    expect(
      state.queuedRuns.map(({ run, stopBlocksPromotion, promotionAction }) => [
        run.id,
        stopBlocksPromotion,
        promotionAction,
      ]),
    ).toEqual([
      ["cmd", false, "interrupt_and_run"],
      ["fresh", false, "interrupt_and_run"],
    ]);
  });

  it("offers Send now for queued commands but not ordinary text on interrupt-only providers", () => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: "provider-thread", worktreePath: "/repo" },
      runs: [
        {
          id: "active",
          ordinal: 1,
          status: "running",
          userMessageId: "first",
          activeAttemptId: "attempt",
        },
        { id: "cmd", ordinal: 2, status: "queued", userMessageId: "m-cmd" },
        { id: "plain", ordinal: 3, status: "queued", userMessageId: "m-plain" },
      ],
      messages: [
        { id: "first", text: "First", attachments: [] },
        { id: "m-cmd", text: "/ce-plan fix it", attachments: [] },
        { id: "m-plain", text: "Ordinary follow up", attachments: [] },
      ],
      providerThreads: [
        { id: "provider-thread", appThreadId: "thread", providerSessionId: "session" },
      ],
      providerSessions: [
        {
          id: "session",
          status: "running",
          // GitHub Copilot CLI: supports interrupt, but cannot steer active turns.
          capabilities: capabilities({ queued: true, interrupt: true, steer: false }),
        },
      ],
      providerTurns: [{ runAttemptId: "attempt", status: "running" }],
      turnItems: [],
    } as never);

    expect(state.canPromoteToSteer).toBe(false);
    expect(
      state.queuedRuns.map(({ run, stopBlocksPromotion, promotionAction }) => [
        run.id,
        stopBlocksPromotion,
        promotionAction,
      ]),
    ).toEqual([
      ["cmd", false, "interrupt_and_run"],
      ["plain", false, "blocked"],
    ]);
  });

  it("maps own-turn queued items to interrupt_and_run while keeping steer for ordinary follow-ups", () => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: "provider-thread", worktreePath: "/repo" },
      runs: [
        {
          id: "active",
          ordinal: 1,
          status: "running",
          userMessageId: "first",
          activeAttemptId: "attempt",
        },
        { id: "plain", ordinal: 2, status: "queued", userMessageId: "m-plain" },
        {
          id: "skill",
          ordinal: 3,
          status: "queued",
          userMessageId: "m-skill",
          needsOwnTurn: true,
        },
        {
          id: "explicit-false",
          ordinal: 4,
          status: "queued",
          userMessageId: "m-false",
          needsOwnTurn: false,
        },
      ],
      messages: [
        { id: "first", text: "First", attachments: [] },
        { id: "m-plain", text: "Ordinary follow up", attachments: [] },
        { id: "m-skill", text: "Check with $full-send", attachments: [] },
        { id: "m-false", text: "Check $HOME/cache", attachments: [] },
      ],
      providerThreads: [
        { id: "provider-thread", appThreadId: "thread", providerSessionId: "session" },
      ],
      providerSessions: [
        {
          id: "session",
          status: "running",
          capabilities: capabilities({ steer: true, interrupt: true }),
        },
      ],
      providerTurns: [{ runAttemptId: "attempt", status: "running" }],
      turnItems: [],
    } as never);

    expect(state.canPromoteToSteer).toBe(true);
    expect(
      state.queuedRuns.map(({ run, stopBlocksPromotion, promotionAction }) => [
        run.id,
        stopBlocksPromotion,
        promotionAction,
      ]),
    ).toEqual([
      ["plain", false, "steer"],
      ["skill", false, "interrupt_and_run"],
      ["explicit-false", false, "steer"],
    ]);
  });

  it.each([
    [
      "Stop already requested",
      {
        worktreePath: "/repo",
        activeStatus: "running" as const,
        activeText: "First",
        interrupt: true,
        stopped: true,
      },
    ],
    [
      "active /logout turn",
      {
        worktreePath: "/repo",
        activeStatus: "running" as const,
        activeText: "/logout",
        interrupt: true,
        stopped: false,
      },
    ],
    [
      "provider with supportsInterrupt: false",
      {
        worktreePath: "/repo",
        activeStatus: "running" as const,
        activeText: "First",
        interrupt: false,
        stopped: false,
      },
    ],
    [
      "active worktree preparation",
      {
        worktreePath: null,
        activeStatus: "preparing" as const,
        activeText: "First",
        interrupt: true,
        stopped: false,
        workspacePreparation: { type: "worktree" as const, baseRef: "main" },
      },
    ],
  ])(
    "blocks position-1 own-turn promotion and offers move_first at position 2 for %s",
    (_, cfg) => {
      const state = deriveThreadQueueWorkflowState({
        thread: {
          id: "thread",
          activeProviderThreadId: "provider-thread",
          worktreePath: cfg.worktreePath,
        },
        runs: [
          {
            id: "active",
            ordinal: 1,
            status: cfg.activeStatus,
            userMessageId: "first",
            activeAttemptId: "attempt",
            ...("workspacePreparation" in cfg
              ? { workspacePreparation: cfg.workspacePreparation }
              : {}),
          },
          {
            id: "skill1",
            ordinal: 2,
            status: "queued",
            userMessageId: "m1",
            needsOwnTurn: true,
          },
          {
            id: "skill2",
            ordinal: 3,
            status: "queued",
            userMessageId: "m2",
            needsOwnTurn: true,
          },
          { id: "plain", ordinal: 4, status: "queued", userMessageId: "m3" },
        ],
        messages: [
          { id: "first", text: cfg.activeText, attachments: [] },
          { id: "m1", text: "Run $first-skill", attachments: [] },
          { id: "m2", text: "Run $second-skill", attachments: [] },
          { id: "m3", text: "Ordinary follow up", attachments: [] },
        ],
        providerThreads: [
          { id: "provider-thread", appThreadId: "thread", providerSessionId: "session" },
        ],
        providerSessions: [
          {
            id: "session",
            status: "running",
            capabilities: capabilities({ steer: true, interrupt: cfg.interrupt }),
          },
        ],
        providerTurns: [{ runAttemptId: "attempt", status: "running" }],
        turnItems: cfg.stopped ? [{ runId: "active", type: "run_interrupt_request" }] : [],
      } as never);

      expect(
        state.queuedRuns.map(({ run, stopBlocksPromotion, promotionAction }) => [
          run.id,
          stopBlocksPromotion,
          promotionAction,
        ]),
      ).toEqual([
        ["skill1", true, "blocked"],
        ["skill2", false, "move_first"],
        ["plain", cfg.stopped, cfg.stopped ? "blocked" : "steer"],
      ]);
    },
  );

  it.each(["completed"])(
    "allows sending a held message after a %s turn without a live session",
    (status) => {
      const state = deriveThreadQueueWorkflowState({
        thread: { id: "thread", activeProviderThreadId: null },
        turnItems: [],
        runs: [
          { id: "previous", status, ordinal: 1 },
          { id: "queued", status: "queued", userMessageId: "message", ordinal: 2, queueHeld: true },
        ],
        messages: [{ id: "message", text: "Send this" }],
        providerThreads: [],
        providerTurns: [],
        providerSessions: [],
      } as never);

      expect(state.canSendNow).toBe(true);
      expect(state.canPromoteToSteer).toBe(false);
      expect(state.isHeld).toBe(true);
    },
  );

  it.each(["running"])("does not offer send now while a turn is %s", (status) => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: null },
      turnItems: [],
      runs: [{ id: "active", status, ordinal: 1 }],
      messages: [],
      providerThreads: [],
      providerTurns: [],
      providerSessions: [],
    } as never);

    expect(state.canSendNow).toBe(false);
  });

  it("keeps held messages visible and clears the hold when they leave the queue", () => {
    for (const status of ["queued", "cancelled", "starting"] as const) {
      const state = deriveThreadQueueWorkflowState({
        thread: { id: "thread", activeProviderThreadId: null },
        turnItems: [],
        runs: [{ id: "held", status, userMessageId: "message", ordinal: 1, queueHeld: true }],
        messages: [{ id: "message", text: "Saved message" }],
        providerThreads: [],
        providerTurns: [],
        providerSessions: [],
      } as never);
      expect(state.isHeld).toBe(status === "queued");
      expect(state.queuedRuns.map(({ text }) => text)).toEqual(
        status === "queued" ? ["Saved message"] : [],
      );
    }
  });

  it("hides automatic completion delivery from the visible queue", () => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: null },
      turnItems: [],
      runs: [
        {
          id: "provider-wake",
          status: "queued",
          userMessageId: "provider-wake",
          ordinal: 4,
          queuePosition: 3,
        },
        {
          id: "automatic",
          status: "queued",
          userMessageId: "message-automatic",
          ordinal: 2,
          queuePosition: 1,
        },
        {
          id: "visible",
          status: "queued",
          userMessageId: "message-visible",
          ordinal: 3,
          queuePosition: 2,
        },
      ],
      messages: [
        {
          id: "provider-wake",
          text: "Model-facing text",
          notification: {
            source: { kind: "monitor" },
            outcome: "updated",
            summary: "Monitor updated",
          },
        },
        {
          id: "message-automatic",
          text: "A delegated task reached a terminal state.",
          delegatedCompletion: {
            generation: 1,
            parentRunId: "run:parent",
            taskIds: ["task:child"],
          },
        },
        { id: "message-visible", text: "Visible queued message" },
      ],
      providerTurns: [],
      providerThreads: [],
      providerSessions: [],
    } as never);

    expect(state.queuedRuns.map(({ run, text }) => [run.id, text])).toEqual([
      ["visible", "Visible queued message"],
    ]);
  });

  it.each([
    [
      "delegated completion",
      {
        id: "m-completion",
        text: "A delegated task reached a terminal state.",
        delegatedCompletion: {
          generation: 1,
          parentRunId: "active",
          taskIds: ["task:child"],
        },
      },
    ],
    [
      "notification completion",
      {
        id: "m-completion",
        text: "Monitor updated",
        notification: {
          source: { kind: "monitor" },
          outcome: "updated",
          summary: "Monitor updated",
        },
      },
    ],
  ])(
    "blocks position-1 /context and offers move_first at position 2 when an unheld %s is ahead",
    (_, completionMessage) => {
      const state = deriveThreadQueueWorkflowState({
        thread: { id: "thread", activeProviderThreadId: "provider-thread", worktreePath: "/repo" },
        runs: [
          {
            id: "active",
            ordinal: 1,
            status: "running",
            userMessageId: "first",
            activeAttemptId: "attempt",
            requestedAt: DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"),
          },
          {
            id: "completion",
            ordinal: 2,
            status: "queued",
            userMessageId: "m-completion",
            requestedAt: DateTime.makeUnsafe("2026-06-20T00:00:01.000Z"),
          },
          {
            id: "cmd1",
            ordinal: 3,
            status: "queued",
            userMessageId: "m1",
            requestedAt: DateTime.makeUnsafe("2026-06-20T00:00:02.000Z"),
          },
          {
            id: "cmd2",
            ordinal: 4,
            status: "queued",
            userMessageId: "m2",
            requestedAt: DateTime.makeUnsafe("2026-06-20T00:00:03.000Z"),
          },
        ],
        messages: [
          { id: "first", text: "First", attachments: [] },
          completionMessage,
          { id: "m1", text: "/context", attachments: [] },
          { id: "m2", text: "/context", attachments: [] },
        ],
        providerThreads: [
          { id: "provider-thread", appThreadId: "thread", providerSessionId: "session" },
        ],
        providerSessions: [
          {
            id: "session",
            status: "running",
            capabilities: capabilities({ steer: true, interrupt: true }),
          },
        ],
        providerTurns: [{ runAttemptId: "attempt", status: "running" }],
        turnItems: [],
      } as never);

      expect(
        state.queuedRuns.map(({ run, stopBlocksPromotion, promotionAction }) => [
          run.id,
          stopBlocksPromotion,
          promotionAction,
        ]),
      ).toEqual([
        ["cmd1", false, "blocked"],
        ["cmd2", false, "move_first"],
      ]);
    },
  );

  it("keeps interrupt_and_run for /context when an automatic completion was requested after it", () => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: "provider-thread", worktreePath: "/repo" },
      runs: [
        {
          id: "active",
          ordinal: 1,
          status: "running",
          userMessageId: "first",
          activeAttemptId: "attempt",
          requestedAt: DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"),
        },
        {
          id: "cmd",
          ordinal: 2,
          status: "queued",
          userMessageId: "m-cmd",
          requestedAt: DateTime.makeUnsafe("2026-06-20T00:00:01.000Z"),
        },
        {
          id: "completion",
          ordinal: 3,
          status: "queued",
          userMessageId: "m-completion",
          requestedAt: DateTime.makeUnsafe("2026-06-20T00:00:02.000Z"),
        },
      ],
      messages: [
        { id: "first", text: "First", attachments: [] },
        { id: "m-cmd", text: "/context", attachments: [] },
        {
          id: "m-completion",
          text: "A delegated task reached a terminal state.",
          delegatedCompletion: {
            generation: 1,
            parentRunId: "active",
            taskIds: ["task:child"],
          },
        },
      ],
      providerThreads: [
        { id: "provider-thread", appThreadId: "thread", providerSessionId: "session" },
      ],
      providerSessions: [
        {
          id: "session",
          status: "running",
          capabilities: capabilities({ steer: true, interrupt: true }),
        },
      ],
      providerTurns: [{ runAttemptId: "attempt", status: "running" }],
      turnItems: [],
    } as never);

    expect(
      state.queuedRuns.map(({ run, stopBlocksPromotion, promotionAction }) => [
        run.id,
        stopBlocksPromotion,
        promotionAction,
      ]),
    ).toEqual([["cmd", false, "interrupt_and_run"]]);
  });

  it("keeps interrupt_and_run for /context when an earlier automatic completion is held", () => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: "provider-thread", worktreePath: "/repo" },
      runs: [
        {
          id: "active",
          ordinal: 1,
          status: "running",
          userMessageId: "first",
          activeAttemptId: "attempt",
          requestedAt: DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"),
        },
        {
          id: "completion",
          ordinal: 2,
          status: "queued",
          userMessageId: "m-completion",
          queueHeld: true,
          requestedAt: DateTime.makeUnsafe("2026-06-20T00:00:01.000Z"),
        },
        {
          id: "cmd",
          ordinal: 3,
          status: "queued",
          userMessageId: "m-cmd",
          requestedAt: DateTime.makeUnsafe("2026-06-20T00:00:02.000Z"),
        },
      ],
      messages: [
        { id: "first", text: "First", attachments: [] },
        {
          id: "m-completion",
          text: "A delegated task reached a terminal state.",
          delegatedCompletion: {
            generation: 1,
            parentRunId: "active",
            taskIds: ["task:child"],
          },
        },
        { id: "m-cmd", text: "/context", attachments: [] },
      ],
      providerThreads: [
        { id: "provider-thread", appThreadId: "thread", providerSessionId: "session" },
      ],
      providerSessions: [
        {
          id: "session",
          status: "running",
          capabilities: capabilities({ steer: true, interrupt: true }),
        },
      ],
      providerTurns: [{ runAttemptId: "attempt", status: "running" }],
      turnItems: [],
    } as never);

    expect(
      state.queuedRuns.map(({ run, stopBlocksPromotion, promotionAction }) => [
        run.id,
        stopBlocksPromotion,
        promotionAction,
      ]),
    ).toEqual([["cmd", false, "interrupt_and_run"]]);
  });

  it("blocks position-1 bare /goal and offers move_first at position 2", () => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: "provider-thread", worktreePath: "/repo" },
      runs: [
        {
          id: "active",
          ordinal: 1,
          status: "running",
          providerThreadId: "provider-thread",
          userMessageId: "first",
          activeAttemptId: "attempt",
        },
        { id: "goal1", ordinal: 2, status: "queued", userMessageId: "m1" },
        { id: "goal2", ordinal: 3, status: "queued", userMessageId: "m2" },
      ],
      messages: [
        { id: "first", text: "First", attachments: [] },
        { id: "m1", text: "/goal", attachments: [] },
        { id: "m2", text: "/goal", attachments: [] },
      ],
      providerThreads: [
        {
          id: "provider-thread",
          appThreadId: "thread",
          providerSessionId: "session",
          goal: { objective: "Ship it", status: "active" },
        },
      ],
      providerSessions: [
        {
          id: "session",
          status: "running",
          capabilities: capabilities({ steer: true, interrupt: true }),
        },
      ],
      providerTurns: [{ runAttemptId: "attempt", status: "running" }],
      turnItems: [],
    } as never);

    expect(
      state.queuedRuns.map(({ run, stopBlocksPromotion, promotionAction }) => [
        run.id,
        stopBlocksPromotion,
        promotionAction,
      ]),
    ).toEqual([
      ["goal1", false, "blocked"],
      ["goal2", false, "move_first"],
    ]);
  });

  it.each([
    ["/goal pause with an inactive goal", "/goal pause", "paused", "blocked"],
    ["/goal pause with an active goal", "/goal pause", "active", "interrupt_and_run"],
    ["/goal clear with an inactive goal", "/goal clear", null, "blocked"],
    ["/goal clear with an active goal", "/goal clear", "active", "interrupt_and_run"],
    ["/goal set objective", "/goal set objective", null, "interrupt_and_run"],
  ] as const)("gates promoting %s", (_, text, goalStatus, action) => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: "provider-thread", worktreePath: "/repo" },
      runs: [
        {
          id: "active",
          ordinal: 1,
          status: "running",
          providerThreadId: "provider-thread",
          userMessageId: "first",
          activeAttemptId: "attempt",
        },
        { id: "goal", ordinal: 2, status: "queued", userMessageId: "m-goal" },
      ],
      messages: [
        { id: "first", text: "First", attachments: [] },
        { id: "m-goal", text, attachments: [] },
      ],
      providerThreads: [
        {
          id: "provider-thread",
          appThreadId: "thread",
          providerSessionId: "session",
          goal: goalStatus === null ? null : { objective: "Ship it", status: goalStatus },
        },
      ],
      providerSessions: [
        {
          id: "session",
          status: "running",
          capabilities: capabilities({ steer: true, interrupt: true }),
        },
      ],
      providerTurns: [{ runAttemptId: "attempt", status: "running" }],
      turnItems: [],
    } as never);

    expect(
      state.queuedRuns.map(({ run, stopBlocksPromotion, promotionAction }) => [
        run.id,
        stopBlocksPromotion,
        promotionAction,
      ]),
    ).toEqual([["goal", false, action]]);
  });

  it("removes only the promoted head from the visible queue", () => {
    const state = deriveThreadQueueWorkflowState({
      thread: { id: "thread", activeProviderThreadId: "provider-thread" },
      turnItems: [],
      runs: [
        {
          id: "promoted",
          status: "starting",
          userMessageId: "message-promoted",
          providerThreadId: "provider-thread",
          ordinal: 2,
          queuePosition: null,
        },
        {
          id: "still-queued",
          status: "queued",
          userMessageId: "message-still-queued",
          providerThreadId: "provider-thread",
          ordinal: 3,
          queuePosition: 2,
        },
      ],
      messages: [
        { id: "message-promoted", text: "Run now" },
        { id: "message-still-queued", text: "Wait longer" },
      ],
      providerTurns: [],
      providerThreads: [],
      providerSessions: [],
    } as never);

    expect(state.activeRun?.id).toBe("promoted");
    expect(state.queuedRuns.map(({ run, text }) => [run.id, text])).toEqual([
      ["still-queued", "Wait longer"],
    ]);
  });

  it.each(["preparing", "waiting"] as const)(
    "defers steering during setup and blocks it while waiting (%s)",
    (status) => {
      const state = deriveThreadQueueWorkflowState({
        thread: { id: "thread", activeProviderThreadId: "provider-thread" },
        turnItems: [],
        runs: [
          {
            id: "active",
            status,
            providerThreadId: "provider-thread",
            activeAttemptId: "attempt-active",
            ordinal: 1,
          },
          { id: "queued", status: "queued", userMessageId: "message", ordinal: 2 },
        ],
        messages: [{ id: "message", text: "Queued" }],
        providerTurns: [
          {
            id: "provider-turn-active",
            runAttemptId: "attempt-active",
            status: status === "waiting" ? "completed" : "starting",
          },
        ],
        providerThreads: [
          {
            id: "provider-thread",
            appThreadId: "thread",
            providerSessionId: "provider-session",
          },
        ],
        providerSessions: [
          {
            id: "provider-session",
            status: "running",
            capabilities: capabilities({ queued: true, steer: true }),
          },
        ],
      } as never);

      expect(state.canPromoteToSteer).toBe(status !== "waiting");
    },
  );

  it("allows native, portable, and capability-unknown exact-run forks", () => {
    const projectedItem = {
      item: { type: "assistant_message", runId: "run", status: "completed" },
    } as never;

    expect(
      canForkProjectedAssistantItem({
        projectedItem,
        capabilities: capabilities({ nativeFork: true }),
      }),
    ).toBe(true);
    expect(
      canForkProjectedAssistantItem({
        projectedItem,
        capabilities: capabilities({ portableFork: true }),
      }),
    ).toBe(true);
    expect(canForkProjectedAssistantItem({ projectedItem })).toBe(true);
    expect(
      canForkProjectedAssistantItem({
        projectedItem: {
          item: { type: "assistant_message", runId: "run", status: "running" },
        } as never,
      }),
    ).toBe(false);
  });

  it("merges the newest provider-finished run while checkpoint capture is pending", () => {
    const projection = {
      runs: [
        { id: "newest-queued", status: "queued", ordinal: 3 },
        { id: "older-completed", status: "completed", ordinal: 1 },
        { id: "newest-finished", status: "waiting", ordinal: 2 },
      ],
    } as never;

    expect(resolveLatestMergeBackRun(projection)?.id).toBe("newest-finished");
  });

  it.each(["running"] as const)(
    "does not merge older history while a newer run is %s",
    (status) => {
      const projection = {
        runs: [
          { id: "older-completed", status: "completed", ordinal: 1 },
          { id: "newer-active", status, ordinal: 2 },
        ],
      } as never;

      expect(resolveLatestMergeBackRun(projection)).toBeNull();
    },
  );
});
