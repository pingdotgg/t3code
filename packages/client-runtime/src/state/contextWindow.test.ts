import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  TurnItemId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
  formatClaudeResumeCompactionQuestion,
} from "@t3tools/shared/claudeCompaction";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  compactBeforeSendTokens,
  createThreadContextStatsRefreshTracker,
  threadContextStatsRevision,
} from "./contextWindow.ts";
import type { ThreadStructure } from "./models.ts";
import { v2Projection } from "./orchestrationV2TestFixtures.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const claudeWork = ProviderInstanceId.make("claude_work");
const claudeOtherHome = ProviderInstanceId.make("claude_other_home");
const codex = ProviderInstanceId.make("codex");
const lastTurnAt = "2026-10-30T14:23:02.000Z";
const returnedAt = "2026-10-30T23:03:21.000Z";

function sendInput(
  overrides: {
    readonly usedTokens?: number;
    readonly promptCacheTtlMs?: number;
    readonly now?: string;
    readonly settings?: Partial<ServerSettings>;
    readonly source?: ProviderInstanceId;
    readonly selected?: ProviderInstanceId;
    readonly onlyEarlierConversationUsage?: boolean;
    readonly unstartedFork?: boolean;
    readonly slashCommands?: ReadonlyArray<string>;
    readonly dismissed?: boolean;
    readonly heldQueue?: boolean;
    readonly pendingRequest?: boolean;
    readonly onlyCompactMessages?: boolean;
    readonly promptOutsideWindow?: boolean;
    readonly text?: string;
    readonly threadIdle?: boolean;
    readonly rewound?: boolean;
  } = {},
) {
  const source = overrides.source ?? claude;
  const sourceSelection = {
    instanceId: source,
    model: source === codex ? "gpt-5.4" : "claude-opus-4-6",
  };
  const providers = [
    { instanceId: claude, driver: "claudeAgent", groupKey: "claude:~/.claude" },
    { instanceId: claudeWork, driver: "claudeAgent", groupKey: "claude:~/.claude" },
    { instanceId: claudeOtherHome, driver: "claudeAgent", groupKey: "claude:~/.claude-other" },
    { instanceId: codex, driver: "codex", groupKey: "codex:~/.codex" },
  ].map(({ instanceId, driver, groupKey }) => ({
    instanceId,
    driver: ProviderDriverKind.make(driver),
    continuation: { groupKey },
    slashCommands: (overrides.slashCommands ?? ["compact"]).map((name) => ({ name })),
  })) as unknown as ReadonlyArray<ServerProvider>;
  const providerThread = (id: string) => ({
    id: ProviderThreadId.make(id),
    driver: providers.find((provider) => provider.instanceId === source)!.driver,
    providerInstanceId: source,
    contextUsage: null,
    updatedAt: DateTime.makeUnsafe(lastTurnAt),
  });
  const visibleTurnItems =
    overrides.promptOutsideWindow === true
      ? [{ item: { type: "assistant_message", text: "Build fixed" } }]
      : [
          {
            item: {
              type: "user_message",
              runId: RunId.make("run-1"),
              text: overrides.onlyCompactMessages === true ? "/compact" : "Fix the build",
              attachments: [],
            },
          },
        ];
  const projection = {
    ...v2Projection,
    thread: {
      ...v2Projection.thread,
      providerInstanceId: source,
      modelSelection: sourceSelection,
      activeProviderThreadId: ProviderThreadId.make("provider-thread-current"),
    },
    providerThreads: [
      providerThread("provider-thread-earlier"),
      providerThread("provider-thread-current"),
    ],
    providerTurns: [
      {
        providerThreadId: ProviderThreadId.make(
          overrides.onlyEarlierConversationUsage === true
            ? "provider-thread-earlier"
            : "provider-thread-current",
        ),
        runAttemptId: "attempt-1",
        tokenUsage: {
          usedTokens: overrides.usedTokens ?? 293_611,
          updatedAt: lastTurnAt,
          ...(overrides.promptCacheTtlMs === undefined
            ? {}
            : { promptCacheTtlMs: overrides.promptCacheTtlMs }),
        },
      },
    ],
    runs: [
      {
        id: RunId.make("run-1"),
        ordinal: 1,
        providerInstanceId: source,
        modelSelection: sourceSelection,
        status: overrides.rewound === true ? "rolled_back" : "completed",
        startedAt: "2026-10-30T14:20:00.000Z",
        contextHandoffId: null,
      },
      ...(overrides.heldQueue === true
        ? [{ id: RunId.make("queued-run"), status: "queued", queueHeld: true, startedAt: null }]
        : []),
    ],
    attempts: [{ id: "attempt-1", runId: RunId.make("run-1") }],
    runtimeRequests: [
      ...(overrides.dismissed === true
        ? [
            {
              kind: "user_input",
              status: "resolved",
              answers: {
                [formatClaudeResumeCompactionQuestion({
                  ageMinutes: 90,
                  estimatedTokens: 250_000,
                })]: CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
              },
            },
          ]
        : []),
      ...(overrides.pendingRequest === true ? [{ kind: "approval", status: "pending" }] : []),
    ],
    visibleTurnItems,
  } as unknown as ThreadStructure;
  if (overrides.unstartedFork === true) {
    Object.assign(projection, {
      thread: {
        ...projection.thread,
        activeProviderThreadId: null,
        forkedFrom: { type: "run", threadId: "source-thread", runId: "source-run" },
      },
      runs: [],
      providerThreads: [],
      providerTurns: [],
      contextTransfers: [
        {
          type: "fork",
          targetThreadId: projection.thread.id,
          sourceThreadId: "source-thread",
          sourcePoint: { runId: "source-run" },
          sourceProviderInstanceId: source,
          status: "pending",
          sourceTokenUsage: { usedTokens: 293_611, updatedAt: lastTurnAt },
        },
      ],
    });
  }
  const selected = overrides.selected ?? claude;
  return {
    projection,
    visibleTurnItems: visibleTurnItems as never,
    selection: {
      instanceId: selected,
      model: selected === codex ? "gpt-5.4" : "claude-opus-4-6",
    },
    providers,
    settings: { ...DEFAULT_SERVER_SETTINGS, ...overrides.settings },
    text: overrides.text ?? "back again",
    threadIdle: overrides.threadIdle ?? true,
    now: overrides.now ?? returnedAt,
  };
}

describe("compactBeforeSendTokens", () => {
  it.each([
    { name: "a stale Claude thread over 200K", expected: true },
    { name: "within the fallback TTL", now: "2026-10-30T15:23:02.000Z", expected: false },
    { name: "under 200K", usedTokens: 150_000, expected: false },
    { name: "with idle compaction off", settings: { idleCompaction: "off" }, expected: false },
    { name: "on a Codex thread", source: codex, selected: codex, expected: false },
    {
      name: "after Claude's resume dialog was answered Don't ask again",
      dismissed: true,
      expected: false,
    },
    { name: "while the thread is working", threadIdle: false, expected: false },
    { name: "after the turn that filled it was rewound", rewound: true, expected: false },
  ] as const)("$name", ({ name: _name, expected, ...overrides }) => {
    expect(compactBeforeSendTokens(sendInput(overrides as Parameters<typeof sendInput>[0]))).toBe(
      expected ? 293_611 : null,
    );
  });
});

describe("threadContextStatsRevision", () => {
  const activePt = ProviderThreadId.make("pt-active");
  const otherPt = ProviderThreadId.make("pt-other");
  const run10 = RunId.make("run-10");
  const run11 = RunId.make("run-11");
  const attempt10 = RunAttemptId.make("attempt-10");
  const attempt11 = RunAttemptId.make("attempt-11");
  const turn = (ordinal: number, runAttemptId: RunAttemptId | null, promptDropped?: true) => ({
    id: ProviderTurnId.make(`turn-${ordinal}`),
    providerThreadId: activePt,
    runAttemptId,
    ordinal,
    ...(promptDropped ? { promptDropped: true } : {}),
  });
  const compact = (ordinal: number, runId: RunId | null, status: "completed" | "running") => ({
    item: {
      id: TurnItemId.make(`compact-${ordinal}`),
      type: "compaction",
      providerThreadId: activePt,
      runId,
      ordinal,
      status,
    },
  });
  const rev = (input: {
    activeProviderThreadId?: ProviderThreadId | null;
    runs?: ReadonlyArray<{ id: RunId; ordinal: number; status: "completed" | "rolled_back" }>;
    attempts?: ReadonlyArray<{ id: RunAttemptId; runId: RunId }>;
    providerTurns?: ReadonlyArray<ReturnType<typeof turn>>;
    visibleTurnItems?: ReadonlyArray<ReturnType<typeof compact>>;
  }) =>
    threadContextStatsRevision({
      thread: { activeProviderThreadId: input.activeProviderThreadId ?? activePt },
      runs: input.runs ?? [{ id: run10, ordinal: 10, status: "completed" }],
      attempts: input.attempts ?? [{ id: attempt10, runId: run10 }],
      providerTurns: input.providerTurns ?? [turn(10, attempt10)],
      visibleTurnItems: input.visibleTurnItems ?? [compact(100, run10, "completed")],
    } as unknown as ThreadStructure);

  it("moves on live turns, compactions, dropped prompts, rollbacks, and switches while ignoring older history", () => {
    const base = rev({});
    expect(
      rev({
        runs: [
          { id: RunId.make("run-1"), ordinal: 1, status: "completed" },
          { id: run10, ordinal: 10, status: "completed" },
        ],
        providerTurns: [turn(1, null), turn(10, attempt10)],
        visibleTurnItems: [compact(10, null, "completed"), compact(100, run10, "completed")],
      }),
    ).toBe(base);
    expect(
      rev({
        visibleTurnItems: [compact(100, run10, "completed"), compact(110, run10, "running")],
      }),
    ).toBe(base);
    expect(
      rev({
        visibleTurnItems: [compact(100, run10, "completed"), compact(110, run10, "completed")],
      }),
    ).not.toBe(base);

    const nextTurn = rev({
      runs: [
        { id: run10, ordinal: 10, status: "completed" },
        { id: run11, ordinal: 11, status: "completed" },
      ],
      attempts: [
        { id: attempt10, runId: run10 },
        { id: attempt11, runId: run11 },
      ],
      providerTurns: [turn(10, attempt10), turn(11, attempt11)],
    });
    expect(nextTurn).not.toBe(base);
    expect(
      rev({
        runs: [
          { id: run10, ordinal: 10, status: "completed" },
          { id: run11, ordinal: 11, status: "completed" },
        ],
        attempts: [
          { id: attempt10, runId: run10 },
          { id: attempt11, runId: run11 },
        ],
        providerTurns: [turn(10, attempt10), turn(11, attempt11, true)],
      }),
    ).toBe(base);
    expect(
      rev({
        runs: [
          { id: run10, ordinal: 10, status: "completed" },
          { id: run11, ordinal: 11, status: "rolled_back" },
        ],
        attempts: [
          { id: attempt10, runId: run10 },
          { id: attempt11, runId: run11 },
        ],
        providerTurns: [turn(10, attempt10), turn(11, attempt11)],
      }),
    ).not.toBe(nextTurn);

    // Sequential downward rollbacks move even when latest kept turn is already outside the window.
    const rolled11 = rev({
      runs: [
        { id: run10, ordinal: 10, status: "completed" },
        { id: run11, ordinal: 11, status: "rolled_back" },
      ],
      attempts: [{ id: attempt11, runId: run11 }],
      providerTurns: [turn(11, attempt11)],
    });
    const rolled10And11 = rev({
      runs: [
        { id: run10, ordinal: 10, status: "rolled_back" },
        { id: run11, ordinal: 11, status: "rolled_back" },
      ],
      attempts: [{ id: attempt11, runId: run11 }],
      providerTurns: [turn(11, attempt11)],
    });
    expect(rolled10And11).not.toBe(rolled11);
    expect(rev({ activeProviderThreadId: otherPt })).not.toBe(base);
  });

  it("ignores older compactions paged into a window that initially had none", () => {
    const track = createThreadContextStatsRefreshTracker();
    const initial = {
      thread: { activeProviderThreadId: activePt },
      runs: [{ id: run10, ordinal: 10, status: "completed" }],
      attempts: [{ id: attempt10, runId: run10 }],
      providerTurns: [turn(10, attempt10)],
      visibleTurnItems: [],
    } as unknown as ThreadStructure;
    const pagedOlderCompaction = {
      ...initial,
      visibleTurnItems: [compact(5, null, "completed")],
    } as unknown as ThreadStructure;
    const liveCompaction = {
      ...pagedOlderCompaction,
      visibleTurnItems: [compact(5, null, "completed"), compact(110, run10, "completed")],
    } as unknown as ThreadStructure;

    // Cold open before snapshot hydration (null -> first snapshot) must not bump twice.
    const g0 = track(0, null);
    expect(track(100, initial)).toBe(g0);
    // Streaming text delta advances sequence with the same projection reference.
    expect(track(101, initial)).toBe(g0);
    // Older history page arriving at that same sequence suppresses refetch.
    expect(track(101, pagedOlderCompaction)).toBe(g0);
    expect(track(102, pagedOlderCompaction)).toBe(g0);
    expect(track(103, liveCompaction)).toBe(g0 + 1);
    expect(track(104, null)).toBe(g0 + 1);
  });
});
