import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ProviderAuthState } from "@t3tools/contracts/providerSetup";
import { type ServerProvider, type ServerProviderModel } from "@t3tools/contracts/server";
import { createModelSelection } from "@t3tools/shared/model";
import { describe, expect, it } from "vite-plus/test";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import {
  canPickProviderModelsBeforeSignIn,
  hasPeerFallbackModels,
  isProviderReadyAfterSignIn,
  providerNeedsSignInBeforeSend,
  resolveModelSelectionAfterSignIn,
  withPeerFallbackModels,
} from "./providerSignIn.logic";

const antigravityDriver = ProviderDriverKind.make("antigravity");
const codexDriver = ProviderDriverKind.make("codex");
const claudeDriver = ProviderDriverKind.make("claudeAgent");
const antigravityInstanceId = ProviderInstanceId.make("antigravity");
const codexInstanceId = ProviderInstanceId.make("codex");

function makeModel(
  slug: string,
  name: string,
  isDefault = false,
  aliases?: ReadonlyArray<string>,
): ServerProviderModel {
  return {
    slug,
    name,
    isCustom: false,
    ...(isDefault ? { isDefault: true } : {}),
    ...(aliases ? { aliases: [...aliases] } : {}),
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
    status: "warning",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-04T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    setup: { canAuthenticate: true, canInstall: true },
    ...rest,
  };
}

function makeAuthState(phase: ProviderAuthState["phase"]): ProviderAuthState {
  return {
    instanceId: antigravityInstanceId,
    phase,
    flowId: "flow-1",
    authorizationUrl: null,
    expiresAt: null,
    message: null,
  };
}

describe("providerSignIn.logic", () => {
  it("flags unauthenticated and fresh uncataloged Antigravity providers as needing sign-in", () => {
    expect(
      providerNeedsSignInBeforeSend(
        makeProvider({
          driver: antigravityDriver,
          auth: { status: "unauthenticated" },
          models: [makeModel("gemini-3-pro", "Gemini 3 Pro", true)],
        }),
      ),
    ).toBe(true);

    expect(
      providerNeedsSignInBeforeSend(
        makeProvider({
          driver: antigravityDriver,
          auth: { status: "unknown" },
          models: [],
        }),
      ),
    ).toBe(true);

    expect(
      providerNeedsSignInBeforeSend(
        makeProvider({
          driver: antigravityDriver,
          auth: { status: "unknown" },
          models: [makeModel("gemini-3-pro", "Gemini 3 Pro", true)],
        }),
      ),
    ).toBe(false);

    expect(
      providerNeedsSignInBeforeSend(
        makeProvider({
          driver: antigravityDriver,
          status: "ready",
          auth: { status: "authenticated" },
          models: [makeModel("gemini-3-pro", "Gemini 3 Pro", true)],
        }),
      ),
    ).toBe(false);

    expect(
      providerNeedsSignInBeforeSend(
        makeProvider({
          driver: antigravityDriver,
          installed: false,
          auth: { status: "unauthenticated" },
        }),
      ),
    ).toBe(false);

    const peerModels = [makeModel("gemini-4-neon", "Gemini 4 Neon", true)];
    const borrowed = withPeerFallbackModels(peerModels);
    const enrichedUnknown = makeProvider({
      driver: antigravityDriver,
      auth: { status: "unknown" },
      models: borrowed,
    });
    expect(hasPeerFallbackModels(enrichedUnknown)).toBe(true);
    expect(hasPeerFallbackModels({ models: peerModels })).toBe(false);
    expect(providerNeedsSignInBeforeSend(enrichedUnknown)).toBe(true);
    expect(isProviderReadyAfterSignIn(enrichedUnknown, makeAuthState("succeeded"))).toBe(false);
  });

  it("allows picking models before sign-in only for enabled non-error providers needing sign-in", () => {
    const peerModels = withPeerFallbackModels([
      makeModel("gemini-4-neon", "Gemini 4 Neon", true),
      makeModel("claude-opus-4-6", "Claude Opus 4.6"),
    ]);
    const [freshSandboxAntigravity, erroredAntigravity, uninstalledAntigravity, readyAntigravity] =
      deriveProviderInstanceEntries([
        makeProvider({
          driver: antigravityDriver,
          status: "warning",
          auth: { status: "unknown" },
          models: peerModels,
        }),
        makeProvider({
          driver: antigravityDriver,
          instanceId: ProviderInstanceId.make("antigravity-err"),
          status: "error",
          auth: { status: "unknown" },
          models: peerModels,
        }),
        makeProvider({
          driver: antigravityDriver,
          instanceId: ProviderInstanceId.make("antigravity-uninstalled"),
          installed: false,
          status: "warning",
          auth: { status: "unauthenticated" },
          models: peerModels,
        }),
        makeProvider({
          driver: antigravityDriver,
          instanceId: ProviderInstanceId.make("antigravity-ready"),
          status: "ready",
          auth: { status: "authenticated" },
          models: [makeModel("gemini-4-neon", "Gemini 4 Neon", true)],
        }),
      ]);

    expect(canPickProviderModelsBeforeSignIn(freshSandboxAntigravity!)).toBe(true);
    expect(canPickProviderModelsBeforeSignIn(erroredAntigravity!)).toBe(false);
    expect(canPickProviderModelsBeforeSignIn(uninstalledAntigravity!)).toBe(false);
    expect(canPickProviderModelsBeforeSignIn(readyAntigravity!)).toBe(false);
  });

  it("handles Codex and non-in-app-auth providers accurately", () => {
    expect(
      providerNeedsSignInBeforeSend(
        makeProvider({
          driver: codexDriver,
          auth: { status: "unauthenticated" },
          setup: { canAuthenticate: true, canInstall: true },
        }),
      ),
    ).toBe(true);

    expect(
      providerNeedsSignInBeforeSend(
        makeProvider({
          driver: claudeDriver,
          auth: { status: "unauthenticated" },
          setup: { canAuthenticate: false, canInstall: false },
        }),
      ),
    ).toBe(false);
  });

  it("waits for models on Antigravity after sign-in succeeds", () => {
    const withoutModels = makeProvider({
      driver: antigravityDriver,
      auth: { status: "authenticated" },
      status: "warning",
      models: [],
    });
    expect(isProviderReadyAfterSignIn(withoutModels, makeAuthState("succeeded"))).toBe(false);

    const withModels = makeProvider({
      driver: antigravityDriver,
      auth: { status: "authenticated" },
      status: "ready",
      models: [makeModel("gemini-3-pro", "Gemini 3 Pro", true)],
    });
    expect(isProviderReadyAfterSignIn(withModels, makeAuthState("succeeded"))).toBe(true);

    const unknownWithSucceededAndModels = makeProvider({
      driver: antigravityDriver,
      auth: { status: "unknown" },
      status: "warning",
      models: [makeModel("gemini-3-pro", "Gemini 3 Pro", true)],
    });
    expect(
      isProviderReadyAfterSignIn(unknownWithSucceededAndModels, makeAuthState("succeeded")),
    ).toBe(true);

    expect(
      isProviderReadyAfterSignIn(
        makeProvider({
          driver: codexDriver,
          auth: { status: "authenticated" },
          status: "ready",
          models: [],
        }),
      ),
    ).toBe(true);
  });

  it("resolves model selection after sign-in using catalog defaults or matched models", () => {
    const provider = makeProvider({
      driver: antigravityDriver,
      instanceId: antigravityInstanceId,
      status: "ready",
      models: [
        makeModel("gemini-3-flash", "Gemini 3 Flash"),
        makeModel("gemini-3-pro", "Gemini 3 Pro", true, [ANTIGRAVITY_DEFAULT_MODEL]),
      ],
    });

    const fromDefaultAlias = resolveModelSelectionAfterSignIn({
      selection: createModelSelection(antigravityInstanceId, ANTIGRAVITY_DEFAULT_MODEL, [
        { id: "thinking", value: "high" },
      ]),
      provider,
      rawMessageText: "hello world",
      defaultOutgoingText: "hello world",
    });
    expect(fromDefaultAlias.selection).toEqual(
      createModelSelection(antigravityInstanceId, "gemini-3-pro"),
    );

    const fromMatchedModel = resolveModelSelectionAfterSignIn({
      selection: createModelSelection(antigravityInstanceId, "gemini-3-flash", [
        { id: "thinking", value: "low" },
      ]),
      provider,
      rawMessageText: "hello world",
      defaultOutgoingText: "hello world",
    });
    expect(fromMatchedModel.selection).toEqual(
      createModelSelection(antigravityInstanceId, "gemini-3-flash", [
        { id: "thinking", value: "low" },
      ]),
    );

    const emptyCatalogCodex = makeProvider({
      driver: codexDriver,
      instanceId: codexInstanceId,
      status: "ready",
      models: [],
    });
    const unchanged = resolveModelSelectionAfterSignIn({
      selection: createModelSelection(codexInstanceId, "gpt-5.4"),
      provider: emptyCatalogCodex,
      rawMessageText: "hi",
      defaultOutgoingText: "formatted hi",
    });
    expect(unchanged).toEqual({
      selection: createModelSelection(codexInstanceId, "gpt-5.4"),
      text: "formatted hi",
    });
  });
});
