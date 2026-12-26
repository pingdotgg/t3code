import type { AuthSessionState } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  DEFAULT_PROVIDER_FALLBACK_POLICY,
  type ProviderFallbackPolicy,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import {
  effectiveProviderFallbackPolicy,
  evaluateFallbackPlan,
  isDeviceOverrideActive,
  sameModelTarget,
  selectionIdentityKey,
  type FallbackCandidateEvaluation,
  type FallbackPlanEvaluation,
} from "@t3tools/shared/providerFallback";
import * as Atom from "effect/reactivity/Atom";

export {
  DEFAULT_PROVIDER_FALLBACK_POLICY,
  effectiveProviderFallbackPolicy,
  evaluateFallbackPlan,
  isDeviceOverrideActive,
  sameModelTarget,
  selectionIdentityKey,
  type FallbackCandidateEvaluation,
  type FallbackPlanEvaluation,
};

export const FALLBACK_DEVICE_STORAGE_KEY = "t3code.fallbackDeviceId.v1";

export function clampFallbackPercent(value: number, fallback = 5): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function addFallbackSelection(
  policy: ProviderFallbackPolicy,
  selection: ModelSelection,
): ProviderFallbackPolicy {
  const key = selectionIdentityKey(selection);
  const existingIndex = policy.order.findIndex((entry) => selectionIdentityKey(entry) === key);
  if (existingIndex >= 0) {
    const next = [...policy.order];
    next[existingIndex] = selection;
    return { ...policy, order: next };
  }
  if (policy.order.length >= 32) return policy;
  return { ...policy, order: [...policy.order, selection] };
}

export function removeFallbackSelection(
  policy: ProviderFallbackPolicy,
  index: number,
): ProviderFallbackPolicy {
  if (index < 0 || index >= policy.order.length) return policy;
  return {
    ...policy,
    order: policy.order.filter((_, current) => current !== index),
  };
}

export function moveFallbackSelection(
  policy: ProviderFallbackPolicy,
  fromIndex: number,
  toIndex: number,
): ProviderFallbackPolicy {
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= policy.order.length ||
    toIndex >= policy.order.length ||
    fromIndex === toIndex
  ) {
    return policy;
  }
  const next = [...policy.order];
  const [moved] = next.splice(fromIndex, 1);
  if (!moved) return policy;
  next.splice(toIndex, 0, moved);
  return { ...policy, order: next };
}

export function updateFallbackSelectionOptions(
  policy: ProviderFallbackPolicy,
  index: number,
  selection: ModelSelection,
): ProviderFallbackPolicy {
  if (index < 0 || index >= policy.order.length) return policy;
  const next = [...policy.order];
  next[index] = selection;
  return { ...policy, order: next };
}

export type FallbackEditScope = "service" | "device";

export function buildProviderFallbackPatch(input: {
  readonly scope: FallbackEditScope;
  readonly deviceId: string;
  readonly policy: ProviderFallbackPolicy | null;
}): ServerSettingsPatch {
  if (input.scope === "device") {
    return {
      providerFallbackByDevice: {
        [input.deviceId]: input.policy,
      },
    };
  }
  return {
    providerFallback: input.policy ?? DEFAULT_PROVIDER_FALLBACK_POLICY,
  };
}

export function updateProviderFallbackPolicy(
  _settings: {
    readonly providerFallback: ProviderFallbackPolicy;
    readonly providerFallbackByDevice: Readonly<Record<string, ProviderFallbackPolicy>>;
  },
  deviceKey: string | null,
  policy: ProviderFallbackPolicy | null,
): ServerSettingsPatch {
  const trimmedKey = deviceKey?.trim() ?? "";
  if (trimmedKey.length === 0) {
    return {
      providerFallback: policy ?? DEFAULT_PROVIDER_FALLBACK_POLICY,
    };
  }
  return {
    providerFallbackByDevice: {
      [trimmedKey]: policy,
    },
  };
}

type SessionStateLookup = (environmentId: EnvironmentId) => Atom.Atom<AuthSessionState | null>;
const sessionStateLookupAtom = Atom.make<SessionStateLookup | null>(null).pipe(Atom.keepAlive);
let activeSessionStateLookup: SessionStateLookup | null = null;

/** Registered by `createEnvironmentSessionAtoms` so apps share one reactive device-key lookup. */
export function registerProviderFallbackSessionStateAtom(lookup: SessionStateLookup): void {
  activeSessionStateLookup = lookup;
}

export const providerFallbackDeviceKeyAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): string | null => {
    const lookup = get(sessionStateLookupAtom) ?? activeSessionStateLookup;
    if (lookup === null) return null;
    const session = get(lookup(environmentId));
    if (!session || !session.authenticated) return null;
    return session.proofKeyThumbprint ?? session.sessionId ?? null;
  }).pipe(Atom.withLabel(`provider-fallback-device-key:${environmentId}`)),
);

export function isPolicyEqual(
  left: ProviderFallbackPolicy,
  right: ProviderFallbackPolicy,
): boolean {
  return (
    left.enabled === right.enabled &&
    left.switchBelowPercent === right.switchBelowPercent &&
    left.minimumTargetPercent === right.minimumTargetPercent &&
    left.autoRedeem === right.autoRedeem &&
    left.includeMainThreads === right.includeMainThreads &&
    left.order.length === right.order.length &&
    left.order.every(
      (entry, index) =>
        sameModelTarget(entry, right.order[index]) &&
        JSON.stringify(entry.options ?? []) === JSON.stringify(right.order[index]?.options ?? []),
    )
  );
}

export function formatSelectionLabel(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
): { readonly providerLabel: string; readonly modelLabel: string } {
  const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
  const providerLabel = provider?.displayName ?? selection.instanceId;
  const modelEntry = provider?.models.find(
    (entry) => entry.slug === selection.model || entry.aliases?.includes(selection.model),
  );
  const modelLabel = modelEntry?.name ?? selection.model;
  return { providerLabel, modelLabel };
}

export function canTakeOverThread(input: {
  readonly status: string;
  readonly archived?: boolean;
  readonly isSubagent?: boolean;
  readonly lastErrorClass?: string | null;
}): boolean {
  if (input.archived) return false;
  if (
    input.status === "running" ||
    input.status === "waiting" ||
    input.status === "starting" ||
    input.status === "queued"
  ) {
    return true;
  }
  if (input.status === "failed" || input.status === "interrupted") {
    return true;
  }
  return input.isSubagent === true && input.status !== "deleted";
}

export function resolveScopePolicy(
  settings: Pick<ServerSettings, "providerFallback" | "providerFallbackByDevice">,
  scope: FallbackEditScope,
  deviceId: string,
): {
  readonly policy: ProviderFallbackPolicy;
  readonly hasDeviceOverride: boolean;
} {
  const hasDeviceOverride = isDeviceOverrideActive(settings, deviceId);
  const policy =
    scope === "device"
      ? effectiveProviderFallbackPolicy(settings, deviceId)
      : settings.providerFallback;
  return { policy, hasDeviceOverride };
}
