import {
  DEFAULT_ACCOUNT_ROTATION_CONFIG,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  chooseUsageLimitFailoverSelection,
  isAccountRotationEligibleForInstance,
  summarizeProviderRemainingPercent,
} from "./accountRotation.ts";

const NOW = Date.parse("2026-12-19T12:00:00.000Z");
const CODEX_A = ProviderInstanceId.make("codex_berlin");
const CODEX_B = ProviderInstanceId.make("codex_personal");
const CODEX_ALIAS = ProviderInstanceId.make("codex_berlin_alias");
const CLAUDE_A = ProviderInstanceId.make("claude_berlin");
const CLAUDE_B = ProviderInstanceId.make("claude_personal");
const PI = ProviderInstanceId.make("pi");
const AGY_A = ProviderInstanceId.make("antigravity_berlin");
const AGY_B = ProviderInstanceId.make("antigravity_mvnevesbrb");

const win = (usedPercent: number, overrides: Partial<ServerProviderUsageWindow> = {}) =>
  ({
    id: "five_hour",
    kind: "session",
    label: "Session",
    usedPercent,
    resetsAt: "2026-12-19T16:00:00.000Z",
    ...overrides,
  }) satisfies ServerProviderUsageWindow;

const makeProvider = (
  instanceId: ProviderInstanceId,
  driver: string,
  model: string,
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  overrides: Partial<ServerProvider> = {},
): ServerProvider =>
  ({
    instanceId,
    driver: ProviderDriverKind.make(driver),
    displayName: instanceId,
    enabled: true,
    installed: true,
    availability: "available",
    status: "ready",
    checkedAt: "2026-12-19T11:59:00.000Z",
    auth: {
      status: "authenticated",
      email: `${instanceId}@example.com`,
    },
    models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
    usageLimits: {
      checkedAt: "2026-12-19T11:59:00.000Z",
      windows,
    },
    ...overrides,
  }) as unknown as ServerProvider;

describe("chooseUsageLimitFailoverSelection", () => {
  it("prefers healthy marked same-group accounts with the most remaining quota, preserving options", () => {
    const codexA = makeProvider(CODEX_A, "codex", "gpt-6.2-sol", [win(100)]);
    const codexB = makeProvider(CODEX_B, "codex", "gpt-6.2-sol", [win(20)]);
    const pi = makeProvider(PI, "pi", "opencode-go/deepseek-v4.1-flash", [win(0)]);

    const result = chooseUsageLimitFailoverSelection({
      currentSelection: {
        instanceId: CODEX_A,
        model: "gpt-6.2-sol",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
      config: {
        ...DEFAULT_ACCOUNT_ROTATION_CONFIG,
        enabled: true,
        instanceIds: [CODEX_A, CODEX_B],
        fallbackChain: [{ instanceId: PI, model: "opencode-go/deepseek-v4.1-flash" }],
      },
      providers: [codexA, codexB, pi],
      attemptedInstanceIds: new Set([CODEX_A]),
      cooldownInstanceIds: new Set(),
      now: NOW,
    });

    expect(result).toEqual({
      selection: {
        instanceId: CODEX_B,
        model: "gpt-6.2-sol",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
      tier: "same_group",
      targetProvider: codexB,
    });
  });

  it("falls through to the ordered cross-provider chain without leaking the failed driver options", () => {
    const codexA = makeProvider(CODEX_A, "codex", "gpt-6.2-sol", [win(100)]);
    const codexB = makeProvider(CODEX_B, "codex", "gpt-6.2-sol", [win(100)]);
    const pi = makeProvider(PI, "pi", "opencode-go/deepseek-v4.1-flash", [win(10)]);

    const result = chooseUsageLimitFailoverSelection({
      currentSelection: {
        instanceId: CODEX_B,
        model: "gpt-6.2-sol",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
      config: {
        ...DEFAULT_ACCOUNT_ROTATION_CONFIG,
        enabled: true,
        instanceIds: [CODEX_A, CODEX_B],
        fallbackChain: [
          {
            instanceId: PI,
            model: "opencode-go/deepseek-v4.1-flash",
            options: [{ id: "thinking", value: "high" }],
          },
        ],
      },
      providers: [codexA, codexB, pi],
      attemptedInstanceIds: new Set([CODEX_A, CODEX_B]),
      cooldownInstanceIds: new Set([CODEX_A]),
      now: NOW,
    });

    expect(result).toEqual({
      selection: {
        instanceId: PI,
        model: "opencode-go/deepseek-v4.1-flash",
        options: [{ id: "thinking", value: "high" }],
      },
      tier: "fallback_chain",
      targetProvider: pi,
    });
  });

  it("skips aliases sharing the same canonical identity as an attempted or cooled-down account", () => {
    const sharedAuth = { status: "authenticated" as const, email: "berlin@example.com" };
    const codexA = makeProvider(CODEX_A, "codex", "gpt-6.2-sol", [win(100)], { auth: sharedAuth });
    const codexAlias = makeProvider(CODEX_ALIAS, "codex", "gpt-6.2-sol", [win(5)], {
      auth: sharedAuth,
    });
    const pi = makeProvider(PI, "pi", "opencode-go/deepseek-v4.1-flash", [win(0)]);

    const result = chooseUsageLimitFailoverSelection({
      currentSelection: { instanceId: CODEX_A, model: "gpt-6.2-sol" },
      config: {
        ...DEFAULT_ACCOUNT_ROTATION_CONFIG,
        enabled: true,
        instanceIds: [CODEX_A, CODEX_ALIAS],
        fallbackChain: [{ instanceId: PI, model: "opencode-go/deepseek-v4.1-flash" }],
      },
      providers: [codexA, codexAlias, pi],
      attemptedInstanceIds: new Set([CODEX_A]),
      cooldownInstanceIds: new Set(),
      now: NOW,
    });

    expect(result?.selection.instanceId).toBe(PI);
    expect(result?.tier).toBe("fallback_chain");
  });

  it("rotates marked fallback chain entries inside their own group before moving on", () => {
    const agyA = makeProvider(AGY_A, "antigravity", "gemini-4-neon", [win(100)]);
    const claudeA = makeProvider(CLAUDE_A, "claudeAgent", "claude-opus-5-5", [win(100)]);
    const claudeB = makeProvider(CLAUDE_B, "claudeAgent", "claude-opus-5-5", [win(25)]);

    const result = chooseUsageLimitFailoverSelection({
      currentSelection: { instanceId: AGY_A, model: "gemini-4-neon" },
      config: {
        ...DEFAULT_ACCOUNT_ROTATION_CONFIG,
        enabled: true,
        instanceIds: [AGY_A, CLAUDE_A, CLAUDE_B],
        fallbackChain: [{ instanceId: CLAUDE_A, model: "claude-opus-5-5" }],
      },
      providers: [agyA, claudeA, claudeB],
      attemptedInstanceIds: new Set([AGY_A]),
      cooldownInstanceIds: new Set(),
      now: NOW,
    });

    expect(result?.selection).toEqual({ instanceId: CLAUDE_B, model: "claude-opus-5-5" });
    expect(result?.tier).toBe("fallback_chain");
  });

  it("respects explicit opt-out when a driver has other marked accounts, and honors per-project disables", () => {
    const agyA = makeProvider(AGY_A, "antigravity", "gemini-4-neon", [win(100)]);
    const agyB = makeProvider(AGY_B, "antigravity", "gemini-4-neon", [win(10)]);
    const pi = makeProvider(PI, "pi", "opencode-go/deepseek-v4.1-flash", [win(0)]);

    const optedOut = chooseUsageLimitFailoverSelection({
      currentSelection: { instanceId: AGY_A, model: "gemini-4-neon" },
      config: {
        ...DEFAULT_ACCOUNT_ROTATION_CONFIG,
        enabled: true,
        instanceIds: [AGY_B],
        fallbackChain: [{ instanceId: PI, model: "opencode-go/deepseek-v4.1-flash" }],
      },
      providers: [agyA, agyB, pi],
      attemptedInstanceIds: new Set([AGY_A]),
      cooldownInstanceIds: new Set(),
      now: NOW,
    });
    expect(optedOut).toBeNull();
    expect(
      isAccountRotationEligibleForInstance({
        instanceId: AGY_A,
        driver: ProviderDriverKind.make("antigravity"),
        config: {
          ...DEFAULT_ACCOUNT_ROTATION_CONFIG,
          enabled: true,
          instanceIds: [AGY_B],
          fallbackChain: [{ instanceId: PI, model: "opencode-go/deepseek-v4.1-flash" }],
        },
        providers: [agyA, agyB, pi],
      }),
    ).toBe(false);

    const projectId = ProjectId.make("project-no-pi");
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [projectId]: {
          providerInstances: {
            [PI]: { enabled: false },
          },
        },
      },
    };
    const disabledForProject = chooseUsageLimitFailoverSelection({
      currentSelection: { instanceId: AGY_A, model: "gemini-4-neon" },
      config: {
        ...DEFAULT_ACCOUNT_ROTATION_CONFIG,
        enabled: true,
        instanceIds: [AGY_A],
        fallbackChain: [{ instanceId: PI, model: "opencode-go/deepseek-v4.1-flash" }],
      },
      providers: [agyA, pi],
      settings,
      projectId,
      attemptedInstanceIds: new Set([AGY_A]),
      cooldownInstanceIds: new Set(),
      now: NOW,
    });
    expect(disabledForProject).toBeNull();
  });

  it("summarizes remaining quota ignoring Codex credit balance when plan windows exist", () => {
    const codex = makeProvider(CODEX_A, "codex", "gpt-6.2-sol", [
      win(35, { id: "primary" }),
      win(100, { id: "individual" }),
    ]);
    expect(summarizeProviderRemainingPercent(codex, [codex], NOW)).toEqual({
      remainingPercent: 65,
      exhausted: false,
    });
  });

  it("skips an unmarked fallback account whose driver has another marked sibling", () => {
    const agyA = makeProvider(AGY_A, "antigravity", "gemini-4-neon", [win(100)]);
    const claudeOptedOut = makeProvider(CLAUDE_A, "claudeAgent", "claude-opus-5-5", [win(5)]);
    const claudeMarked = makeProvider(CLAUDE_B, "claudeAgent", "claude-opus-5-5", [win(100)]);
    const pi = makeProvider(PI, "pi", "opencode-go/deepseek-v4.1-flash", [win(10)]);

    const picked = chooseUsageLimitFailoverSelection({
      currentSelection: { instanceId: AGY_A, model: "gemini-4-neon" },
      config: {
        ...DEFAULT_ACCOUNT_ROTATION_CONFIG,
        enabled: true,
        instanceIds: [AGY_A, CLAUDE_B],
        fallbackChain: [
          { instanceId: CLAUDE_A, model: "claude-opus-5-5" },
          { instanceId: PI, model: "opencode-go/deepseek-v4.1-flash" },
        ],
      },
      providers: [agyA, claudeOptedOut, claudeMarked, pi],
      attemptedInstanceIds: new Set([AGY_A]),
      cooldownInstanceIds: new Set(),
      now: NOW,
    });
    expect(picked?.selection.instanceId).toBe(PI);
  });

  it("excludes cooling instances and their canonical aliases even when project-enabled", async () => {
    const { chooseRotatedProviderInstance } = await import("./accountRotation.ts");
    const codexA = makeProvider(CODEX_A, "codex", "gpt-6.2-sol", [win(10)], {
      auth: { status: "authenticated", email: "same@example.com" },
    });
    const codexAlias = makeProvider(CODEX_ALIAS, "codex", "gpt-6.2-sol", [win(10)], {
      auth: { status: "authenticated", email: "same@example.com" },
    });
    const codexB = makeProvider(CODEX_B, "codex", "gpt-6.2-sol", [win(40)], {
      auth: { status: "authenticated", email: "other@example.com" },
    });
    const projectId = ProjectId.make("proj-enabled");
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [projectId]: {
          providerInstances: {
            [CODEX_A]: { enabled: true },
            [CODEX_ALIAS]: { enabled: true },
            [CODEX_B]: { enabled: true },
          },
        },
      },
    };
    const picked = chooseRotatedProviderInstance({
      selection: { instanceId: CODEX_A, model: "gpt-6.2-sol" },
      environmentId: "local" as never,
      providers: [codexA, codexAlias, codexB],
      project: { settings, projectId },
      eligibleInstanceIds: new Set([CODEX_A, CODEX_ALIAS, CODEX_B]),
      excludedInstanceIds: new Set([CODEX_A]),
      threads: [],
      now: NOW,
    });
    expect(picked).toBe(CODEX_B);
  });
});
