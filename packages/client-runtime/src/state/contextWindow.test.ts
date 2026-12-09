import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
  formatClaudeResumeCompactionQuestion,
} from "@t3tools/shared/claudeCompaction";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { compactBeforeSendTokens } from "./contextWindow.ts";
import type { ThreadStructure } from "./models.ts";
import { v2Projection } from "./orchestrationV2TestFixtures.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const claudeWork = ProviderInstanceId.make("claude_work");
const claudeOtherHome = ProviderInstanceId.make("claude_other_home");
const antigravity = ProviderInstanceId.make("antigravity");
const codex = ProviderInstanceId.make("codex");
const lastTurnAt = "2026-10-30T14:23:02.000Z";
const returnedAt = "2026-10-30T23:03:21.000Z";

function sendInput(
  overrides: {
    readonly usedTokens?: number;
    readonly threadContextUsage?: {
      readonly usedTokens: number;
      readonly maxTokens: number;
    } | null;
    readonly includeProviderTurns?: boolean;
    readonly antigravityModel?: string;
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
    model:
      source === codex
        ? "gpt-5.4"
        : source === antigravity
          ? (overrides.antigravityModel ?? "gemini-3.7-flash-high")
          : "claude-opus-4-6",
  };
  const providers = [
    { instanceId: claude, driver: "claudeAgent", groupKey: "claude:~/.claude" },
    { instanceId: claudeWork, driver: "claudeAgent", groupKey: "claude:~/.claude" },
    { instanceId: claudeOtherHome, driver: "claudeAgent", groupKey: "claude:~/.claude-other" },
    { instanceId: antigravity, driver: "antigravity", groupKey: "antigravity:default" },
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
    contextUsage: overrides.threadContextUsage ?? null,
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
    providerTurns:
      overrides.includeProviderTurns === false
        ? []
        : [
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
      model:
        selected === codex
          ? "gpt-5.4"
          : selected === antigravity
            ? (overrides.antigravityModel ?? "gemini-3.7-flash-high")
            : "claude-opus-4-6",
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

  it.each([
    {
      name: "for an idle Antigravity thread at 5m over 50K tokens",
      now: "2026-10-30T14:28:02.000Z",
      usedTokens: 50_000,
      expected: 50_000,
    },
    {
      name: "not for an Antigravity thread just before 5m (4m59s)",
      now: "2026-10-30T14:28:01.000Z",
      usedTokens: 50_000,
      expected: null,
    },
    {
      name: "not for an Antigravity thread under 50K tokens",
      now: "2026-10-30T14:28:02.000Z",
      usedTokens: 49_999,
      expected: null,
    },
    {
      name: "not when the Antigravity instance overrides idle compaction to off",
      now: "2026-10-30T14:28:02.000Z",
      usedTokens: 100_000,
      settings: {
        idleCompaction: "onReturn" as const,
        providerInstances: {
          [antigravity]: {
            driver: ProviderDriverKind.make("antigravity"),
            config: { idleCompaction: "off" },
          },
        },
      },
      expected: null,
    },
  ])("$name", ({ usedTokens, now, settings, expected }) => {
    expect(
      compactBeforeSendTokens(
        sendInput({
          source: antigravity,
          selected: antigravity,
          includeProviderTurns: false,
          threadContextUsage: { usedTokens, maxTokens: 1_048_576 },
          now,
          ...(settings === undefined ? {} : { settings }),
        }),
      ),
    ).toBe(expected);
  });

  it.each([
    { model: "neon", now: "2026-10-30T15:23:01.000Z", expected: null },
    { model: "neon", now: "2026-10-30T15:23:02.000Z", expected: 50_000 },
    { model: "gemini-pro-agent", now: "2026-10-30T14:28:02.000Z", expected: null },
    { model: "gemini-pro-agent", now: "2026-10-30T15:23:02.000Z", expected: 50_000 },
    { model: "gemini-3.7-flash-high", now: "2026-10-30T14:28:02.000Z", expected: 50_000 },
  ])("uses the $model prompt cache TTL at $now", ({ model, now, expected }) => {
    expect(
      compactBeforeSendTokens(
        sendInput({
          source: antigravity,
          selected: antigravity,
          antigravityModel: model,
          includeProviderTurns: false,
          threadContextUsage: { usedTokens: 50_000, maxTokens: 1_048_576 },
          now,
        }),
      ),
    ).toBe(expected);
  });
});
