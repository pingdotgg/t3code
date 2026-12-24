import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { type ProviderAuthState } from "@t3tools/contracts/providerSetup";
import { type ServerProvider, type ServerProviderModel } from "@t3tools/contracts/server";
import { createModelSelection } from "@t3tools/shared/model";

import type { ProviderInstanceEntry } from "../../providerInstances";
import { formatOutgoingPrompt } from "../ChatView.logic";

const peerFallbackModelCatalogs = new WeakSet<ReadonlyArray<ServerProviderModel>>();
const peerFallbackModelClones = new WeakMap<
  ReadonlyArray<ServerProviderModel>,
  ReadonlyArray<ServerProviderModel>
>();

/**
 * Returns a referentially stable clone of `models` marked as temporarily borrowed
 * from a connected peer environment before sign-in completes.
 */
export function withPeerFallbackModels(
  models: ReadonlyArray<ServerProviderModel>,
): ReadonlyArray<ServerProviderModel> {
  const existing = peerFallbackModelClones.get(models);
  if (existing) return existing;
  const cloned = [...models];
  peerFallbackModelCatalogs.add(cloned);
  peerFallbackModelClones.set(models, cloned);
  return cloned;
}

/**
 * Returns true when `provider.models` was borrowed from a peer environment before
 * this environment completed sign-in and populated its own catalog.
 */
export function hasPeerFallbackModels(
  provider: Pick<ServerProvider, "models"> | null | undefined,
): boolean {
  return provider != null && peerFallbackModelCatalogs.has(provider.models);
}

/**
 * Returns true when sending with `provider` should first open the in-app sign-in
 * dialog and queue the prompt until authentication finishes.
 */
export function providerNeedsSignInBeforeSend(
  provider: ServerProvider | null | undefined,
): boolean {
  if (!provider || !provider.enabled || !provider.installed) {
    return false;
  }
  if (provider.setup?.canAuthenticate !== true) {
    return false;
  }
  if (provider.auth.status === "unauthenticated") {
    return true;
  }
  // A fresh Antigravity install leaves auth.status as "unknown" with an empty
  // model catalog until Google sign-in runs; restarts after a prior sign-in
  // retain models and authenticated status.
  return (
    provider.driver === "antigravity" &&
    provider.auth.status === "unknown" &&
    (provider.models.length === 0 || hasPeerFallbackModels(provider))
  );
}

/**
 * Returns true when a provider is installed, has models to pick (including models
 * borrowed from a connected peer), and will prompt to sign in when sending.
 */
export function canPickProviderModelsBeforeSignIn(
  entry: Pick<ProviderInstanceEntry, "enabled" | "isAvailable" | "status" | "models" | "snapshot">,
): boolean {
  return (
    entry.enabled &&
    entry.isAvailable &&
    entry.status !== "error" &&
    entry.models.length > 0 &&
    providerNeedsSignInBeforeSend(entry.snapshot)
  );
}

/**
 * Returns true once `provider` has completed authentication and can accept a turn.
 */
export function isProviderReadyAfterSignIn(
  provider: ServerProvider | null | undefined,
  authState?: ProviderAuthState | null,
): boolean {
  if (!provider || !provider.enabled || !provider.installed) {
    return false;
  }
  if (provider.auth.status === "unauthenticated") {
    return false;
  }
  const authenticated =
    provider.auth.status === "authenticated" ||
    (provider.auth.status === "unknown" && authState?.phase === "succeeded");
  if (!authenticated) {
    return false;
  }
  if (provider.driver === "antigravity") {
    return provider.models.length > 0 && !hasPeerFallbackModels(provider);
  }
  return true;
}

/**
 * Re-resolves the selected model and prompt formatting once `provider` signs in
 * and populates its model catalog.
 */
export function resolveModelSelectionAfterSignIn(input: {
  readonly selection: ModelSelection;
  readonly provider: ServerProvider;
  readonly rawMessageText: string;
  readonly defaultOutgoingText: string;
}): {
  readonly selection: ModelSelection;
  readonly text: string;
} {
  const { selection, provider, rawMessageText, defaultOutgoingText } = input;
  if (provider.models.length === 0) {
    return { selection, text: defaultOutgoingText };
  }

  const slug = selection.model.trim();
  const isAntigravityDefaultAlias =
    provider.driver === "antigravity" && slug === ANTIGRAVITY_DEFAULT_MODEL;
  const matchedModel =
    slug.length === 0 || isAntigravityDefaultAlias
      ? undefined
      : provider.models.find((model) => model.slug === slug || model.aliases?.includes(slug));

  if (matchedModel !== undefined) {
    const resolvedSelection = createModelSelection(
      provider.instanceId,
      matchedModel.slug,
      selection.options,
    );
    return {
      selection: resolvedSelection,
      text:
        matchedModel.slug === selection.model
          ? defaultOutgoingText
          : formatOutgoingPrompt({
              provider: provider.driver,
              model: resolvedSelection.model,
              models: provider.models,
              effort: null,
              text: rawMessageText,
            }),
    };
  }

  const fallbackModel = provider.models.find((model) => model.isDefault) ?? provider.models[0]!;
  const resolvedSelection = createModelSelection(provider.instanceId, fallbackModel.slug);
  return {
    selection: resolvedSelection,
    text: formatOutgoingPrompt({
      provider: provider.driver,
      model: resolvedSelection.model,
      models: provider.models,
      effort: null,
      text: rawMessageText,
    }),
  };
}
