import { normalizeSandboxCloneBranch } from "@t3tools/client-runtime/state/sandbox-logic";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ServerProvider, type ServerProviderModel } from "@t3tools/contracts/server";
import { createModelSelection } from "@t3tools/shared/model";
import { describe, expect, it } from "vite-plus/test";

import { canQueueSandboxPrompt, isSandboxDispatchBusy } from "./sandboxDispatchStore";
import { IDLE_SANDBOX_DISPATCH_STATE } from "./SandboxSetupBanner";
import {
  areSandboxProvidersSettled,
  findSandboxProviderNeedingSignIn,
  freshModelSandboxTarget,
  hasPendingSandboxProviderProbe,
  resolveSandboxModelSelection,
  resolveSandboxWorktreePlan,
} from "./useSandboxDispatch.logic";

const claudeDriver = ProviderDriverKind.make("claudeAgent");
const codexDriver = ProviderDriverKind.make("codex");
const antigravityDriver = ProviderDriverKind.make("antigravity");
const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
const codexInstanceId = ProviderInstanceId.make("codex");
const antigravityInstanceId = ProviderInstanceId.make("antigravity");

function makeModel(slug: string, name: string, isDefault = false): ServerProviderModel {
  return {
    slug,
    name,
    isCustom: false,
    ...(isDefault ? { isDefault: true } : {}),
    capabilities: null,
  };
}

function makeProvider(
  overrides: Partial<ServerProvider> & { readonly driver: ProviderDriverKind },
): ServerProvider {
  const { driver, ...rest } = overrides;
  return {
    instanceId: ProviderInstanceId.make(driver),
    driver,
    displayName: driver,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-04T00:00:00.000Z",
    models: [makeModel("default-model", "Default Model", true)],
    slashCommands: [],
    skills: [],
    ...rest,
  };
}

describe("useSandboxDispatch.logic", () => {
  it("retains checkout settings without reusing a named sandbox for fresh runs", () => {
    const checkout = {
      profile: "default",
      waitSetup: true,
      branch: "feature",
    };
    expect(
      freshModelSandboxTarget(
        { mode: "new", sandboxName: "working", nameSeed: "existing", ...checkout },
        undefined,
        null,
      ),
    ).toEqual({ mode: "new", ...checkout });
  });

  it("detects pending startup provider probes", () => {
    const pendingClaude = makeProvider({
      driver: claudeDriver,
      displayName: "Claude",
      installed: false,
      status: "warning",
      message: "Claude provider status has not been checked in this session yet.",
    });
    const checkedErrorCodex = makeProvider({
      driver: codexDriver,
      displayName: "Codex",
      installed: false,
      status: "error",
      message: "Could not start Codex CLI (`codex`).",
    });

    expect(hasPendingSandboxProviderProbe(pendingClaude)).toBe(true);
    expect(hasPendingSandboxProviderProbe(checkedErrorCodex)).toBe(false);
    expect(areSandboxProvidersSettled([])).toBe(false);
    expect(areSandboxProvidersSettled([pendingClaude, checkedErrorCodex])).toBe(false);
    expect(areSandboxProvidersSettled([checkedErrorCodex])).toBe(true);
    expect(
      areSandboxProvidersSettled([
        pendingClaude,
        makeProvider({ driver: codexDriver, displayName: "Codex", status: "ready" }),
      ]),
    ).toBe(true);
    expect(
      areSandboxProvidersSettled(
        [
          makeProvider({
            driver: claudeDriver,
            displayName: "Claude",
            status: "warning",
            auth: { status: "unauthenticated" },
            models: [],
            setup: { canAuthenticate: true, canInstall: true },
          }),
          makeProvider({
            driver: codexDriver,
            displayName: "Codex",
            installed: false,
            status: "warning",
            message: "Codex provider status has not been checked in this session yet.",
          }),
        ],
        {
          preferredSelection: createModelSelection(claudeInstanceId, "claude-opus-4-5"),
          preferredDriver: claudeDriver,
        },
      ),
    ).toBe(true);
    expect(
      areSandboxProvidersSettled(
        [
          makeProvider({
            driver: claudeDriver,
            displayName: "Claude",
            status: "ready",
          }),
          makeProvider({
            driver: codexDriver,
            displayName: "Codex",
            installed: false,
            status: "warning",
            message: "Codex provider status has not been checked in this session yet.",
          }),
        ],
        {
          preferredSelection: createModelSelection(claudeInstanceId, "default-model"),
          preferredDriver: claudeDriver,
        },
      ),
    ).toBe(true);
  });

  it("keeps exact driver and model selection when a ready provider supports it", () => {
    const claude = makeProvider({
      driver: claudeDriver,
      displayName: "Claude",
      models: [
        makeModel("claude-sonnet-4-5", "Claude Sonnet 4.5"),
        makeModel("claude-opus-4-5", "Claude Opus 4.5", true),
      ],
    });
    const result = resolveSandboxModelSelection({
      providers: [claude],
      preferredSelection: createModelSelection(claudeInstanceId, "claude-sonnet-4-5", [
        { id: "effort", value: "high" },
      ]),
      preferredDriver: claudeDriver,
      rawMessageText: "hello sandbox",
      defaultOutgoingText: "formatted: hello sandbox",
    });

    expect(result).toEqual({
      ok: true,
      selection: createModelSelection(claudeInstanceId, "claude-sonnet-4-5", [
        { id: "effort", value: "high" },
      ]),
      text: "formatted: hello sandbox",
      fallbackNotice: null,
    });
  });

  it("falls back to the default model on the same driver when preferred model is missing", () => {
    const claude = makeProvider({
      driver: claudeDriver,
      displayName: "Claude",
      models: [
        makeModel("claude-haiku-4-5", "Claude Haiku 4.5"),
        makeModel("claude-sonnet-4-5", "Claude Sonnet 4.5", true),
      ],
    });
    const result = resolveSandboxModelSelection({
      providers: [claude],
      preferredSelection: createModelSelection(claudeInstanceId, "claude-missing"),
      preferredDriver: claudeDriver,
      rawMessageText: "fix tests",
      defaultOutgoingText: "fix tests",
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.selection).toEqual(createModelSelection(claudeInstanceId, "claude-sonnet-4-5"));
      expect(result.fallbackNotice).toContain("Claude Sonnet 4.5");
    }
  });

  it("switches to another ready provider when the preferred driver is disabled (e.g. antigravity)", () => {
    const antigravity = makeProvider({
      driver: antigravityDriver,
      displayName: "Antigravity",
      enabled: false,
      installed: false,
      status: "disabled",
      models: [],
    });
    const claude = makeProvider({
      driver: claudeDriver,
      displayName: "Claude",
      models: [makeModel("claude-opus-5-5", "Claude Opus 5.5", true)],
    });

    const result = resolveSandboxModelSelection({
      providers: [antigravity, claude],
      preferredSelection: createModelSelection(antigravityInstanceId, "gemini-3-pro"),
      preferredDriver: antigravityDriver,
      rawMessageText: "hello",
      defaultOutgoingText: "hello",
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.selection).toEqual(createModelSelection(claudeInstanceId, "claude-opus-5-5"));
      expect(result.fallbackNotice).toContain("Claude");
      expect(result.fallbackNotice).toContain("Claude Opus 5.5");
    }
  });

  it("uses an installed or pending-probe warning provider rather than failing prematurely", () => {
    const installedWarningCodex = makeProvider({
      driver: codexDriver,
      displayName: "Codex",
      enabled: true,
      installed: true,
      status: "warning",
      message: "Usage check degraded",
      models: [makeModel("gpt-5-codex", "GPT-5 Codex", true)],
    });
    const result = resolveSandboxModelSelection({
      providers: [installedWarningCodex],
      preferredSelection: createModelSelection(antigravityInstanceId, "gemini-3-pro"),
      preferredDriver: antigravityDriver,
      rawMessageText: "run check",
      defaultOutgoingText: "run check",
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.selection).toEqual(createModelSelection(codexInstanceId, "gpt-5-codex"));
    }
  });

  it("never falls back to a disabled preferred selection and returns an actionable error when no CLI is ready", () => {
    const claudeError = makeProvider({
      driver: claudeDriver,
      displayName: "Claude",
      enabled: true,
      installed: false,
      status: "error",
      message: "Claude Agent CLI (`claude`) was not found on PATH.",
    });
    const codexError = makeProvider({
      driver: codexDriver,
      displayName: "Codex",
      enabled: true,
      installed: false,
      status: "error",
      message: "Could not start Codex CLI (`codex`).",
    });

    const result = resolveSandboxModelSelection({
      providers: [claudeError, codexError],
      preferredSelection: createModelSelection(antigravityInstanceId, "gemini-3-pro"),
      preferredDriver: antigravityDriver,
      rawMessageText: "hello",
      defaultOutgoingText: "hello",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("Claude: Claude Agent CLI (`claude`) was not found on PATH.");
      expect(result.error).toContain("Codex: Could not start Codex CLI (`codex`).");
      expect(result.error).toContain("~/.config/sbx/config.toml");
    }
  });

  it("finds a preferred provider needing sign-in instead of switching to another ready provider", () => {
    const freshAntigravity = makeProvider({
      driver: antigravityDriver,
      instanceId: antigravityInstanceId,
      displayName: "Antigravity",
      enabled: true,
      installed: true,
      status: "warning",
      auth: { status: "unknown" },
      models: [],
      setup: { canAuthenticate: true, canInstall: true },
    });
    const unauthAntigravity = makeProvider({
      driver: antigravityDriver,
      instanceId: antigravityInstanceId,
      displayName: "Antigravity",
      enabled: true,
      installed: true,
      status: "error",
      auth: { status: "unauthenticated" },
      models: [],
      setup: { canAuthenticate: true, canInstall: true },
    });
    const readyClaude = makeProvider({
      driver: claudeDriver,
      instanceId: claudeInstanceId,
      displayName: "Claude",
      status: "ready",
      models: [makeModel("claude-opus-5-5", "Claude Opus 5.5", true)],
    });

    expect(
      findSandboxProviderNeedingSignIn({
        providers: [freshAntigravity, readyClaude],
        preferredSelection: createModelSelection(antigravityInstanceId, "gemini-3-pro"),
        preferredDriver: antigravityDriver,
      }),
    ).toBe(freshAntigravity);

    expect(
      findSandboxProviderNeedingSignIn({
        providers: [unauthAntigravity, readyClaude],
        preferredSelection: createModelSelection(antigravityInstanceId, "gemini-3-pro"),
        preferredDriver: antigravityDriver,
      }),
    ).toBe(unauthAntigravity);
  });

  it("skips sign-in wait when preferred driver is disabled or already ready", () => {
    const disabledAntigravity = makeProvider({
      driver: antigravityDriver,
      instanceId: antigravityInstanceId,
      enabled: false,
      installed: false,
      status: "disabled",
      models: [],
    });
    const readyAntigravity = makeProvider({
      driver: antigravityDriver,
      instanceId: antigravityInstanceId,
      status: "ready",
      models: [makeModel("gemini-3-pro", "Gemini 3 Pro", true)],
    });
    const readyClaude = makeProvider({
      driver: claudeDriver,
      instanceId: claudeInstanceId,
      status: "ready",
      models: [makeModel("claude-opus-5-5", "Claude Opus 5.5", true)],
    });

    expect(
      findSandboxProviderNeedingSignIn({
        providers: [disabledAntigravity, readyClaude],
        preferredSelection: createModelSelection(antigravityInstanceId, "gemini-3-pro"),
        preferredDriver: antigravityDriver,
      }),
    ).toBeNull();

    expect(
      findSandboxProviderNeedingSignIn({
        providers: [readyAntigravity, readyClaude],
        preferredSelection: createModelSelection(antigravityInstanceId, "gemini-3-pro"),
        preferredDriver: antigravityDriver,
      }),
    ).toBeNull();
  });

  it("normalizes sandbox clone branches by stripping refs/heads and origin prefixes", () => {
    expect(normalizeSandboxCloneBranch("feat/ui")).toBe("feat/ui");
    expect(normalizeSandboxCloneBranch("origin/feat/ui")).toBe("feat/ui");
    expect(normalizeSandboxCloneBranch("refs/remotes/origin/feat/ui")).toBe("feat/ui");
    expect(normalizeSandboxCloneBranch("refs/heads/main")).toBe("main");
    expect(normalizeSandboxCloneBranch("   ")).toBeNull();
    expect(normalizeSandboxCloneBranch(null)).toBeNull();
  });

  it("plans sandbox worktrees and fetches from origin when requested branch is missing locally", () => {
    expect(
      resolveSandboxWorktreePlan({
        requestedBranch: "feat/remote-only",
        startFromOrigin: false,
        sandboxRefs: [{ name: "main", isDefault: true, current: true }],
        sandboxCurrentBranch: "main",
        requestedBranchExistsInSandbox: false,
      }),
    ).toEqual({
      baseBranch: "feat/remote-only",
      startFromOrigin: true,
    });

    expect(
      resolveSandboxWorktreePlan({
        requestedBranch: "main",
        startFromOrigin: false,
        sandboxRefs: [{ name: "main", isDefault: true, current: true }],
        sandboxCurrentBranch: "main",
        requestedBranchExistsInSandbox: true,
      }),
    ).toEqual({
      baseBranch: "main",
      startFromOrigin: false,
    });

    expect(
      resolveSandboxWorktreePlan({
        requestedBranch: null,
        startFromOrigin: false,
        sandboxRefs: [
          { name: "feat/wip", isDefault: false, current: true },
          { name: "main", isDefault: true, current: false },
        ],
        sandboxCurrentBranch: "feat/wip",
        requestedBranchExistsInSandbox: false,
      }),
    ).toEqual({
      baseBranch: "main",
      startFromOrigin: false,
    });

    expect(
      resolveSandboxWorktreePlan({
        requestedBranch: null,
        startFromOrigin: true,
        sandboxRefs: [],
        sandboxCurrentBranch: "feat/wip",
        requestedBranchExistsInSandbox: false,
      }),
    ).toEqual({
      baseBranch: "feat/wip",
      startFromOrigin: true,
    });

    expect(
      resolveSandboxWorktreePlan({
        requestedBranch: null,
        startFromOrigin: false,
        sandboxRefs: [],
        sandboxCurrentBranch: null,
        requestedBranchExistsInSandbox: false,
      }),
    ).toEqual({
      baseBranch: "HEAD",
      startFromOrigin: false,
    });
  });

  it("tracks busy and prompt-queueable sandbox dispatch phases", () => {
    expect(isSandboxDispatchBusy("idle")).toBe(false);
    expect(isSandboxDispatchBusy("error")).toBe(false);
    expect(isSandboxDispatchBusy("ensuring")).toBe(true);
    expect(isSandboxDispatchBusy("connecting")).toBe(true);
    expect(isSandboxDispatchBusy("opening_project")).toBe(true);
    expect(isSandboxDispatchBusy("waiting_auth")).toBe(true);
    expect(isSandboxDispatchBusy("dispatching")).toBe(true);

    expect(canQueueSandboxPrompt(IDLE_SANDBOX_DISPATCH_STATE)).toBe(false);
    expect(canQueueSandboxPrompt({ ...IDLE_SANDBOX_DISPATCH_STATE, phase: "ensuring" })).toBe(true);
    expect(canQueueSandboxPrompt({ ...IDLE_SANDBOX_DISPATCH_STATE, phase: "connecting" })).toBe(
      true,
    );
    expect(
      canQueueSandboxPrompt({ ...IDLE_SANDBOX_DISPATCH_STATE, phase: "opening_project" }),
    ).toBe(true);
    expect(
      canQueueSandboxPrompt({
        ...IDLE_SANDBOX_DISPATCH_STATE,
        phase: "ensuring",
        hasQueuedPrompt: true,
      }),
    ).toBe(false);
    expect(canQueueSandboxPrompt({ ...IDLE_SANDBOX_DISPATCH_STATE, phase: "waiting_auth" })).toBe(
      false,
    );
    expect(canQueueSandboxPrompt({ ...IDLE_SANDBOX_DISPATCH_STATE, phase: "dispatching" })).toBe(
      false,
    );
  });
});
