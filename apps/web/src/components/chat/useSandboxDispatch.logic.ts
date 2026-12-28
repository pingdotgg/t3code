import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import type { SandboxEntry } from "@t3tools/contracts/sandbox";
import type { VcsRef } from "@t3tools/contracts/git";
import { matchSandboxModel } from "@t3tools/client-runtime/multiple-models";
import { resolveDefaultWorktreeBaseBranch } from "@t3tools/client-runtime/state/vcs";
import { createModelSelection } from "@t3tools/shared/model";
import { msg, mSource } from "gt-react";

import type { DraftSandboxTarget } from "../../composerDraftStore";
import type { MessageResolver } from "../../i18n/messages";
import { formatOutgoingPrompt } from "../ChatView.logic";
import { providerNeedsSignInBeforeSend } from "./providerSignIn.logic";

/** A sandbox name would make every ensure reuse the same machine. */
export function freshModelSandboxTarget(
  target: DraftSandboxTarget,
  active: SandboxEntry | undefined,
  branch: string | null,
): DraftSandboxTarget | null {
  if (target.mode === "local") {
    if (!active) return null;
    return {
      mode: "new",
      profile: active.profile,
      ...(branch ? { branch } : {}),
    };
  }
  const { sandboxName: _name, nameSeed: _seed, ...settings } = target;
  return { ...settings, mode: "new" };
}

export type ResolvedSandboxModelSelection =
  | {
      readonly ok: true;
      readonly selection: ModelSelection;
      readonly text: string;
      readonly fallbackNotice: string | null;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export function hasPendingSandboxProviderProbe(provider: ServerProvider): boolean {
  return (
    provider.enabled &&
    provider.status === "warning" &&
    !provider.installed &&
    (provider.message?.toLowerCase().includes("not been checked") ?? false)
  );
}

export function areSandboxProvidersSettled(
  providers: ReadonlyArray<ServerProvider>,
  preferred?: {
    readonly preferredSelection?: ModelSelection;
    readonly preferredDriver?: ProviderDriverKind;
    readonly requireExactModel?: boolean;
  },
): boolean {
  if (providers.length === 0) return false;
  if (preferred && (preferred.preferredSelection || preferred.preferredDriver)) {
    if (
      preferred.requireExactModel &&
      providers.some(
        (provider) =>
          provider.driver === preferred.preferredDriver && hasPendingSandboxProviderProbe(provider),
      )
    ) {
      return Boolean(
        preferred.preferredSelection &&
        preferred.preferredDriver &&
        matchSandboxModel(providers, preferred.preferredDriver, preferred.preferredSelection),
      );
    }
    const matchesPreferred = (provider: ServerProvider) =>
      (preferred.preferredSelection !== undefined &&
        provider.instanceId === preferred.preferredSelection.instanceId) ||
      (preferred.preferredDriver !== undefined && provider.driver === preferred.preferredDriver);
    if (
      providers.some(
        (provider) =>
          matchesPreferred(provider) &&
          ((provider.enabled && provider.status === "ready" && provider.models.length > 0) ||
            providerNeedsSignInBeforeSend(provider)),
      )
    ) {
      return true;
    }
  }
  return (
    providers.some((p) => p.enabled && p.status === "ready" && p.models.length > 0) ||
    !providers.some(hasPendingSandboxProviderProbe)
  );
}

/**
 * Returns the provider in `providers` that should sign in before sending a
 * queued sandbox prompt. Prefers keeping the user's chosen provider instead of
 * silently switching away when it just needs sign-in.
 */
export function findSandboxProviderNeedingSignIn(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly preferredSelection: ModelSelection;
  readonly preferredDriver: ProviderDriverKind;
}): ServerProvider | null {
  const { providers, preferredSelection, preferredDriver } = input;
  const readyProviders = providers.filter(
    (provider) => provider.enabled && provider.status === "ready" && provider.models.length > 0,
  );
  const matchesPreferred = (provider: ServerProvider) =>
    provider.instanceId === preferredSelection.instanceId || provider.driver === preferredDriver;

  if (readyProviders.some(matchesPreferred)) {
    return null;
  }

  const preferredNeedsSignIn = providers.find(
    (provider) => matchesPreferred(provider) && providerNeedsSignInBeforeSend(provider),
  );
  if (preferredNeedsSignIn) {
    return preferredNeedsSignIn;
  }

  if (readyProviders.length > 0) {
    return null;
  }

  return providers.find(providerNeedsSignInBeforeSend) ?? null;
}

function pickPreferredModel(provider: ServerProvider): ServerProviderModel {
  return provider.models.find((model) => model.isDefault) ?? provider.models[0]!;
}

function resolveFromProviderCandidate(input: {
  readonly provider: ServerProvider;
  readonly preferredSelection: ModelSelection;
  readonly preferredDriver: ProviderDriverKind;
  readonly rawMessageText: string;
  readonly defaultOutgoingText: string;
  readonly resolve: MessageResolver;
}): ResolvedSandboxModelSelection {
  const {
    provider,
    preferredSelection,
    preferredDriver,
    rawMessageText,
    defaultOutgoingText,
    resolve,
  } = input;

  if (
    provider.driver === preferredDriver &&
    provider.models.some((model) => model.slug === preferredSelection.model)
  ) {
    return {
      ok: true,
      selection: createModelSelection(
        provider.instanceId,
        preferredSelection.model,
        preferredSelection.options,
      ),
      text: defaultOutgoingText,
      fallbackNotice: null,
    };
  }

  const fallbackModel = pickPreferredModel(provider);
  const text = formatOutgoingPrompt({
    provider: provider.driver,
    model: fallbackModel.slug,
    models: provider.models,
    effort: null,
    text: rawMessageText,
  });

  if (provider.driver === preferredDriver) {
    return {
      ok: true,
      selection: createModelSelection(provider.instanceId, fallbackModel.slug),
      text,
      fallbackNotice: resolve(
        msg`${{ requested: preferredSelection.model }} is unavailable in this sandbox; using ${{ fallback: fallbackModel.name }} instead.`,
      ),
    };
  }

  return {
    ok: true,
    selection: createModelSelection(provider.instanceId, fallbackModel.slug),
    text,
    fallbackNotice: resolve(
      msg`${{ requested: preferredSelection.model }} is unavailable in this sandbox; switched to ${{ provider: provider.displayName ?? provider.driver }} (${{ fallback: fallbackModel.name }}).`,
    ),
  };
}

export function resolveSandboxModelSelection(
  input: {
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly preferredSelection: ModelSelection;
    readonly preferredDriver: ProviderDriverKind;
    readonly rawMessageText: string;
    readonly defaultOutgoingText: string;
    readonly requireExactModel?: boolean;
  },
  resolve: MessageResolver = mSource,
): ResolvedSandboxModelSelection {
  const { providers, preferredSelection, preferredDriver, rawMessageText, defaultOutgoingText } =
    input;

  if (input.requireExactModel) {
    const selection = matchSandboxModel(providers, preferredDriver, preferredSelection);
    return selection
      ? { ok: true, selection, text: defaultOutgoingText, fallbackNotice: null }
      : {
          ok: false,
          error: resolve(msg`Provider for ${{ model: preferredSelection.model }} is unavailable.`),
        };
  }
  if (providers.length === 0) {
    return {
      ok: true,
      selection: preferredSelection,
      text: defaultOutgoingText,
      fallbackNotice: null,
    };
  }

  const enabledWithModels = providers.filter(
    (provider) => provider.enabled && provider.models.length > 0,
  );
  const readyProviders = enabledWithModels.filter((provider) => provider.status === "ready");

  const exactReady = readyProviders.find(
    (provider) =>
      provider.driver === preferredDriver &&
      provider.models.some((model) => model.slug === preferredSelection.model),
  );
  if (exactReady) {
    return resolveFromProviderCandidate({
      provider: exactReady,
      preferredSelection,
      preferredDriver,
      rawMessageText,
      defaultOutgoingText,
      resolve,
    });
  }

  const sameDriverReady = readyProviders.find((provider) => provider.driver === preferredDriver);
  if (sameDriverReady) {
    return resolveFromProviderCandidate({
      provider: sameDriverReady,
      preferredSelection,
      preferredDriver,
      rawMessageText,
      defaultOutgoingText,
      resolve,
    });
  }

  const anyReady = readyProviders[0];
  if (anyReady) {
    return resolveFromProviderCandidate({
      provider: anyReady,
      preferredSelection,
      preferredDriver,
      rawMessageText,
      defaultOutgoingText,
      resolve,
    });
  }

  const usableWarningProviders = enabledWithModels.filter(
    (provider) =>
      provider.status === "warning" &&
      (provider.installed || hasPendingSandboxProviderProbe(provider)),
  );
  const warningCandidate =
    usableWarningProviders.find((provider) => provider.driver === preferredDriver) ??
    usableWarningProviders[0];
  if (warningCandidate) {
    return resolveFromProviderCandidate({
      provider: warningCandidate,
      preferredSelection,
      preferredDriver,
      rawMessageText,
      defaultOutgoingText,
      resolve,
    });
  }

  const enabledSummaries = providers
    .filter((provider) => provider.enabled)
    .map((provider) => {
      const label = provider.displayName ?? provider.driver;
      return provider.message ? `${label}: ${provider.message}` : label;
    });

  if (enabledSummaries.length > 0) {
    return {
      ok: false,
      error: resolve(
        msg`No AI provider CLI is ready in this sandbox (${{ details: enabledSummaries.join("; ") }}). Enable [claude] or [codex] in ~/.config/sbx/config.toml or install a provider CLI inside the sandbox.`,
      ),
    };
  }

  return {
    ok: false,
    error: resolve(
      msg`No enabled AI provider was found in this sandbox. Enable [claude] or [codex] in ~/.config/sbx/config.toml or enable a provider in sandbox settings.`,
    ),
  };
}

/**
 * Resolves the base ref and `startFromOrigin` flag when launching a worktree thread inside a
 * sandbox. Missing branches in a single-branch sandbox clone enable `startFromOrigin` so the
 * server fetches the requested ref from origin before creating the worktree.
 */
export function resolveSandboxWorktreePlan(input: {
  readonly requestedBranch: string | null | undefined;
  readonly startFromOrigin: boolean;
  readonly sandboxRefs: ReadonlyArray<Pick<VcsRef, "name" | "isDefault" | "current">>;
  readonly sandboxCurrentBranch: string | null | undefined;
  readonly requestedBranchExistsInSandbox: boolean;
}): {
  readonly baseBranch: string;
  readonly startFromOrigin: boolean;
} {
  const requested = input.requestedBranch?.trim();
  if (requested && requested.length > 0) {
    return {
      baseBranch: requested,
      startFromOrigin: input.startFromOrigin || !input.requestedBranchExistsInSandbox,
    };
  }
  return {
    baseBranch:
      resolveDefaultWorktreeBaseBranch(input.sandboxRefs) ?? input.sandboxCurrentBranch ?? "HEAD",
    startFromOrigin: input.startFromOrigin,
  };
}
